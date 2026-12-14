#include "service/api/controller/AiModelController.h"

#include "service/CollectordServiceManager.h"
#include "router/CollectordTxRouter.h"

#include "http/HttpClient.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"
#include "util/Secret.h"

#include <nlohmann/json.hpp>

#include <chrono>
#include <string>
#include <utility>
#include <vector>

namespace pz::collectord
{

namespace
{

using json = nlohmann::json;

struct Vendor
{
    const char* host;
    const char* target;
    const char* authHeader;
    const char* authPrefix;
    const char* tokenParam;
};

const Vendor* vendorFor(const std::string& provider)
{
    static const Vendor openai{
        "api.openai.com", "/v1/models", "Authorization", "Bearer ", "max_completion_tokens"};
    static const Vendor google{
        "generativelanguage.googleapis.com", "/v1beta/models?pageSize=1000", "x-goog-api-key", "",
        "max_tokens"};
    static const Vendor anthropic{
        "api.anthropic.com", "/v1/models?limit=1000", "x-api-key", "", "max_tokens"};

    if (provider == "openai")
        return &openai;
    if (provider == "google")
        return &google;
    if (provider == "anthropic")
        return &anthropic;
    return nullptr;
}

bool looksLikeOpenAiChatModel(const std::string& id)
{
    if (id.rfind("gpt", 0) != 0)
        return false;

    for (const auto* marker : {"embedding", "tts", "whisper", "audio", "realtime", "transcribe",
                               "image", "moderation", "search", "instruct", "vision-preview"})
    {
        if (id.find(marker) != std::string::npos)
            return false;
    }
    return true;
}

void parseOpenAi(const json& body, const Vendor& v, json& models)
{
    if (!body.contains("data") || !body["data"].is_array())
        return;

    for (const auto& m : body["data"])
    {
        const std::string id = m.value("id", std::string());
        if (id.empty() || !looksLikeOpenAiChatModel(id))
            continue;
        models.push_back({{"id", id}, {"label", id}, {"token_param", v.tokenParam}});
    }
}

void parseGoogle(const json& body, const Vendor& v, json& models)
{
    if (!body.contains("models") || !body["models"].is_array())
        return;

    for (const auto& m : body["models"])
    {
        std::string name = m.value("name", std::string());
        if (const auto slash = name.rfind('/'); slash != std::string::npos)
            name = name.substr(slash + 1);
        if (name.empty())
            continue;

        bool serves = false;
        if (m.contains("supportedGenerationMethods") && m["supportedGenerationMethods"].is_array())
        {
            for (const auto& method : m["supportedGenerationMethods"])
            {
                if (method.is_string() && method.get<std::string>() == "generateContent")
                {
                    serves = true;
                    break;
                }
            }
        }
        if (!serves)
            continue;

        const std::string label = m.value("displayName", name);
        models.push_back({{"id", name}, {"label", label}, {"token_param", v.tokenParam}});
    }
}

void parseAnthropic(const json& body, const Vendor& v, json& models)
{
    if (!body.contains("data") || !body["data"].is_array())
        return;

    for (const auto& m : body["data"])
    {
        const std::string id = m.value("id", std::string());
        if (id.empty())
            continue;
        models.push_back({{"id", id}, {"label", m.value("display_name", id)}, {"token_param", v.tokenParam}});
    }

    if (body.value("has_more", false))
        LOG_WARN("Anthropic model list truncated: account has more models than one page; some are not offered");
}

void sendUpdateResponse(CollectordServiceManager& sm, std::uint32_t seqNo, const json& out)
{
    if (seqNo == 0)
        return;

    const std::string payload = out.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Collectord);
    msg->setDst(pz::ipc::IpcDaemon::Mgmtd);
    msg->setCmd(pz::ipc::IpcCmd::AiModelUpdateResponse);
    msg->setSeqNo(seqNo);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Response));
    msg->setPayload(std::vector<std::uint8_t>(payload.begin(), payload.end()));

    sm.txRouter().handleIpcMessage(std::move(msg));
}

void fail(CollectordServiceManager& sm, std::uint32_t seqNo, const std::string& provider,
          const std::string& message)
{
    LOG_WARN("AI model list refresh failed; existing model list kept (seq={}, provider={}, reason={})", seqNo, provider,
             message);
    sendUpdateResponse(sm, seqNo, json{{"ok", false}, {"provider", provider}, {"message", message}});
}

