#include "service/api/controller/CredentialController.h"

#include "service/CollectordServiceManager.h"
#include "service/api/ApiService.h"
#include "algorithm/Timestamp.h"
#include "service/api/ApiUtil.h"
#include "service/api/controller/ConnectorTest.h"

#include "http/HttpClient.h"
#include "http/UrlEncode.h"
#include "util/Logger.h"
#include "util/Secret.h"

#include <nlohmann/json.hpp>

#include <chrono>
#include <memory>
#include <string>
#include <utility>

namespace pz::collectord
{

namespace
{

using json = nlohmann::json;

void finishKeygen(const std::shared_ptr<ConnectorTest>& ctx, const std::string& key)
{
    ctx->out["ok"] = !key.empty();
    if (!key.empty())
        ctx->out["message"] = "API key generated";

    if (!key.empty())
    {
        ctx->out["key"] = key;
        if (!ctx->expiresAt.empty())
            ctx->out["expires_at"] = ctx->expiresAt;
    }

    if (!ctx->keyOid.empty())
    {
        sendApiCredentialState(*ctx->sm, ctx->keyOid, ctx->target.username, ctx->target.password, key, ctx->expiresAt,
                               !key.empty(), ctx->out.value("message", std::string()));

        if (!key.empty())
            ctx->api->rememberIssuedKey(ctx->keyOid, key);
    }

    ctx->out["stored"] = pz::util::secret::available();
    sendTestResponse(*ctx->sm, ctx->seqNo, ctx->out);
}

void onKeygen(std::shared_ptr<ConnectorTest> ctx, pz::http::ClientResponse res)
{
    const std::string key = readKeygenKey(res, !ctx->target.fingerprint.empty(), ctx->out);
    if (key.empty())
        LOG_WARN("API key generation failed: device returned no key (oid={}, host={}, reason={})", ctx->keyOid,
                 ctx->target.host, ctx->out.value("message", std::string()));
    else
        LOG_INFO("API key issued by device (oid={}, host={})", ctx->keyOid, ctx->target.host);
    finishKeygen(ctx, key);
}

void onSaseResponse(std::shared_ptr<ConnectorTest> ctx, pz::http::ClientResponse res)
{
    if (!res.tlsOk)
    {
        LOG_WARN("SASE token issuance failed: auth server unreachable (oid={}, seq={}, error={})", ctx->keyOid,
                 ctx->seqNo, res.error);
        ctx->out["steps"]["tls"] =
            stepJson(false, res.error.empty() ? "could not reach the SASE auth server" : res.error);
        ctx->out["message"] = res.error.empty() ? "could not reach the SASE auth server" : res.error;
        return finishKeygen(ctx, "");
    }
    ctx->out["steps"]["tls"] = stepJson(true, "connected to the SASE auth server");

    const auto body = json::parse(res.body, nullptr, false);
    const bool haveJson = !body.is_discarded() && body.is_object();

    if (res.status != 200)
    {
        std::string detail = "auth server returned HTTP " + std::to_string(res.status);
        if (haveJson)
        {
            const std::string e = body.value("error_description", body.value("error", std::string()));
            if (!e.empty())
                detail = e;
        }
        LOG_WARN("SASE token issuance rejected by auth server — check client id/secret and TSG (oid={}, seq={}, "
                 "http_status={}, detail={})",
                 ctx->keyOid, ctx->seqNo, res.status, detail);
        ctx->out["steps"]["auth"] = stepJson(false, detail);
        ctx->out["message"] = detail;
        return finishKeygen(ctx, "");
    }

    const std::string token = haveJson ? body.value("access_token", std::string()) : std::string();
    if (token.empty())
    {
        LOG_WARN("SASE token issuance failed: response has no access_token (oid={}, seq={})", ctx->keyOid, ctx->seqNo);
        ctx->out["steps"]["auth"] = stepJson(false, "no access_token in the auth server response");
        ctx->out["message"] = "token issuance failed";
        return finishKeygen(ctx, "");
    }

    const long expiresIn = haveJson ? body.value("expires_in", 0L) : 0L;
    if (expiresIn > 0)
    {
        ctx->expiresAt =
            pz::algorithm::utcTimestamp(std::chrono::system_clock::now() + std::chrono::seconds(expiresIn));
    }

    LOG_INFO("SASE token issued (oid={}, tsg={}, expires_in={}s)", ctx->keyOid, ctx->target.host, expiresIn);
    ctx->out["steps"]["auth"] = stepJson(true, "access token issued");
    finishKeygen(ctx, token);
}

void runSaseToken(const std::shared_ptr<ConnectorTest>& ctx)
{
    const TestTarget& t = ctx->target;

    const HostPath hp = splitHostPath(t.keygenEndpoint, kSaseAuthHost, kSaseTokenPath);
    auto req = buildOAuthTokenRequest(hp, t.username, t.password, t.host);

    LOG_DEBUG("SASE token request (seq={}, tsg={}, auth_host={})", ctx->seqNo, t.host, hp.host);
    pz::http::requestAsync(ctx->sm->ioContext(), std::move(req),
                           [ctx](pz::http::ClientResponse res) { onSaseResponse(ctx, std::move(res)); });
}

}

void CredentialController::runKeygenTest(ApiService& api, CollectordServiceManager& sm, std::uint32_t seqNo,
                                         const json& input)
{
    auto ctx = std::make_shared<ConnectorTest>();
    ctx->api = &api;
    ctx->sm = &sm;
    ctx->seqNo = seqNo;
    ctx->input = input;

    try
    {
        ctx->keyOid = input.value("oid", std::string());
        ctx->target = parseTestTarget(input);

        if (ctx->target.password.empty())
        {
            if (const IssuedCredential* cred = api.credentialFor(ctx->keyOid))
            {
                if (ctx->target.username.empty())
                    ctx->target.username = cred->id;
                ctx->target.password = cred->pw;
            }
        }

        const TestTarget& t = ctx->target;

        LOG_DEBUG("API key generation requested (seq={}, host={}, type={}, auth_profile={})", seqNo, t.host,
                  t.deviceType, t.authProfileOid);

        if (t.host.empty())
            return rejectTest(ctx, "target is required");

        ctx->out["steps"] = json::object();

        if (t.deviceType == "sase")
        {
            if (t.username.empty() || t.password.empty())
                return rejectTest(ctx, "the SASE client id and client secret are required to issue a token");
            return runSaseToken(ctx);
        }

        const std::string stored = api.issuedKey(t.authProfileOid);
        if (!stored.empty())
        {
            ctx->out["steps"]["auth"] = stepJson(true, "using the key already issued for this profile");
            ctx->out["used_stored_key"] = true;
            return finishKeygen(ctx, stored);
        }

        if (t.username.empty() || t.password.empty())
            return rejectTest(ctx, "no key has been issued for this API key yet, and its password is not "
                                   "available — enter the password on the API Key page and run the key "
                                   "generation once");

        pz::http::requestAsync(sm.ioContext(), buildKeygenRequest(t),
                               [ctx](pz::http::ClientResponse res) { onKeygen(ctx, std::move(res)); });
    }
    catch (const std::exception& e)
    {
        LOG_WARN("API key generation not started: request is malformed (seq={}, error={})", seqNo, e.what());
        json out;
        out["ok"] = false;
        out["steps"] = json::object();
        out["message"] = std::string("test could not be started: ") + e.what();
        sendTestResponse(sm, seqNo, out);
    }
}

void CredentialController::storeCredential(ApiService& api, CollectordServiceManager& sm, std::uint32_t seqNo,
                                           const json& input)
{
    json out;
    out["steps"] = json::object();

    try
    {
        const std::string oid = input.value("oid", std::string());

        std::string username;
        std::string password;
        if (const auto secrets = input.value("secrets", json::object()); secrets.is_object())
        {
            username = secrets.value("username", std::string());
            password = secrets.value("password", std::string());
        }

        if (oid.empty() || password.empty())
        {
            out["ok"] = false;
            out["message"] = "the API Key and its password are both required";
        }
        else if (!sendApiCredentialStore(sm, oid, username, password))
        {
            LOG_ERROR("Credential not stored: secret store unavailable — check credentials.key (oid={})", oid);
            out["ok"] = false;
            out["message"] = "the credential store is unavailable — the password was not saved";
        }
        else
        {
            api.rememberCredential(oid, username, password);
            LOG_INFO("API credential stored (oid={})", oid);
            out["ok"] = true;
            out["message"] = "credential saved";
        }
    }
    catch (const std::exception& e)
    {
        LOG_WARN("Credential store request failed: request is malformed (seq={}, error={})", seqNo, e.what());
        out["ok"] = false;
        out["message"] = std::string("the credential could not be saved: ") + e.what();
    }

    sendTestResponse(sm, seqNo, out);
}

void CredentialController::runTlsProbe(CollectordServiceManager& sm, std::uint32_t seqNo, const json& input)
{
    auto ctx = std::make_shared<ConnectorTest>();
    ctx->sm = &sm;
    ctx->seqNo = seqNo;
    ctx->input = input;

    try
    {
        ctx->target = parseTestTarget(input);
        const TestTarget& t = ctx->target;
        ctx->out["steps"] = json::object();

        if (t.host.empty())
            return rejectTest(ctx, "target is required");

        LOG_DEBUG("TLS probe requested (seq={}, host={}, port={})", seqNo, t.host, t.port);

        pz::http::ClientRequest req = baseRequest(t);
        req.method = "GET";
        req.target = "/";

        pz::http::requestAsync(sm.ioContext(), std::move(req), [ctx](pz::http::ClientResponse res) {
            const bool hadPin = !ctx->target.fingerprint.empty();
            const bool trusted = recordTlsStep(res, hadPin, ctx->out);
            const bool haveFingerprint = !ctx->out.value("fingerprint", std::string()).empty();
            ctx->out["ok"] = haveFingerprint;

            if (trusted)
                ctx->out["message"] = "certificate already trusted";
            else if (haveFingerprint && !hadPin)
                ctx->out["message"] = "certificate retrieved — confirm the fingerprint to trust it";

            sendTestResponse(*ctx->sm, ctx->seqNo, ctx->out);
        });
    }
    catch (const std::exception& e)
    {
        LOG_WARN("TLS probe not started: request is malformed (seq={}, error={})", seqNo, e.what());
        json out;
        out["ok"] = false;
        out["steps"] = json::object();
        out["message"] = std::string("probe could not be started: ") + e.what();
        sendTestResponse(sm, seqNo, out);
    }
}

}
