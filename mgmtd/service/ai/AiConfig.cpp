#include "service/ai/AiConfig.h"

#include "service/MgmtdServiceManager.h"

#include "router/MgmtdTxRouter.h"

#include "config/Config.h"
#include "db/Database.h"
#include "grpc/GrpcMessage.h"
#include "util/Logger.h"
#include "util/Secret.h"

#include <nlohmann/json.hpp>

#include <map>
#include <string>
#include <utility>

namespace pz::mgmtd
{

using json = nlohmann::json;

namespace
{
void unsealInto(std::map<std::string, std::string>& out, const char* table)
{
    try
    {
        for (const auto& row : pz::db::Database::instance().queryRows(
                 std::string("SELECT id, key_enc FROM ") + table + " WHERE key_enc IS NOT NULL"))
        {
            if (row.size() < 2 || row[0].empty())
                continue;
            if (auto opened = pz::util::secret::decrypt(row[1]))
                out.insert_or_assign(row[0], std::move(*opened));
            else
                LOG_WARN("AI provider key unreadable: sealed with a different credentials.key; re-enter it in the "
                         "console (id={})",
                         row[0]);
        }
    }
    catch (const std::exception& ex)
    {
        LOG_ERROR("AI keys not read: {} query failed; deployment pushed without them (error={})", table, ex.what());
    }
}

std::map<std::string, std::string> unsealedKeys()
{
    std::map<std::string, std::string> out;

    if (!pz::util::secret::available())
    {
        LOG_WARN("credentials.key not found: AI provider keys cannot be decrypted; assistant deployment pushed without "
                 "them");
        return out;
    }

    unsealInto(out, "ai_provider_credential_state");
    unsealInto(out, "ai_route_credential_state");

    return out;
}

constexpr const char* kAirsCredentialId = "airs";
constexpr const char* kGatewayCredentialId = "portkey";

constexpr const char* kServices[] = {"chat", "agent"};

json serviceDoc(const json& entry)
{
    const json cp = entry.value("checkpoints", json::object());
    const json airs = entry.value("airs", json::object());
    const json gw = entry.value("gateway", json::object());
    const json shape = entry.value("shape", json::object());

    return {{"service", entry.value("service", std::string())},
            {"transport", entry.value("transport", std::string())},
            {"guardrail", entry.value("guardrail", std::string())},
            {"checkpoints", {{"prompt", cp.value("prompt", false)},
                             {"response", cp.value("response", false)},
                             {"tool_call", cp.value("tool_call", false)},
                             {"tool_result", cp.value("tool_result", false)}}},
            {"airs_profile_name", airs.value("profile_name", std::string())},
            {"airs_timeout_sec", airs.value("timeout_sec", 30.0)},
            {"airs_fail_open", airs.value("fail_open", false)},
            {"gateway_timeout_sec", gw.value("timeout_sec", 45.0)},
            {"system_prompt", shape.value("system_prompt", std::string())},
            {"max_tokens", shape.value("max_tokens", 4096)}};
}

std::string describeService(const json& svc)
{
    const json& cp = svc["checkpoints"];
    std::string points;
    for (const auto& [field, name] : {std::pair{"prompt", "prompt"},
                                      std::pair{"response", "response"},
                                      std::pair{"tool_call", "tool-call"},
                                      std::pair{"tool_result", "tool-result"}})
    {
        if (cp.value(field, false))
            points += (points.empty() ? "" : "+") + std::string(name);
    }
    const std::string transport = svc.value("transport", std::string());
    std::string line = svc.value("service", std::string("?")) + "="
                     + (transport.empty() ? std::string("unset") : transport) + "/"
                     + svc.value("guardrail", std::string("?"))
                     + "(" + (points.empty() ? "none" : points) + ")";

    if (svc.value("guardrail", std::string()) == "api_application")
    {
        const std::string profile = svc.value("airs_profile_name", std::string());
        line += " profile=" + (profile.empty() ? std::string("UNSET") : profile);
    }

    return line;
}

void push(MgmtdServiceManager& sm, const char* reason, const std::string* overrideId,
          const std::string* overrideKey)
{
    const json& providers = pz::config::Config::section(pz::config::scope::kPretzelAi, "providers");

    auto keys = unsealedKeys();
    if (overrideId && !overrideId->empty())
    {
        if (overrideKey && !overrideKey->empty())
            keys[*overrideId] = *overrideKey;
        else
            keys.erase(*overrideId);
    }

    json doc = {{"version", std::to_string(pz::config::Config::runningConfigVersion())},
                {"providers", json::array()},
                {"services", json::array()}};

    if (const auto it = keys.find(kAirsCredentialId); it != keys.end())
        doc["airs_api_key"] = it->second;
    if (const auto it = keys.find(kGatewayCredentialId); it != keys.end())
        doc["gateway_api_key"] = it->second;

    const json& services = pz::config::Config::section(pz::config::scope::kPretzelAi, "route");
    for (const auto* want : kServices)
    {
        for (const auto& entry : services.value("list", json::array()))
        {
            if (entry.is_object() && entry.value("service", std::string()) == want)
            {
                doc["services"].push_back(serviceDoc(entry));
                break;
            }
        }
    }

    int keyed = 0;
    for (const auto& p : providers.value("list", json::array()))
    {
        if (!p.is_object())
            continue;
        const std::string id = p.value("id", std::string());
        if (id.empty())
            continue;

        json entry = {{"id", id}, {"models", p.value("models", json::array())}};
        if (const std::string tp = p.value("token_param", std::string()); !tp.empty())
            entry["token_param"] = tp;
        if (const auto it = keys.find(id); it != keys.end())
        {
            entry["api_key"] = it->second;
            ++keyed;
        }
        doc["providers"].push_back(std::move(entry));
    }

    const std::size_t count = doc["providers"].size();

    std::string shape;
    for (const auto& svc : doc["services"])
        shape += (shape.empty() ? "" : ", ") + describeService(svc);

    LOG_INFO("Assistant deployment pushed to pretzel-ai (reason={}, config_version={}, providers={}, keyed={}, "
             "services=[{}], airs_key={}, gateway_key={})",
             reason, pz::config::Config::runningConfigVersion(), count, keyed,
             shape.empty() ? "none configured" : shape, doc.contains("airs_api_key") ? "stored" : "none",
             doc.contains("gateway_api_key") ? "stored" : "none");

    if (count > static_cast<std::size_t>(keyed))
        LOG_WARN("AI providers without a stored API key: their assistant turns will fail until a key is entered in the "
                 "console (count={})",
                 count - static_cast<std::size_t>(keyed));

    sm.txRouter().handleGrpcMessage(GrpcMessage::applyConfig(doc.dump()));
}

}

void pushAiConfig(MgmtdServiceManager& sm, const char* reason)
{
    push(sm, reason, nullptr, nullptr);
}

void pushAiConfig(MgmtdServiceManager& sm, const char* reason, const std::string& providerId,
                  const std::string& key)
{
    push(sm, reason, &providerId, &key);
}

}