void sendModelUpdate(CollectordServiceManager& sm, const std::string& provider, const json& models)
{
    json out;
    out["provider"] = provider;
    out["models"] = models;

    const std::string payload = out.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Collectord);
    msg->setDst(pz::ipc::IpcDaemon::Engined);
    msg->setCmd(pz::ipc::IpcCmd::AiModelUpdate);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(payload.begin(), payload.end()));

    sm.txRouter().handleIpcMessage(std::move(msg));
}

void requestSealedKey(CollectordServiceManager& sm, std::uint32_t seqNo, const std::string& provider)
{
    const std::string payload = json{{"id", provider}}.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Collectord);
    msg->setDst(pz::ipc::IpcDaemon::Engined);
    msg->setCmd(pz::ipc::IpcCmd::AiCredentialStateRequest);
    msg->setSeqNo(seqNo);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(payload.begin(), payload.end()));

    sm.txRouter().handleIpcMessage(std::move(msg));
}

}

void AiModelController::refresh(CollectordServiceManager& sm, std::uint32_t seqNo, const json& input)
{
    const std::string provider = input.value("provider", std::string());

    if (vendorFor(provider) == nullptr)
        return fail(sm, seqNo, provider, "unknown provider — one of openai, google, anthropic");

    if (!m_pending.emplace(seqNo, provider).second)
        return fail(sm, seqNo, provider, "a refresh is already running on this ticket");

    LOG_DEBUG("AI model list refresh started; requesting provider key from engined (seq={}, provider={})", seqNo,
              provider);
    requestSealedKey(sm, seqNo, provider);
}

void AiModelController::receiveKey(CollectordServiceManager& sm, std::uint32_t seqNo, const json& input)
{
    const auto waiting = m_pending.find(seqNo);
    if (waiting == m_pending.end())
    {
        LOG_DEBUG("AI credential state ignored: no refresh pending (seq={})", seqNo);
        return;
    }

    const std::string provider = waiting->second;
    m_pending.erase(waiting);

    const Vendor* v = vendorFor(provider);
    if (v == nullptr)
        return fail(sm, seqNo, provider, "unknown provider");

    const std::string sealed = input.value("key_enc", std::string());
    if (sealed.empty())
        return fail(sm, seqNo, provider, "no API key is stored for this vendor");

    auto key = pz::util::secret::decrypt(sealed);
    if (!key || key->empty())
        return fail(sm, seqNo, provider, "the stored API key could not be opened — re-enter it");

    pz::http::ClientRequest req;
    req.host = v->host;
    req.port = 443;
    req.method = "GET";
    req.target = v->target;
    req.verifyCa = true;
    req.headers.emplace_back(v->authHeader, std::string(v->authPrefix) + *key);
    req.headers.emplace_back("Accept", "application/json");
    if (provider == "anthropic")
        req.headers.emplace_back("anthropic-version", "2023-06-01");
    req.timeout = std::chrono::seconds(20);

    LOG_DEBUG("AI model list fetch (seq={}, provider={}, host={})", seqNo, provider, v->host);

    CollectordServiceManager* const manager = &sm;
    pz::http::requestAsync(sm.ioContext(), std::move(req),
                           [manager, seqNo, provider, v](pz::http::ClientResponse res) {
        if (!res.error.empty())
            return fail(*manager, seqNo, provider, "could not reach the vendor: " + res.error);

        if (res.status != 200)
            return fail(*manager, seqNo, provider,
                        "the vendor answered " + std::to_string(res.status) +
                        (res.status == 401 || res.status == 403 ? " — check the stored API key" : ""));

        json body;
        try
        {
            body = json::parse(res.body);
        }
        catch (const std::exception& e)
        {
            return fail(*manager, seqNo, provider, std::string("the vendor's answer was not JSON: ") + e.what());
        }

        json models = json::array();
        if (provider == "openai")
            parseOpenAi(body, *v, models);
        else if (provider == "google")
            parseGoogle(body, *v, models);
        else
            parseAnthropic(body, *v, models);

        if (models.empty())
            return fail(*manager, seqNo, provider, "the vendor listed no usable models — the stored list is unchanged");

        LOG_INFO("AI model list refreshed (provider={}, models={})", provider, models.size());

        sendModelUpdate(*manager, provider, models);
        sendUpdateResponse(*manager, seqNo, json{{"ok", true},
                                           {"provider", provider},
                                           {"count", models.size()},
                                           {"message", "fetched " + std::to_string(models.size()) + " models"}});
    });
}

}
