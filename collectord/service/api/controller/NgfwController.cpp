#include "service/api/controller/NgfwController.h"

#include "service/CollectordServiceManager.h"
#include "service/api/ApiService.h"
#include "service/api/ApiUtil.h"
#include "service/api/controller/ConnectorTest.h"

#include "http/HttpClient.h"
#include "http/UrlEncode.h"
#include "util/Logger.h"

#include <nlohmann/json.hpp>

#include <cstddef>
#include <memory>
#include <string>
#include <utility>

namespace pz::collectord
{

namespace
{

using json = nlohmann::json;

void onEndpointResponse(std::shared_ptr<ConnectorTest> ctx, pz::http::ClientResponse res)
{
    const std::string apiType = ctx->input.value("subtype", ctx->input.value("api_type", std::string("rest")));
    const std::uint32_t seqNo = ctx->seqNo;
    json& out = ctx->out;

    if (!recordTlsStep(res, !ctx->target.fingerprint.empty(), out))
    {
        LOG_DEBUG("NGFW endpoint test stopped at TLS (seq={}, error={})", seqNo, out.value("message", std::string()));
        out["ok"] = false;
        return sendTestResponse(*ctx->sm, seqNo, out);
    }

    if (res.status == 0)
    {
        const std::string error = res.error.empty() ? "no response from the device" : res.error;
        LOG_DEBUG("NGFW endpoint test got no response (seq={}, error={})", seqNo, error);
        out["steps"]["endpoint"] = stepJson(false, error);
        out["ok"] = false;
        out["message"] = error;
        return sendTestResponse(*ctx->sm, seqNo, out);
    }

    const bool truncated = res.body.size() > kMaxSampleBody;
    const bool rejected = (res.status == 200) && xmlRejected(res.body);
    const bool ok = (res.status == 200) && !rejected;

    if (ok)
        LOG_DEBUG("NGFW endpoint test passed (seq={}, status={}, bytes={})", seqNo, res.status, res.body.size());
    else
        LOG_DEBUG("NGFW endpoint test failed (seq={}, status={}, bytes={}, rejected_by_device={})", seqNo, res.status,
                  res.body.size(), rejected);

    out["steps"]["endpoint"] =
        stepJson(ok, "HTTP " + std::to_string(res.status) +
                         (ok ? "" : " — " + (apiType == "xml" ? xmlErrorMessage(res.body) : res.body.substr(0, 160))));
    out["ok"] = ok;
    out["response"] = {{"status", res.status},
                       {"body", res.body.substr(0, kMaxSampleBody)},
                       {"bytes", res.body.size()},
                       {"truncated", truncated}};
    out["message"] = ok         ? "endpoint responded"
                     : rejected ? "the device refused the command: " + xmlErrorMessage(res.body)
                                : "endpoint returned HTTP " + std::to_string(res.status);

    sendTestResponse(*ctx->sm, seqNo, out);
}

void callEndpoint(const std::shared_ptr<ConnectorTest>& ctx, const std::string& key)
{
    const TestTarget& target = ctx->target;
    const json& input = ctx->input;
    json& out = ctx->out;

    auto call = baseRequest(target);

    const std::string apiType = input.value("subtype", input.value("api_type", std::string("rest")));
    const std::string endpoint = input.value("endpoint", std::string());

    std::string path = endpoint;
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

    call.target = path;

    std::string displayTarget = path;

    if (apiType == "xml")
    {
        const char sep = (path.find('?') == std::string::npos) ? '?' : '&';
        call.target += sep + std::string("key=") + pz::http::urlEncode(key);
        displayTarget += sep + std::string("key=<redacted>");
    }
    else
    {
        call.headers.emplace_back("X-PAN-KEY", key);
    }

    const std::string portPart = (target.port == 443) ? "" : ":" + std::to_string(target.port);
    const std::string displayUrl = "https://" + target.host + portPart + displayTarget;
    out["request"] = {{"method", "GET"},
                      {"url", displayUrl},
                      {"key_delivery", apiType == "xml" ? "key= query parameter" : "X-PAN-KEY header"}};

    LOG_TRACE("NGFW endpoint request (seq={}, GET {})", ctx->seqNo, displayUrl);

    pz::http::requestAsync(ctx->sm->ioContext(), std::move(call),
                           [ctx](pz::http::ClientResponse res) { onEndpointResponse(ctx, std::move(res)); });
}

void onKeygenForEndpoint(std::shared_ptr<ConnectorTest> ctx, pz::http::ClientResponse res)
{
    const std::string key = readKeygenKey(res, !ctx->target.fingerprint.empty(), ctx->out);
    if (key.empty())
    {
        ctx->out["ok"] = false;
        return sendTestResponse(*ctx->sm, ctx->seqNo, ctx->out);
    }
    callEndpoint(ctx, key);
}

}

void NgfwController::runEndpointTest(ApiService& api, CollectordServiceManager& sm, std::uint32_t seqNo,
                                         const json& input)
{
    auto ctx = std::make_shared<ConnectorTest>();
    ctx->api = &api;
    ctx->sm = &sm;
    ctx->seqNo = seqNo;
    ctx->input = input;

    try
    {
        ctx->target = parseTestTarget(input);
        const TestTarget& t = ctx->target;

        LOG_DEBUG("NGFW endpoint test requested (seq={}, host={}, auth_profile={})", seqNo, t.host, t.authProfileOid);

        if (t.host.empty())
            return rejectTest(ctx, "target is required");

        const std::string endpoint = input.value("endpoint", std::string());
        const std::string apiType = input.value("subtype", input.value("api_type", std::string("rest")));
        if (endpoint.empty() || endpoint.front() != '/')
            return rejectTest(ctx, "endpoint must be a path starting with /");
        if (apiType != "xml" && apiType != "rest")
            return rejectTest(ctx, "subtype must be xml or rest");
        if (!input.value("params", json::array()).is_array())
            return rejectTest(ctx, "params must be an array of {name, value}");

        ctx->out["steps"] = json::object();

        const std::string stored = api.issuedKey(t.authProfileOid);
        if (!stored.empty())
        {
            ctx->out["steps"]["auth"] = stepJson(true, "using the key already issued for this profile");
            ctx->out["used_stored_key"] = true;
            return callEndpoint(ctx, stored);
        }

        if (t.username.empty() || t.password.empty())
            return rejectTest(ctx, "no key has been issued for this API key yet, and its password is not "
                                   "available — enter the password on the API Key page and run the key "
                                   "generation once");

        pz::http::requestAsync(sm.ioContext(), buildKeygenRequest(t),
                               [ctx](pz::http::ClientResponse res) { onKeygenForEndpoint(ctx, std::move(res)); });
    }
    catch (const std::exception& e)
    {
        LOG_WARN("NGFW endpoint test not started: request is malformed (seq={}, error={})", seqNo, e.what());
        json out;
        out["ok"] = false;
        out["steps"] = json::object();
        out["message"] = std::string("test could not be started: ") + e.what();
        sendTestResponse(sm, seqNo, out);
    }
}

}
