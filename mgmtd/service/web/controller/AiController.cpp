#include "service/web/controller/AiController.h"

#include "service/MgmtdServiceManager.h"

#include "service/ai/AiConfig.h"

#include "service/web/WebUtil.h"

#include "router/MgmtdTxRouter.h"

#include "db/Database.h"
#include "http/HttpMessage.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"
#include "util/Secret.h"
#include "util/LogThrottle.h"

#include <nlohmann/json.hpp>

#include <memory>
#include <string>
#include <vector>

namespace pz::mgmtd
{

using json = nlohmann::json;

namespace
{
constexpr const char* kAiProviders[] = {"openai", "google", "anthropic"};

constexpr const char* kAirsCredentialId = "airs";
constexpr const char* kGatewayCredentialId = "portkey";

bool knownProvider(const std::string& id)
{
    for (const auto* known : kAiProviders)
    {
        if (id == known)
            return true;
    }
    return false;
}

const char* credentialScope(const std::string& id)
{
    if (knownProvider(id))
        return "provider";
    if (id == kAirsCredentialId || id == kGatewayCredentialId)
        return "route";
    return nullptr;
}

}

void AiController::credentials(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    (void)sm;
    (void)req;

    json out = json::object();
    for (const auto* id : kAiProviders)
        out[id] = {{"stored", false}};
    out[kAirsCredentialId] = {{"stored", false}};
    out[kGatewayCredentialId] = {{"stored", false}};

    try
    {
        auto rows = pz::db::Database::instance().queryRows(
            "SELECT id, (key_enc IS NOT NULL)::int, "
            "COALESCE(to_char(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF'), ''), "
            "COALESCE(to_char(last_test_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF'), ''), "
            "COALESCE(last_test_ok::int::text, ''), COALESCE(last_test_note, '') "
            "FROM ai_provider_credential_state");

        for (auto& r : pz::db::Database::instance().queryRows(
                 "SELECT id, (key_enc IS NOT NULL)::int, "
                 "COALESCE(to_char(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF'), ''), "
                 "COALESCE(to_char(last_test_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF'), ''), "
                 "COALESCE(last_test_ok::int::text, ''), COALESCE(last_test_note, '') "
                 "FROM ai_route_credential_state"))
            rows.push_back(std::move(r));

        for (const auto& r : rows)
        {
            if (r.size() < 6 || !credentialScope(r[0]))
                continue;
            json e;
            e["stored"] = (r[1] == "1");
            if (!r[2].empty())
                e["updated_at"] = r[2];
            if (!r[3].empty())
                e["last_test"] = {{"at", r[3]}, {"ok", r[4] == "1"}, {"detail", r[5]}};
            out[r[0]] = std::move(e);
        }
    }
    catch (const std::exception& ex)
    {
        static pz::util::LogThrottle s_queryThrottle{std::chrono::seconds(60)};
        if (s_queryThrottle.allow())
            LOG_ERROR("AI credential state query failed; request answered with an error (error={}, suppressed={})",
                      ex.what(), s_queryThrottle.suppressed());
    }

    json body = {{"providers", std::move(out)}, {"sealing_available", pz::util::secret::available()}};
    fill(resp, 200, body.dump());
}

void AiController::credentialStore(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                   pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    const std::string id = input.value("id", std::string());
    const char* scope = credentialScope(id);
    if (!scope)
        return fill(resp, 400, R"({"error":"id must be one of openai, google, anthropic, airs, portkey"})");

    json payload = {{"id", id}, {"scope", scope}};
    std::string apiKey;

    if (input.value("clear", false))
    {
        payload["clear"] = true;
        LOG_DEBUG("AI credential clear forwarded to engined (id={})", id);
    }
    else
    {
        apiKey = input.value("api_key", std::string());
        if (apiKey.empty())
            return fill(resp, 400, R"({"error":"api_key is required"})");

        if (!pz::util::secret::available())
            return fill(resp, 503, R"({"error":"the appliance has no credentials.key — a key cannot be sealed"})");

        const auto sealed = pz::util::secret::encrypt(apiKey);
        if (!sealed)
            return fill(resp, 500, R"({"error":"the key could not be sealed"})");

        payload["key_enc"] = *sealed;
        LOG_DEBUG("AI credential sealed and forwarded to engined (id={})", id);
    }

    const std::string body = payload.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Mgmtd);
    msg->setDst(pz::ipc::IpcDaemon::Engined);
    msg->setCmd(pz::ipc::IpcCmd::AiCredentialStateUpdate);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(body.begin(), body.end()));

    sm.txRouter().handleIpcMessage(std::move(msg));

    pushAiConfig(sm, "vendor key stored", id, apiKey);

    fill(resp, 202, json{{"id", id}, {"status", "pending"}}.dump());
}

