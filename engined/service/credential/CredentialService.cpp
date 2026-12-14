#include "service/credential/CredentialService.h"

#include "service/EnginedServiceManager.h"

#include "config/Config.h"
#include "db/Database.h"
#include "ipc/IpcMessage.h"
#include "util/Logger.h"

#include <nlohmann/json.hpp>

#include <cstdint>
#include <string>

namespace pz::engined
{

namespace
{
constexpr const char* kAirsCredentialId = "airs";
constexpr const char* kGatewayCredentialId = "portkey";

std::string payloadOf(const pz::ipc::IpcMessage* msg)
{
    if (!msg || msg->getPayload().empty())
        return {};

    const auto& pl = msg->getPayload();
    return std::string(reinterpret_cast<const char*>(pl.data()), pl.size());
}

}

void CredentialService::handleEvent(EnginedServiceManager& serviceManager, const CredentialEvent& event)
{
    const pz::ipc::IpcMessage* in = event.message();
    const std::string payload = payloadOf(in);

    const pz::ipc::IpcDaemon requester = in ? in->getSrc() : pz::ipc::IpcDaemon::Collectord;
    const std::uint32_t seqNo = in ? in->getSeqNo() : 0;

    switch (event.type())
    {
    case CredentialEventType::ReceiveStateUpdate:
        if (payload.empty())
            LOG_WARN("API credential state update dropped: message carries no payload");
        else
            storeState(payload);
        break;

    case CredentialEventType::ReceiveStateRequest:
        sendState(serviceManager, requester, seqNo);
        break;

    case CredentialEventType::ReceiveSaseApiKey:
        if (payload.empty())
            LOG_WARN("SASE API key update dropped: message carries no payload");
        else
            storeSaseApiKey(payload);
        break;

    case CredentialEventType::ReceiveAiCredential:
        if (payload.empty())
            LOG_WARN("AI credential update dropped: message carries no payload");
        else
            storeAiCredential(payload);
        break;

    case CredentialEventType::ReceiveAiCredentialRequest:
        sendAiCredential(serviceManager, requester, seqNo, payload);
        break;

    case CredentialEventType::ReceiveAiModels:
        if (payload.empty())
            LOG_WARN("AI model update dropped: message carries no payload");
        else
            storeAiModels(payload);
        break;

    default:
        LOG_WARN("Credential event dropped: unhandled type (type={})", static_cast<std::uint32_t>(event.type()));
        break;
    }
}

void CredentialService::storeSaseApiKey(const std::string& payloadJson)
{
    nlohmann::json root;
    try
    {
        root = nlohmann::json::parse(payloadJson);
    }
    catch (const std::exception& e)
    {
        LOG_WARN("SASE API key update dropped: payload is not valid JSON (error={})", e.what());
        return;
    }

    const std::string oid = root.value("oid", "");
    const std::string keyEnc = root.value("api_key_enc", "");
    if (oid.empty() || keyEnc.empty())
    {
        LOG_WARN("SASE API key update dropped: oid or api_key_enc missing");
        return;
    }

    const bool wrote = pz::db::Database::instance().exec(
        "INSERT INTO sase_device (oid, api_key_enc) VALUES ($1, $2) "
        "ON CONFLICT (oid) DO UPDATE SET api_key_enc = EXCLUDED.api_key_enc, updated_at = now()",
        {oid, keyEnc});
    if (wrote)
        LOG_INFO("SASE device API key saved (oid={})", oid);
    else
        LOG_ERROR("SASE device API key not saved: sase_device write failed — check the database (oid={})", oid);
}

void CredentialService::storeState(const std::string& payloadJson)
{
    nlohmann::json root;
    try
    {
        root = nlohmann::json::parse(payloadJson);
    }
    catch (const std::exception& e)
    {
        LOG_WARN("API credential state update dropped: payload is not valid JSON (error={})", e.what());
        return;
    }

    const std::string oid = root.value("oid", "");
    if (oid.empty())
    {
        LOG_WARN("API credential state update dropped: no oid");
        return;
    }

    const std::string idEnc = root.value("id_enc", "");
    const std::string pwEnc = root.value("pw_enc", "");
    const std::string secretEnc = root.value("key_enc", "");
    const std::string expiresAt = root.value("expires_at", "");
    const bool hasTest = root.contains("ok");
    const bool ok = root.value("ok", false);
    const std::string note = root.value("note", "");

    const bool wrote = pz::db::Database::instance().exec(
        "INSERT INTO api_credential_state (oid, id_enc, pw_enc, key_enc, issued_at, expires_at, "
        "last_test_at, last_test_ok, last_test_note) "
        "VALUES ($1, NULLIF($2,''), NULLIF($3,''), NULLIF($4,''), CASE WHEN $4 <> '' THEN now() END, "
        "NULLIF($5,'')::timestamptz, CASE WHEN $8::boolean THEN now() END, "
        "CASE WHEN $8::boolean THEN $6::boolean END, CASE WHEN $8::boolean THEN $7 END) "
        "ON CONFLICT (oid) DO UPDATE SET "
        "id_enc = COALESCE(EXCLUDED.id_enc, api_credential_state.id_enc), "
        "pw_enc = COALESCE(EXCLUDED.pw_enc, api_credential_state.pw_enc), "
        "key_enc = COALESCE(EXCLUDED.key_enc, api_credential_state.key_enc), "
        "issued_at = COALESCE(EXCLUDED.issued_at, api_credential_state.issued_at), "
        "expires_at = COALESCE(EXCLUDED.expires_at, api_credential_state.expires_at), "
        "last_test_at = COALESCE(EXCLUDED.last_test_at, api_credential_state.last_test_at), "
        "last_test_ok = COALESCE(EXCLUDED.last_test_ok, api_credential_state.last_test_ok), "
        "last_test_note = COALESCE(EXCLUDED.last_test_note, api_credential_state.last_test_note), "
        "updated_at = now()",
        {oid, idEnc, pwEnc, secretEnc, expiresAt, ok ? "true" : "false", note, hasTest ? "true" : "false"});

    if (wrote)
        LOG_DEBUG("API credential state saved (oid={}, test={}, key={}, cred={})", oid,
                  hasTest ? (ok ? "ok" : "failed") : "none", secretEnc.empty() ? "unchanged" : "new",
                  (idEnc.empty() && pwEnc.empty()) ? "unchanged" : "new");
    else
        LOG_ERROR("API credential state not saved: api_credential_state write failed — check the database (oid={})",
                  oid);
}

void CredentialService::pruneAiCredentials()
{
    const auto& ai = pz::config::Config::scopeConfig(pz::config::scope::kPretzelAi);
    auto& db = pz::db::Database::instance();

    nlohmann::json providerIds = nlohmann::json::array();
    for (const auto& p : ai.value("providers", nlohmann::json::object())
                           .value("list", nlohmann::json::array()))
    {
        if (!p.is_object())
            continue;
        const std::string id = p.value("id", std::string());
        if (!id.empty())
            providerIds.push_back(id);
    }

    bool needsAirs = false;
    bool needsGateway = false;
    for (const auto& r : ai.value("route", nlohmann::json::object())
                           .value("list", nlohmann::json::array()))
    {
        if (!r.is_object())
            continue;
        if (r.value("guardrail", std::string()) == "api_application")
            needsAirs = true;
        if (r.value("transport", std::string()) == "ai_gateway")
            needsGateway = true;
    }

    nlohmann::json routeIds = nlohmann::json::array();
    if (needsAirs)
        routeIds.push_back(kAirsCredentialId);
    if (needsGateway)
        routeIds.push_back(kGatewayCredentialId);

    const std::string providerKeep = providerIds.dump();
    const std::string routeKeep = routeIds.dump();

    if (!db.exec("DELETE FROM ai_provider_credential_state "
                 "WHERE id <> ALL(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))",
                 {providerKeep}))
        LOG_WARN("AI provider credential prune failed; stale rows kept until the next config apply");

    if (!db.exec("DELETE FROM ai_route_credential_state "
                 "WHERE id <> ALL(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))",
                 {routeKeep}))
        LOG_WARN("AI route credential prune failed; stale rows kept until the next config apply");

    LOG_DEBUG("AI credentials pruned to configured set (providers_kept={}, routes_kept={})", providerKeep, routeKeep);
}

void CredentialService::storeAiCredential(const std::string& payloadJson)
{
    nlohmann::json root;
    try
    {
        root = nlohmann::json::parse(payloadJson);
    }
    catch (const std::exception& e)
    {
        LOG_WARN("AI credential update dropped: payload is malformed (error={})", e.what());
        return;
    }

    const std::string id = root.value("id", "");
    if (id.empty())
    {
        LOG_WARN("AI credential update dropped: no id");
        return;
    }

    const std::string scope = root.value("scope", std::string("provider"));
    const char* table = nullptr;
    if (scope == "provider")
        table = "ai_provider_credential_state";
    else if (scope == "route")
        table = "ai_route_credential_state";
    else
    {
        LOG_WARN("AI credential update dropped: unknown scope (id={}, scope={})", id, scope);
        return;
    }

    if (root.value("clear", false))
    {
        const bool cleared = pz::db::Database::instance().exec(
            std::string("UPDATE ") + table + " SET key_enc = NULL, last_test_at = NULL, "
            "last_test_ok = NULL, last_test_note = NULL, updated_at = now() WHERE id = $1",
            {id});
        if (cleared)
            LOG_INFO("AI {} credential cleared (id={})", scope, id);
        else
            LOG_ERROR("AI credential clear failed: {} write failed — check the database (id={})", table, id);
        return;
    }

    const std::string keyEnc = root.value("key_enc", "");
    const bool hasTest = root.contains("ok");
    const bool ok = root.value("ok", false);
    const std::string note = root.value("note", "");

    const std::string t(table);
    const bool wrote = pz::db::Database::instance().exec(
        "INSERT INTO " + t + " (id, key_enc, last_test_at, last_test_ok, last_test_note) "
        "VALUES ($1, NULLIF($2,''), CASE WHEN $5::boolean THEN now() END, "
        "CASE WHEN $5::boolean THEN $3::boolean END, CASE WHEN $5::boolean THEN $4 END) "
        "ON CONFLICT (id) DO UPDATE SET "
        "key_enc = COALESCE(EXCLUDED.key_enc, " + t + ".key_enc), "
        "last_test_at = COALESCE(EXCLUDED.last_test_at, " + t + ".last_test_at), "
        "last_test_ok = COALESCE(EXCLUDED.last_test_ok, " + t + ".last_test_ok), "
        "last_test_note = COALESCE(EXCLUDED.last_test_note, " + t + ".last_test_note), "
        "updated_at = now()",
        {id, keyEnc, ok ? "true" : "false", note, hasTest ? "true" : "false"});

    if (wrote)
        LOG_INFO("AI {} credential saved (id={}, test={}, key={})", scope, id,
                 hasTest ? (ok ? "ok" : "failed") : "none", keyEnc.empty() ? "unchanged" : "new");
    else
        LOG_ERROR("AI credential not saved: {} write failed — check the database (id={})", table, id);
}

void CredentialService::sendState(EnginedServiceManager& serviceManager, pz::ipc::IpcDaemon requester,
                                  std::uint32_t seqNo)
{
    const auto rows = pz::db::Database::instance().queryRows(
        "SELECT oid, COALESCE(key_enc, ''), COALESCE(to_char(expires_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF'), ''), "
        "COALESCE(id_enc, ''), COALESCE(pw_enc, '') "
        "FROM api_credential_state WHERE key_enc IS NOT NULL OR (id_enc IS NOT NULL AND pw_enc IS NOT NULL)");

    nlohmann::json keys = nlohmann::json::array();
    for (const auto& row : rows)
    {
        if (row.size() < 5 || row[0].empty())
            continue;
        keys.push_back({{"oid", row[0]},
                        {"key_enc", row[1]},
                        {"expires_at", row[2]},
                        {"id_enc", row[3]},
                        {"pw_enc", row[4]}});
    }

    for (const auto& row : pz::db::Database::instance().queryRows(
             "SELECT oid, api_key_enc FROM sase_device WHERE api_key_enc IS NOT NULL"))
    {
        if (row.size() < 2 || row[0].empty() || row[1].empty())
            continue;
        keys.push_back({{"oid", row[0]}, {"key_enc", row[1]}});
    }

    const std::string payload = nlohmann::json{{"keys", keys}}.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Engined);
    msg->setDst(requester);
    msg->setCmd(pz::ipc::IpcCmd::ApiCredentialStateResponse);
    msg->setSeqNo(seqNo);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Response));
    msg->setPayload(std::vector<std::uint8_t>(payload.begin(), payload.end()));

    serviceManager.txRouter().handleIpcMessage(std::move(msg));

    LOG_DEBUG("API credential state sent (dst={}, keys={})", pz::ipc::IpcProtocol::daemonToStr(requester), keys.size());
}

