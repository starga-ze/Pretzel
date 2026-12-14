#include "service/web/controller/UserRequestController.h"

#include "service/web/WebUtil.h"

#include "config/Config.h"
#include "db/Database.h"
#include "http/HttpMessage.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "service/MgmtdServiceManager.h"
#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <string>

namespace pz::mgmtd
{

using json = nlohmann::json;

namespace
{
constexpr const char* kTs = "YYYY-MM-DD\"T\"HH24:MI:SSOF";

json findByOid(const json& arr, const std::string& oid)
{
    for (const auto& x : arr)
        if (x.is_object() && x.value("oid", std::string()) == oid)
            return x;
    return json::object();
}

void sendSaseCall(MgmtdServiceManager& sm, std::uint32_t ticket, json call)
{
    const std::string payload = call.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Mgmtd);
    msg->setDst(pz::ipc::IpcDaemon::Collectord);
    msg->setCmd(pz::ipc::IpcCmd::ApiSaseCallRequest);
    msg->setSeqNo(ticket);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(payload.begin(), payload.end()));

    sm.txRouter().handleIpcMessage(std::move(msg));
}

json docOrNull(const std::string& raw)
{
    if (raw.empty())
        return nullptr;
    json v = json::parse(raw, nullptr, false);
    return v.is_discarded() ? json(nullptr) : v;
}

}

void UserRequestController::list(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                 pz::http::HttpResponse& resp)
{
    (void)sm;

    const std::string site = queryParam(req.target, "site");
    const std::string status = queryParam(req.target, "status");
    int limit = 200;
    if (const auto raw = queryParam(req.target, "limit"); !raw.empty())
    {
        try { limit = std::clamp(std::stoi(raw), 1, 1000); }
        catch (...) { limit = 200; }
    }

    if (site.empty())
        return fill(resp, 400, json{{"error", "site is required"}}.dump());

    json body;
    body["rows"] = json::array();

    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            std::string("SELECT id, COALESCE(type,''), COALESCE(status,''), "
                        "COALESCE(to_char(created_at, '")
                + kTs + "'),''), COALESCE(to_char(response_time, '" + kTs
                + "'),''), list_json::text, connector_oid, endpoint_oid "
                  "FROM pb_user_request "
                  "WHERE site_oid = $1 AND ($2 = '' OR status = $2) "
                  "ORDER BY created_at DESC NULLS LAST LIMIT $3::int",
            {site, status, std::to_string(limit)});

        for (const auto& r : rows)
        {
            if (r.size() < 8)
                continue;
            body["rows"].push_back({{"id", r[0]},
                                    {"type", r[1]},
                                    {"status", r[2]},
                                    {"created_at", r[3]},
                                    {"response_time", r[4]},
                                    {"list", docOrNull(r[5])},
                                    {"connector_oid", r[6]},
                                    {"endpoint_oid", r[7]}});
        }
    }
    catch (const std::exception& e)
    {
        static pz::util::LogThrottle s_queryThrottle{std::chrono::seconds(60)};
        if (s_queryThrottle.allow())
            LOG_ERROR("User request query failed; request answered with an error (error={}, suppressed={})", e.what(),
                      s_queryThrottle.suppressed());
        return fill(resp, 500, json{{"error", "user requests unavailable"}}.dump());
    }

    fill(resp, 200, body.dump());
}


void UserRequestController::action(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                   pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    const std::string id = input.value("id", std::string());
    const std::string action = input.value("action", std::string());
    if (id.empty())
        return fill(resp, 400, json{{"error", "the request id is required"}}.dump());
    if (action != "approve" && action != "decline" && action != "revoke")
        return fill(resp, 400, json{{"error", "action must be approve, decline or revoke"}}.dump());

    std::string connectorOid;
    std::string endpointOid;
    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            "SELECT connector_oid, endpoint_oid FROM pb_user_request WHERE id = $1", {id});
        if (rows.empty() || rows[0].size() < 2)
            return fill(resp, 404, json{{"error", "no such request on this appliance"}}.dump());
        connectorOid = rows[0][0];
        endpointOid = rows[0][1];
    }
    catch (const std::exception& e)
    {
        LOG_ERROR("User request lookup failed; action not sent (error={})", e.what());
        return fill(resp, 500, json{{"error", "the request could not be looked up"}}.dump());
    }

    const auto& conn = pz::config::Config::section(pz::config::scope::kPretzel, "connector");
    const json endpoint = findByOid(conn.value("endpoints", json::array()), endpointOid);
    const json connector = findByOid(conn.value("connectors", json::array()), connectorOid);

    std::string path = endpoint.value("path", std::string());
    const std::string host = endpoint.value("host", std::string());
    const std::string authProfile = connector.value("auth_profile", std::string());
    if (host.empty() || path.empty() || path.front() != '/' || authProfile.empty())
        return fill(resp, 409,
                    json{{"error", "the endpoint or credential this request came from is gone"}}.dump());

    if (path.back() == '/')
        path.pop_back();

    json vendorBody = json::object();
    if (action == "revoke")
    {
        path += "/" + id + "/revoke";
        const std::string comment = input.value("comment", std::string());
        if (!comment.empty())
            vendorBody["revokerComment"] = comment;
    }
    else
    {
        path += "/" + id + "/action";
        vendorBody["action"] = action;
        const std::string comment = input.value("comment", std::string());
        if (!comment.empty())
            vendorBody["adminComment"] = comment;
        const std::string bypass = input.value("bypass", std::string());
        if (action == "approve" && !bypass.empty())
            vendorBody["adminBypassTimeframe"] = bypass;
    }

    json call;
    call["host"] = host;
    call["path"] = path;
    call["method"] = "POST";
    call["api_key_oid"] = authProfile;
    call["headers"] = endpoint.value("headers", json::array());
    call["body"] = vendorBody;

    const std::uint32_t ticket = sm.nextApiTestTicket();
    sendSaseCall(sm, ticket, std::move(call));

    LOG_INFO("Prisma Browser user request action sent (ticket={}, id={}, action={}, username={})", ticket, id, action,
             sm.authService().sessionUser(sessionCookie(req)));
    fill(resp, 202, json{{"ticket", ticket}, {"status", "pending"}}.dump());
}

}
