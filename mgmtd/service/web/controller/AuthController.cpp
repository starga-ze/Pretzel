#include "service/web/controller/AuthController.h"

#include "service/MgmtdServiceManager.h"

#include "service/web/WebUtil.h"

#include "router/MgmtdTxRouter.h"

#include "http/HttpMessage.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"

#include <nlohmann/json.hpp>

#include <memory>
#include <string>
#include <vector>

namespace pz::mgmtd
{

using json = nlohmann::json;

namespace
{
void persistCredential(MgmtdServiceManager& sm, const std::string& username,
                       const AuthService::Credential& cred)
{
    const json payload = {{"username", username},
                          {"password_hash", cred.passwordHash},
                          {"salt", cred.salt},
                          {"must_change", false}};
    const std::string payloadStr = payload.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Mgmtd);
    msg->setDst(pz::ipc::IpcDaemon::Engined);
    msg->setCmd(pz::ipc::IpcCmd::LocalUserUpdate);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(payloadStr.begin(), payloadStr.end()));

    sm.txRouter().handleIpcMessage(std::move(msg));
}

}

void AuthController::login(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    try
    {
        const auto body = json::parse(req.body);
        const auto username = body.at("username").get<std::string>();
        const auto password = body.at("password").get<std::string>();

        const auto result = sm.authService().login(username, password);
        if (result.throttled)
            return fill(resp, 429, R"({"error":"too many failed attempts — try again shortly"})");
        if (!result.success)
            return fill(resp, 401, R"({"error":"invalid credentials"})");

        if (result.rehashNeeded)
        {
            const auto cred = sm.authService().makeCredential(password);
            if (cred.passwordHash.empty())
            {
                LOG_WARN("Credential hash upgrade skipped: rehash failed; login proceeds on the old hash (username={})",
                         username);
            }
            else
            {
                persistCredential(sm, username, cred);
                LOG_INFO("Credential upgraded to the current hash format (username={})", username);
            }
        }

        const json okBody = {{"status", "ok"}, {"must_change", result.mustChange}};
        fill(resp, 200, okBody.dump());
        resp.setCookie = "session=" + result.sessionId + "; HttpOnly; Path=/; SameSite=Strict";
    }
    catch (const std::exception& e)
    {
        LOG_DEBUG("Login request rejected with 400: body is malformed (error={})", e.what());
        fill(resp, 400, R"({"error":"bad request"})");
    }
}

void AuthController::logout(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    sm.authService().logout(sessionCookie(req));

    fill(resp, 200, R"({"status":"logged_out"})");
    resp.setCookie = "session=; Path=/; Max-Age=0";
}

void AuthController::changePassword(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    try
    {
        const auto body = json::parse(req.body);
        const auto oldPass = body.at("old_password").get<std::string>();
        const auto newPass = body.at("new_password").get<std::string>();

        if (newPass.empty())
            return fill(resp, 400, R"({"error":"new password must not be empty"})");

        const std::string user = sm.authService().sessionUser(sessionCookie(req));
        if (user.empty())
            return fill(resp, 401, R"({"error":"unauthorized"})");
        if (!sm.authService().checkPassword(user, oldPass))
            return fill(resp, 401, R"({"error":"current password is incorrect"})");

        const auto cred = sm.authService().makeCredential(newPass);
        if (cred.passwordHash.empty())
        {
            LOG_ERROR("Password change aborted: new credential could not be generated; old password still valid "
                      "(username={})",
                      user);
            return fill(resp, 500, R"({"error":"could not generate the new credential"})");
        }

        persistCredential(sm, user, cred);

        LOG_DEBUG("Password change forwarded to engined (username={})", user);
        fill(resp, 200, R"({"status":"ok"})");
    }
    catch (const std::exception& e)
    {
        LOG_DEBUG("Password change request rejected with 400: body is malformed (error={})", e.what());
        fill(resp, 400, R"({"error":"bad request"})");
    }
}

void AuthController::whoami(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    const std::string user = sm.authService().sessionUser(sessionCookie(req));
    const json out = {{"username", user},
                      {"role", sm.authService().sessionRole(sessionCookie(req))}};
    fill(resp, 200, out.dump());
}

void AuthController::keepalive(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                               pz::http::HttpResponse& resp)
{
    if (!sm.authService().renewSession(sessionCookie(req)))
        return fill(resp, 401, R"({"error":"unauthorized","code":"UNAUTHENTICATED"})");

    const json out = {{"expires_in", sm.authService().sessionTtlSec()}};
    fill(resp, 200, out.dump());
}

}
