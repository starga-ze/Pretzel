#include "service/api/controller/ConnectorController.h"

#include "service/CollectordServiceManager.h"
#include "service/api/ApiService.h"
#include "service/api/ApiUtil.h"

#include "config/Config.h"
#include "http/HttpClient.h"
#include "http/UrlEncode.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <boost/asio/steady_timer.hpp>

#include <nlohmann/json.hpp>

#include <algorithm>
#include <chrono>
#include <strings.h>

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace pz::collectord
{
struct CollectorJob
{
    CollectordServiceManager* sm{nullptr};
    ApiService* api{nullptr};
    std::string connectorOid;
    std::string endpointOid;
    std::string authProfileOid;
    std::string objectOid;
    std::chrono::seconds interval{60};
    std::chrono::seconds keyWait{0};
    boost::asio::steady_timer timer;

    bool inFlight{false};
    bool runNowPending{false};

    pz::util::FailureLatch failLatch;
    bool keyWaitReported{false};

    explicit CollectorJob(boost::asio::io_context& ioc) : timer(ioc) {}
};

namespace
{

using json = nlohmann::json;

constexpr std::chrono::seconds kInitialDelay{3};

constexpr std::chrono::seconds kKeyWaitMin{2};
constexpr std::chrono::seconds kKeyWaitMax{30};

bool resolveDevice(const std::string& objectOid, std::string& host, std::uint16_t& port,
                   std::string& fingerprint)
{
    const auto& site = pz::config::Config::section(pz::config::scope::kPretzel, "site");
    json devices = json::array();
    for (const char* key : {"ngfw_devices", "sase_devices"})
        for (const auto& d : site.value(key, json::array()))
            devices.push_back(d);

    for (const auto& d : devices)
    {
        if (!d.is_object() || d.value("oid", std::string()) != objectOid)
            continue;

        std::string target = d.value("target", std::string());
        if (target.empty())
            return false;

        port = 443;
        if (target.front() != '[')
        {
            const auto colon = target.rfind(':');
            if (colon != std::string::npos && target.find(':') == colon)
            {
                try
                {
                    port = static_cast<std::uint16_t>(std::stoi(target.substr(colon + 1)));
                    target.erase(colon);
                }
                catch (const std::exception&)
                {
                }
            }
        }

        host = target;
        fingerprint = d.value("fingerprint", std::string());
        return true;
    }
    return false;
}

void sendSample(CollectordServiceManager& sm, const json& sample)
{
    const std::string payload = sample.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Collectord);
    msg->setDst(pz::ipc::IpcDaemon::Engined);
    msg->setCmd(pz::ipc::IpcCmd::ApiCollectionSample);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(payload.begin(), payload.end()));

    sm.txRouter().handleIpcMessage(std::move(msg));
}

}

void ConnectorController::armJob(std::shared_ptr<CollectorJob> job, std::chrono::seconds delay)
{
    job->timer.expires_after(delay);
    job->timer.async_wait(
        [this, job](const boost::system::error_code& ec)
        {
            if (ec)
                return;
            collectOnce(job);
        });
}

void ConnectorController::collectOnce(std::shared_ptr<CollectorJob> job)
{
    if (job->inFlight)
    {
        job->runNowPending = true;
        LOG_DEBUG("Collection deferred: a read of this endpoint is already in flight (connector={}, endpoint={})",
                  job->connectorOid, job->endpointOid);
        return;
    }

    ApiService& api = *job->api;

    const ApiEndpoint* ep = api.findEndpoint(job->endpointOid);
    if (!ep)
    {
        if (job->failLatch.fail())
            LOG_WARN("Collection failing: endpoint no longer exists; retrying every {}s (connector={}, endpoint={})",
                     job->interval.count(), job->connectorOid, job->endpointOid);
        return armJob(job, job->interval);
    }

    const std::string key = api.issuedKey(job->authProfileOid);
    if (key.empty())
    {
        job->keyWait = job->keyWait.count() ? std::min(job->keyWait * 2, kKeyWaitMax) : kKeyWaitMin;
        const auto wait = std::min(job->keyWait, job->interval);
        if (job->keyWait == kKeyWaitMax && !job->keyWaitReported)
            LOG_WARN("Collection stalled: no credential issued for the auth profile; retrying every {}s — generate a "
                     "key for it (connector={}, auth_profile={})",
                     wait.count(), job->connectorOid, job->authProfileOid);
        if (job->keyWait == kKeyWaitMax)
            job->keyWaitReported = true;
        return armJob(job, wait);
    }
    job->keyWait = std::chrono::seconds{0};
    job->keyWaitReported = false;

    if (ep->vendor == ApiVendor::Sase)
        return collectSaseOnce(std::move(job), *ep, key);

    std::string host;
    std::string fingerprint;
    std::uint16_t port = 443;
    if (!resolveDevice(job->objectOid, host, port, fingerprint))
    {
        if (job->failLatch.fail())
            LOG_WARN("Collection failing: device address could not be resolved from inventory; retrying every {}s "
                     "(connector={}, object={})",
                     job->interval.count(), job->connectorOid, job->objectOid);
        return armJob(job, job->interval);
    }

    pz::http::ClientRequest req;
    req.host = host;
    req.port = port;
    req.expectedFingerprint = fingerprint;
    req.timeout = std::chrono::seconds(10);

    std::string path = ep->path;
    for (const auto& p : ep->params)
    {
        if (p.name.empty())
            continue;
        path += (path.find('?') == std::string::npos) ? '?' : '&';
        path += pz::http::urlEncode(p.name) + "=" + pz::http::urlEncode(p.value);
    }

    if (ep->subtype == ApiSubtype::Xml)
    {
        const char sep = (path.find('?') == std::string::npos) ? '?' : '&';
        path += sep + std::string("key=") + pz::http::urlEncode(key);
    }
    else
    {
        req.headers.emplace_back("X-PAN-KEY", key);
    }
    req.target = path;

    job->runNowPending = false;
    job->inFlight = true;

    const auto startedAt = std::chrono::steady_clock::now();
    pz::http::requestAsync(job->sm->ioContext(), std::move(req),
                           [this, job, startedAt](pz::http::ClientResponse res)
                           { onResponse(job, startedAt, res); });
}

