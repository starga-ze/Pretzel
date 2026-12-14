#include "service/admin/AdminService.h"

#include "service/EnginedServiceManager.h"

#include "db/Database.h"
#include "ipc/IpcMessage.h"
#include "util/Logger.h"

#include <nlohmann/json.hpp>

#include <cstdint>
#include <string>

namespace pz::engined
{

void AdminService::handleEvent(EnginedServiceManager& serviceManager, const AdminEvent& event)
{
    (void)serviceManager;

    switch (event.type())
    {
    case AdminEventType::ReceivePasswordUpdate:
        onPasswordUpdate(event);
        break;

    default:
        LOG_WARN("Admin event dropped: unhandled type (type={})", static_cast<std::uint32_t>(event.type()));
        break;
    }
}

void AdminService::onPasswordUpdate(const AdminEvent& event)
{
    const pz::ipc::IpcMessage* in = event.message();
    if (!in || in->getPayload().empty())
    {
        LOG_WARN("Local user update dropped: request carries no payload");
        return;
    }

    const auto& pl = in->getPayload();
    updatePassword(std::string(reinterpret_cast<const char*>(pl.data()), pl.size()));
}

void AdminService::updatePassword(const std::string& payloadJson)
{
    nlohmann::json root;
    try
    {
        root = nlohmann::json::parse(payloadJson);
    }
    catch (const std::exception& e)
    {
        LOG_WARN("Local user update dropped: payload is not valid JSON (error={})", e.what());
        return;
    }

    const std::string username = root.value("username", "");
    if (username.empty())
    {
        LOG_WARN("Local user update dropped: no username");
        return;
    }

    if (root.value("remove", false))
    {
        const bool gone = pz::db::Database::instance().exec(
            "DELETE FROM local_users WHERE username = $1", {username});
        if (gone)
            LOG_INFO("Local user removed (username={})", username);
        else
            LOG_ERROR("Local user removal failed: local_users delete did not apply — check the database (username={})",
                      username);
        return;
    }

    const std::string hash = root.value("password_hash", "");
    const std::string salt = root.value("salt", "");
    if (hash.empty() || salt.empty())
    {
        LOG_WARN("Local user update dropped: no credential and not a removal (username={})", username);
        return;
    }

    const std::string oid = root.value("oid", "");
    const bool mustChange = false;

    const bool ok = pz::db::Database::instance().exec(
        "INSERT INTO local_users (username, password_hash, salt, must_change, oid) "
        "VALUES ($1, $2, $3, $4, COALESCE(NULLIF($5,''), gen_random_uuid()::text)) "
        "ON CONFLICT (username) DO UPDATE SET "
        "password_hash = EXCLUDED.password_hash, salt = EXCLUDED.salt, "
        "must_change = EXCLUDED.must_change, updated_at = now()",
        {username, hash, salt, mustChange ? "true" : "false", oid});

    if (ok)
        LOG_INFO("Local user credential updated (username={}, must_change={})", username, mustChange);
    else
        LOG_ERROR("Local user credential not saved: local_users write failed — check the database (username={})",
                  username);
}

}
