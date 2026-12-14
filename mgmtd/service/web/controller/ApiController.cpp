#include "service/web/controller/ApiController.h"

#include "service/MgmtdServiceManager.h"

#include "service/web/WebUtil.h"

#include "router/MgmtdTxRouter.h"

#include "db/Database.h"
#include "http/HttpMessage.h"
#include "http/UrlEncode.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <nlohmann/json.hpp>

#include <cstdint>
#include <cstdlib>
#include <memory>
#include <string>
#include <vector>

namespace pz::mgmtd
{

using json = nlohmann::json;

namespace
{
std::string fullEndpoint(const json& input)
{
    std::string path = input.value("endpoint", std::string());
    for (const auto& p : input.value("params", json::array()))
    {
        if (!p.is_object())
            continue;
        const std::string name = p.value("name", std::string());
        if (name.empty())
            continue;
        path += (path.find('?') == std::string::npos) ? '?' : '&';
        path += pz::http::urlEncode(name) + "=" + pz::http::urlEncode(p.value("value", std::string()));
    }
    return path;
}

std::string connectorTestInputError(const json& input, bool endpointMode)
{
    if (input.value("target", std::string()).empty())
        return "target is required";

    const auto secrets = input.value("secrets", json::object());
    const bool haveCredential = secrets.is_object() && !secrets.value("username", std::string()).empty() &&
                                !secrets.value("password", std::string()).empty();
    const bool namesProfile = !input.value("api_key_oid", std::string()).empty();

    const bool storedCredential = input.value("stored_credential", false);
    if (!endpointMode && !haveCredential && !storedCredential)
        return "generating a key needs the username and password — enter them on the API Key page";

    if (endpointMode && !haveCredential && !namesProfile)
        return "this test has no API key to use — pick one on the connector, or enter the "
               "password on the API Key page and generate a key once";

    if (!endpointMode)
        return {};

    const std::string endpoint = input.value("endpoint", std::string());
    if (endpoint.empty() || endpoint.front() != '/')
        return "endpoint must be a path starting with /";

    const std::string apiType = input.value("api_type", std::string("rest"));
    if (apiType != "xml" && apiType != "rest")
        return "api_type must be xml or rest";

    if (!input.value("params", json::array()).is_array())
        return "params must be an array of {name, value}";

    return {};
}

void sendConnectorTest(MgmtdServiceManager& sm, std::uint32_t ticket, json input, pz::ipc::IpcCmd cmd)
{
    const std::string payload = input.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Mgmtd);
    msg->setDst(pz::ipc::IpcDaemon::Collectord);
    msg->setCmd(cmd);
    msg->setSeqNo(ticket);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(payload.begin(), payload.end()));

    sm.txRouter().handleIpcMessage(std::move(msg));
}

}

void ApiController::keygenTest(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    if (const auto err = connectorTestInputError(input, false); !err.empty())
    {
        LOG_DEBUG("Key generation test rejected before dispatch (host={}, reason={})",
                  input.value("target", std::string()), err);
        return fill(resp, 400, json{{"error", err}}.dump());
    }

    const std::uint32_t ticket = sm.nextApiTestTicket();
    const std::string host = input.value("target", std::string());
    sendConnectorTest(sm, ticket, std::move(input), pz::ipc::IpcCmd::ApiKeygenRequest);

    LOG_DEBUG("Key generation test forwarded to collectord (ticket={}, host={})", ticket, host);
    fill(resp, 202, json{{"ticket", ticket}, {"status", "pending"}}.dump());
}

void ApiController::endpointTest(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    if (const auto err = connectorTestInputError(input, true); !err.empty())
    {
        LOG_DEBUG("Endpoint test rejected before dispatch (host={}, endpoint={}, reason={})",
                  input.value("target", std::string()), fullEndpoint(input), err);
        return fill(resp, 400, json{{"error", err}}.dump());
    }

    const std::uint32_t ticket = sm.nextApiTestTicket();
    const std::string host = input.value("target", std::string());
    const std::string endpoint = fullEndpoint(input);
    sendConnectorTest(sm, ticket, std::move(input), pz::ipc::IpcCmd::ApiEndpointTestRequest);

    LOG_DEBUG("Endpoint test forwarded to collectord (ticket={}, host={}, endpoint={})", ticket, host, endpoint);
    fill(resp, 202, json{{"ticket", ticket}, {"status", "pending"}}.dump());
}

void ApiController::saseTest(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    if (input.value("oid", std::string()).empty() || input.value("url", std::string()).empty())
        return fill(resp, 400, R"({"error":"the device and probe URL are both required"})");

    const std::uint32_t ticket = sm.nextApiTestTicket();
    sendConnectorTest(sm, ticket, std::move(input), pz::ipc::IpcCmd::ApiSaseTestRequest);
    LOG_DEBUG("SASE health test forwarded to collectord (ticket={})", ticket);
    fill(resp, 202, json{{"ticket", ticket}, {"status", "pending"}}.dump());
}