void ConnectorController::collectSaseOnce(std::shared_ptr<CollectorJob> job, const ApiEndpoint& ep,
                                          const std::string& token)
{
    std::string path = ep.path;
    for (const auto& p : ep.params)
    {
        if (p.name.empty())
            continue;
        path += (path.find('?') == std::string::npos) ? '?' : '&';
        path += pz::http::urlEncode(p.name) + "=" + pz::http::urlEncode(p.value);
    }

    pz::http::ClientRequest req;
    req.host = ep.host;
    req.port = 443;
    req.verifyCa = true;
    req.target = path;
    req.timeout = std::chrono::seconds(30);
    req.headers.emplace_back("Authorization", "Bearer " + token);

    for (const auto& h : ep.headers)
    {
        if (h.name.empty() || ::strcasecmp(h.name.c_str(), "authorization") == 0)
            continue;
        req.headers.emplace_back(h.name, h.value);
    }

    LOG_TRACE("SASE collection request (connector={}, GET https://{}{})", job->connectorOid, ep.host, path);

    job->runNowPending = false;
    job->inFlight = true;

    const auto startedAt = std::chrono::steady_clock::now();
    pz::http::requestAsync(job->sm->ioContext(), std::move(req),
                           [this, job, startedAt](pz::http::ClientResponse res)
                           { onResponse(job, startedAt, res); });
}

void ConnectorController::onResponse(std::shared_ptr<CollectorJob> job,
                                     std::chrono::steady_clock::time_point startedAt,
                                     const pz::http::ClientResponse& res)
{
    const auto latencyMs =
        std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - startedAt).count();

    const json sample = buildCollectionSample(job->connectorOid, job->endpointOid, res, latencyMs, kMaxSampleBody);

    if (sample.value("ok", false))
    {
        LOG_DEBUG("Collection sample ok (connector={}, endpoint={}, status={}, bytes={}, latency_ms={})",
                  job->connectorOid, job->endpointOid, res.status, res.body.size(), latencyMs);
        if (job->failLatch.ok())
        {
            LOG_INFO("Collection recovered (connector={}, endpoint={}, failed_polls={})", job->connectorOid,
                     job->endpointOid, job->failLatch.failures());
            job->failLatch.reset();
        }
    }
    else if (job->failLatch.fail())
    {
        LOG_WARN("Collection failing; sample recorded as failed, retrying every {}s (connector={}, endpoint={}, "
                 "http_status={}, error={})",
                 job->interval.count(), job->connectorOid, job->endpointOid, res.status,
                 sample.value("error", std::string()));
    }
    else
    {
        LOG_DEBUG("Collection sample failed (connector={}, endpoint={}, http_status={}, error={})", job->connectorOid,
                  job->endpointOid, res.status, sample.value("error", std::string()));
    }

    sendSample(*job->sm, sample);

    job->inFlight = false;

    if (job->runNowPending)
    {
        LOG_DEBUG("Collection run-now deferred during a read; running it now (connector={}, endpoint={})",
                  job->connectorOid, job->endpointOid);
        return armJob(job, std::chrono::seconds(0));
    }

    armJob(job, job->interval);
}

ConnectorController::ConnectorController() = default;
ConnectorController::~ConnectorController() = default;

void ConnectorController::runNow(const std::string& connectorOid, const std::string& endpointOid)
{
    for (const auto& job : m_jobs)
    {
        if (!job || job->connectorOid != connectorOid || job->endpointOid != endpointOid)
            continue;

        armJob(job, std::chrono::seconds(0));
        LOG_DEBUG("Collection run-now: next read brought forward (connector={}, endpoint={})", connectorOid,
                  endpointOid);
        return;
    }

    LOG_WARN("Collection run-now ignored: no job for this connector/endpoint — config may be stale (connector={}, "
             "endpoint={})",
             connectorOid, endpointOid);
}

void ConnectorController::start(CollectordServiceManager& sm, ApiService& api)
{
    int armed = 0;
    for (const auto& conn : api.connectors())
    {
        for (const auto& item : conn.items)
        {
            if (!item.enabled)
                continue;

            auto job = std::make_shared<CollectorJob>(sm.ioContext());
            job->sm = &sm;
            job->api = &api;
            job->connectorOid = conn.oid;
            job->endpointOid = item.endpointOid;
            job->authProfileOid = conn.authProfileOid;
            job->objectOid = conn.objectOid;
            job->interval = std::chrono::seconds(item.pollIntervalSec < 1 ? 60 : item.pollIntervalSec);

            m_jobs.push_back(job);
            armJob(job, std::min(kInitialDelay, job->interval));
            ++armed;
        }
    }

    LOG_INFO("API collector started (jobs={})", armed);
}

}