void CredentialService::sendAiCredential(EnginedServiceManager& serviceManager, pz::ipc::IpcDaemon requester,
                                         std::uint32_t seqNo, const std::string& payloadJson)
{
    std::string id;
    try
    {
        id = nlohmann::json::parse(payloadJson).value("id", "");
    }
    catch (const std::exception& e)
    {
        LOG_WARN("AI credential request dropped: payload is malformed (error={})", e.what());
        return;
    }

    if (id.empty())
    {
        LOG_WARN("AI credential request dropped: no id");
        return;
    }

    std::string sealed;
    for (const auto& row : pz::db::Database::instance().queryRows(
             "SELECT COALESCE(key_enc, '') FROM ai_provider_credential_state WHERE id = $1", {id}))
    {
        if (!row.empty())
            sealed = row[0];
    }

    const std::string payload = nlohmann::json{{"id", id}, {"key_enc", sealed}}.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Engined);
    msg->setDst(requester);
    msg->setCmd(pz::ipc::IpcCmd::AiCredentialStateResponse);
    msg->setSeqNo(seqNo);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Response));
    msg->setPayload(std::vector<std::uint8_t>(payload.begin(), payload.end()));

    serviceManager.txRouter().handleIpcMessage(std::move(msg));

    LOG_DEBUG("AI credential state sent (id={}, stored={})", id, !sealed.empty());
}