void ApiController::saseKeyStore(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    if (input.value("oid", std::string()).empty() || input.value("api_key", std::string()).empty())
        return fill(resp, 400, R"({"error":"the device and api-key are both required"})");

    const std::uint32_t ticket = sm.nextApiTestTicket();
    const std::string oid = input.value("oid", std::string());
    sendConnectorTest(sm, ticket, std::move(input), pz::ipc::IpcCmd::ApiSaseKeyStoreRequest);

    LOG_DEBUG("SASE API key store forwarded to collectord (ticket={}, oid={})", ticket, oid);
    fill(resp, 202, json{{"ticket", ticket}, {"status", "pending"}}.dump());
}

void ApiController::credentialStore(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    const auto secrets = input.value("secrets", json::object());
    const bool havePassword = secrets.is_object() && !secrets.value("password", std::string()).empty();
    if (input.value("oid", std::string()).empty() || !havePassword)
        return fill(resp, 400, R"({"error":"the API Key and its password are both required"})");

    const std::uint32_t ticket = sm.nextApiTestTicket();
    const std::string oid = input.value("oid", std::string());
    sendConnectorTest(sm, ticket, std::move(input), pz::ipc::IpcCmd::ApiCredentialStoreRequest);

    LOG_DEBUG("API credential store forwarded to collectord (ticket={}, oid={})", ticket, oid);
    fill(resp, 202, json{{"ticket", ticket}, {"status", "pending"}}.dump());
}

void ApiController::tlsProbe(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    if (input.value("target", std::string()).empty())
        return fill(resp, 400, R"({"error":"target is required"})");

    const std::uint32_t ticket = sm.nextApiTestTicket();
    const std::string host = input.value("target", std::string());
    sendConnectorTest(sm, ticket, std::move(input), pz::ipc::IpcCmd::ApiTlsProbeRequest);

    LOG_DEBUG("TLS probe forwarded to collectord (ticket={}, host={})", ticket, host);
    fill(resp, 202, json{{"ticket", ticket}, {"status", "pending"}}.dump());
}

void ApiController::testResult(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    std::uint32_t ticket = 0;
    if (auto pos = req.target.find("ticket="); pos != std::string::npos)
        ticket = static_cast<std::uint32_t>(std::strtoul(req.target.c_str() + pos + 7, nullptr, 10));

    if (ticket == 0)
        return fill(resp, 400, R"({"error":"bad ticket"})");

    auto result = sm.takeApiTestResult(ticket);
    if (!result)
        return fill(resp, 200, R"({"status":"pending"})");

    json body = json::parse(*result, nullptr, false);
    if (body.is_discarded())
        return fill(resp, 500, R"({"status":"done","ok":false,"message":"malformed test result"})");

    body["status"] = "done";
    fill(resp, 200, body.dump());
}

void ApiController::keysState(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    (void)sm;
    (void)req;

    json out = json::object();
    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            "SELECT oid, (key_enc IS NOT NULL)::int, (id_enc IS NOT NULL AND pw_enc IS NOT NULL)::int, "
            "COALESCE(to_char(expires_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF'), ''), "
            "COALESCE(to_char(last_test_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF'), ''), "
            "COALESCE(last_test_ok::int::text, ''), COALESCE(last_test_note, '') "
            "FROM api_credential_state");

        for (const auto& r : rows)
        {
            if (r.size() < 7 || r[0].empty())
                continue;
            json e;
            e["stored"] = (r[1] == "1");
            e["has_credential"] = (r[2] == "1");
            if (!r[3].empty())
                e["expires_at"] = r[3];
            if (!r[4].empty())
                e["last_test"] = {{"at", r[4]}, {"ok", r[5] == "1"}, {"detail", r[6]}};
            e["kind"] = "api_key";
            out[r[0]] = std::move(e);
        }

        for (const auto& r : pz::db::Database::instance().queryRows(
                 "SELECT oid, (api_key_enc IS NOT NULL)::int FROM sase_device"))
        {
            if (r.size() < 2 || r[0].empty())
                continue;
            out[r[0]] = {{"stored", r[1] == "1"}, {"kind", "sase_device"}};
        }
    }
    catch (const std::exception& ex)
    {
        static pz::util::LogThrottle s_queryThrottle{std::chrono::seconds(60)};
        if (s_queryThrottle.allow())
            LOG_ERROR("API key state query failed; request answered with an error (error={}, suppressed={})", ex.what(),
                      s_queryThrottle.suppressed());
    }

    fill(resp, 200, out.dump());
}


void ApiController::onTestResponse(MgmtdServiceManager& sm, const pz::ipc::IpcMessage& msg)
{
    const auto& pl = msg.getPayload();
    if (pl.empty())
    {
        LOG_WARN("Connector test response from collectord is empty; ticket answered as failed (seq={})",
                 msg.getSeqNo());
        sm.setApiTestResult(msg.getSeqNo(), R"({"ok":false,"message":"the daemon returned an empty result"})");
        return;
    }

    sm.setApiTestResult(msg.getSeqNo(), std::string(pl.begin(), pl.end()));
}

}