void AiController::models(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    (void)sm;
    (void)req;

    json out = json::object();

    try
    {
        for (const auto& row : pz::db::Database::instance().queryRows(
                 "SELECT provider, model_id, COALESCE(label, model_id), COALESCE(token_param, ''), "
                 "COALESCE(to_char(fetched_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF'), '') "
                 "FROM ai_provider_model ORDER BY provider, model_id"))
        {
            if (row.size() < 5 || row[0].empty() || row[1].empty())
                continue;

            const std::string& provider = row[0];
            if (!out.contains(provider))
                out[provider] = json{{"fetched_at", row[4]}, {"models", json::array()}};

            json model{{"id", row[1]}, {"label", row[2]}};
            if (!row[3].empty())
                model["token_param"] = row[3];

            out[provider]["models"].push_back(std::move(model));
        }
    }
    catch (const std::exception& ex)
    {
        static pz::util::LogThrottle s_queryThrottle{std::chrono::seconds(60)};
        if (s_queryThrottle.allow())
            LOG_ERROR("AI model catalog query failed; request answered with an error (error={}, suppressed={})",
                      ex.what(), s_queryThrottle.suppressed());
        return fill(resp, 500, R"({"error":"the model catalog could not be read"})");
    }

    fill(resp, 200, out.dump());
}

void AiController::modelsUpdate(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    const std::string provider = input.value("id", input.value("provider", std::string()));
    if (!knownProvider(provider))
        return fill(resp, 400, json{{"error", "unknown provider '" + provider + "'"}}.dump());

    const std::uint32_t ticket = sm.nextAiModelTicket();

    const std::string payload = json{{"provider", provider}}.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Mgmtd);
    msg->setDst(pz::ipc::IpcDaemon::Collectord);
    msg->setCmd(pz::ipc::IpcCmd::AiModelUpdateRequest);
    msg->setSeqNo(ticket);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(payload.begin(), payload.end()));

    sm.txRouter().handleIpcMessage(std::move(msg));

    LOG_DEBUG("AI model refresh forwarded to collectord (ticket={}, provider={})", ticket, provider);
    fill(resp, 202, json{{"ticket", ticket}, {"status", "pending"}}.dump());
}

void AiController::modelsUpdateResult(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                      pz::http::HttpResponse& resp)
{
    const std::string raw = queryParam(req.target, "ticket");
    const auto ticket = static_cast<std::uint32_t>(std::strtoul(raw.c_str(), nullptr, 10));

    if (ticket == 0)
        return fill(resp, 400, R"({"error":"bad ticket"})");

    auto result = sm.takeAiModelResult(ticket);
    if (!result)
        return fill(resp, 200, R"({"status":"pending"})");

    json body = json::parse(*result, nullptr, false);
    if (body.is_discarded())
        return fill(resp, 500, R"({"status":"done","ok":false,"message":"malformed refresh result"})");

    body["status"] = "done";
    fill(resp, 200, body.dump());
}

void AiController::onModelsUpdateResponse(MgmtdServiceManager& sm, const pz::ipc::IpcMessage& msg)
{
    const auto& pl = msg.getPayload();
    if (pl.empty())
    {
        LOG_WARN("AI model refresh response from collectord is empty; ticket answered as failed (seq={})",
                 msg.getSeqNo());
        sm.setAiModelResult(msg.getSeqNo(), R"({"ok":false,"message":"the daemon returned an empty result"})");
        return;
    }

    sm.setAiModelResult(msg.getSeqNo(), std::string(pl.begin(), pl.end()));
}

}