void CredentialService::storeAiModels(const std::string& payloadJson)
{
    nlohmann::json root;
    try
    {
        root = nlohmann::json::parse(payloadJson);
    }
    catch (const std::exception& e)
    {
        LOG_WARN("AI model update dropped: payload is malformed (error={})", e.what());
        return;
    }

    const std::string provider = root.value("provider", "");
    if (provider.empty() || !root.contains("models") || !root["models"].is_array())
    {
        LOG_WARN("AI model update dropped: provider or model list missing");
        return;
    }

    if (root["models"].empty())
    {
        LOG_WARN("AI model update ignored: provider returned no models; keeping the existing catalog (provider={})",
                 provider);
        return;
    }

    auto& db = pz::db::Database::instance();

    if (!db.exec("BEGIN"))
    {
        LOG_ERROR("AI model catalog not updated: could not open a transaction — check the database (provider={})",
                  provider);
        return;
    }

    bool ok = db.exec("DELETE FROM ai_provider_model WHERE provider = $1", {provider});

    std::size_t written = 0;
    for (const auto& m : root["models"])
    {
        if (!ok)
            break;

        const std::string id = m.value("id", "");
        if (id.empty())
            continue;

        ok = db.exec("INSERT INTO ai_provider_model (provider, model_id, label, token_param, fetched_at) "
                     "VALUES ($1, $2, $3, $4, now())",
                     {provider, id, m.value("label", id), m.value("token_param", "")});
        if (ok)
            ++written;
    }

    if (!ok || written == 0)
    {
        db.exec("ROLLBACK");
        LOG_ERROR("AI model catalog update rolled back; stored list unchanged (provider={}, written_before_failure={})",
                  provider, written);
        return;
    }

    if (!db.exec("COMMIT"))
    {
        db.exec("ROLLBACK");
        LOG_ERROR("AI model catalog update could not commit; stored list unchanged (provider={})", provider);
        return;
    }

    LOG_INFO("AI model catalog updated (provider={}, models={})", provider, written);
}

}
