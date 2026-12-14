#include "service/web/controller/UserController.h"

#include "service/MgmtdServiceManager.h"
#include "service/web/WebUtil.h"

#include "router/MgmtdTxRouter.h"

#include "db/Database.h"
#include "http/HttpMessage.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"
#include "util/PasswordHash.h"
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
constexpr std::size_t kMinPasswordChars = 8;

}

void UserController::credentials(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    (void)req;

    json out = json::object();
    try
    {
        for (const auto& r : pz::db::Database::instance().queryRows(
                 "SELECT oid, username, (password_hash <> '')::int, must_change::int, "
                 "COALESCE(to_char(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF'), '') "
                 "FROM local_users"))
        {
            if (r.size() < 5 || r[0].empty())
                continue;
            out[r[0]] = {{"username", r[1]},
                         {"stored", r[2] == "1"},
                         {"must_change", r[3] == "1"},
                         {"updated_at", r[4]}};
        }
    }
    catch (const std::exception& ex)
    {
        static pz::util::LogThrottle s_queryThrottle{std::chrono::seconds(60)};
        if (s_queryThrottle.allow())
            LOG_ERROR("Local account state query failed; request answered with an error (error={}, suppressed={})",
                      ex.what(), s_queryThrottle.suppressed());
    }

    const std::string me = sm.authService().sessionUser(sessionCookie(req));

    fill(resp, 200, json{{"users", std::move(out)},
                         {"self", me},
                         {"role", sm.authService().sessionRole(sessionCookie(req))}}.dump());
}

void UserController::credentialStore(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    const std::string oid = input.value("oid", std::string());
    const std::string username = input.value("username", std::string());
    if (oid.empty() || username.empty())
        return fill(resp, 400, R"({"error":"oid and username are required"})");

    if (!sm.authService().sessionIsAdmin(sessionCookie(req)))
    {
        LOG_WARN("Account change refused: requester is not an admin (username={})",
                 sm.authService().sessionUser(sessionCookie(req)));
        return fill(resp, 403, R"({"error":"only an admin may change accounts","code":"FORBIDDEN"})");
    }

    const bool remove = input.value("remove", false);
    const std::string me = sm.authService().sessionUser(sessionCookie(req));

    if (remove && username == me)
        return fill(resp, 409, R"({"error":"you cannot remove the account you are signed in as"})");

    json payload = {{"oid", oid}, {"username", username}};

    if (remove)
    {
        try
        {
            const auto rows = pz::db::Database::instance().queryRows("SELECT count(*) FROM local_users");
            if (!rows.empty() && !rows.front().empty() && rows.front()[0] == "1")
                return fill(resp, 409, R"({"error":"this is the last local account — the appliance would have no way in"})");
        }
        catch (const std::exception& ex)
        {
            LOG_ERROR("Account removal refused: local_users count query failed (error={})", ex.what());
            return fill(resp, 503, R"({"error":"the account list could not be read"})");
        }

        payload["remove"] = true;
        LOG_DEBUG("Local account removal forwarded to engined (username={})", username);
    }
    else
    {
        const std::string password = input.value("password", std::string());
        if (password.size() < kMinPasswordChars)
            return fill(resp, 400,
                        json{{"error", "the password must be at least " + std::to_string(kMinPasswordChars)
                                       + " characters"}}.dump());

        const auto cred = sm.authService().makeCredential(password);
        payload["password_hash"] = cred.passwordHash;
        payload["salt"] = cred.salt;
        payload["must_change"] = false;
        LOG_DEBUG("Local account credential sealed and forwarded to engined (username={})", username);
    }

    const std::string body = payload.dump();
    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Mgmtd);
    msg->setDst(pz::ipc::IpcDaemon::Engined);
    msg->setCmd(pz::ipc::IpcCmd::LocalUserUpdate);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(body.begin(), body.end()));
    sm.txRouter().handleIpcMessage(std::move(msg));

    fill(resp, 202, json{{"oid", oid}, {"status", "pending"}}.dump());
}

}
