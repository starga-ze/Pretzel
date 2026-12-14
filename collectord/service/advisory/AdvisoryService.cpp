#include "service/advisory/AdvisoryService.h"

#include "event/CollectordEventFactory.h"
#include "service/CollectordServiceManager.h"

#include "config/Config.h"
#include "http/HttpClient.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"

#include <boost/asio/io_context.hpp>
#include <boost/asio/steady_timer.hpp>

#include <nlohmann/json.hpp>

#include <openssl/evp.h>

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstdint>
#include <iomanip>
#include <memory>
#include <sstream>
#include <string>
#include <utility>
#include <vector>

namespace pz::collectord
{

using json = nlohmann::json;

namespace
{
constexpr const char* kDefaultHost = "security.paloaltonetworks.com";

constexpr int kDefaultIntervalSec = 6 * 60 * 60;

constexpr int kDefaultPageSize = 100;

constexpr int kDefaultMaxPages = 12;

constexpr std::chrono::milliseconds kPageThrottle{400};

constexpr std::chrono::seconds kInitialDelay{15};

constexpr std::size_t kBatchFlushBytes = 600 * 1024;

constexpr const char* kUserAgent = "pz-pretzel/1.0 (+security-advisory)";

std::string sha256Hex(const std::string& in)
{
    unsigned char digest[EVP_MAX_MD_SIZE] = {};
    unsigned int len = 0;

    EVP_MD_CTX* ctx = EVP_MD_CTX_new();
    if (!ctx)
        return {};
    if (EVP_DigestInit_ex(ctx, EVP_sha256(), nullptr) != 1
        || EVP_DigestUpdate(ctx, in.data(), in.size()) != 1
        || EVP_DigestFinal_ex(ctx, digest, &len) != 1)
    {
        EVP_MD_CTX_free(ctx);
        return {};
    }
    EVP_MD_CTX_free(ctx);

    std::ostringstream out;
    out << std::hex << std::setfill('0');
    for (unsigned int i = 0; i < len; ++i)
        out << std::setw(2) << static_cast<int>(digest[i]);
    return out.str();
}

std::string lower(std::string s)
{
    for (char& c : s)
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}

std::string normalizeSeverity(const json& a)
{
    for (const char* key : {"severity", "baseSeverity", "threatSeverity"})
    {
        if (!a.contains(key) || !a[key].is_string())
            continue;
        const std::string s = lower(a[key].get<std::string>());
        if (s == "critical" || s == "high" || s == "medium" || s == "low")
            return s;
    }
    return "none";
}

bool numberOf(const json& a, const char* key, double& out)
{
    if (!a.contains(key))
        return false;
    if (a[key].is_number())
    {
        out = a[key].get<double>();
        return true;
    }
    if (a[key].is_string())
    {
        try
        {
            out = std::stod(a[key].get<std::string>());
            return true;
        }
        catch (const std::exception&)
        {
        }
    }
    return false;
}

std::vector<std::string> stringArray(const json& a, const char* key)
{
    std::vector<std::string> out;
    if (!a.contains(key))
        return out;
    if (a[key].is_string())
    {
        out.push_back(a[key].get<std::string>());
        return out;
    }
    if (!a[key].is_array())
        return out;
    for (const auto& v : a[key])
        if (v.is_string())
            out.push_back(v.get<std::string>());
    return out;
}

json toRow(const json& a)
{
    json row;
    row["id"] = a.value("ID", std::string());
    row["title"] = a.value("title", std::string());
    row["severity"] = normalizeSeverity(a);

    double score = 0;
    if (numberOf(a, "baseScore", score))
        row["base_score"] = score;
    if (numberOf(a, "threatScore", score))
        row["threat_score"] = score;

    row["published_at"] = a.value("date", std::string());
    row["source_updated"] = a.value("updated", std::string());

    auto products = stringArray(a, "product");
    std::sort(products.begin(), products.end());
    products.erase(std::unique(products.begin(), products.end()), products.end());
    row["products"] = products;

    bool hasFix = false;
    for (const auto& f : stringArray(a, "fixed"))
        if (!f.empty() && f != "None")
            hasFix = true;
    row["has_fix"] = hasFix;

    row["record"] = a;

    json forHash = a;
    forHash.erase("date");
    forHash.erase("updated");
    row["content_sha"] = sha256Hex(forHash.dump());

    return row;
}

std::string nowIso()
{
    const auto now = std::chrono::system_clock::now();
    const auto t = std::chrono::system_clock::to_time_t(now);
    std::tm tm{};
    gmtime_r(&t, &tm);
    std::ostringstream out;
    out << std::put_time(&tm, "%Y-%m-%dT%H:%M:%SZ");
    return out.str();
}

}

struct AdvisoryRun
{
    CollectordServiceManager* sm{nullptr};
    boost::asio::steady_timer timer;

    std::string host{kDefaultHost};
    int pageSize{kDefaultPageSize};
    int maxPages{kDefaultMaxPages};
    std::chrono::seconds interval{kDefaultIntervalSec};
    bool enabled{true};

    bool running{false};
    int page{1};
    int listed{0};
    std::string startedAt;
    json batch = json::array();
    std::size_t batchBytes{0};

    explicit AdvisoryRun(boost::asio::io_context& ioc) : timer(ioc) {}
};

AdvisoryService::AdvisoryService(CollectordEventFactory* eventFactory) : m_eventFactory(eventFactory)
{
}

AdvisoryService::~AdvisoryService() = default;

std::unique_ptr<CollectordEvent> AdvisoryService::schedule(std::chrono::steady_clock::time_point now)
{
    (void)now;

    if (m_setupDone)
        return nullptr;

    m_setupDone = true;
    return m_eventFactory->create(CollectordEventDomain::Advisory,
                                  static_cast<std::uint32_t>(AdvisoryEventType::Setup));
}

void AdvisoryService::handleEvent(CollectordServiceManager& serviceManager, const AdvisoryEvent& event)
{
    switch (event.type())
    {
    case AdvisoryEventType::Setup:
        start(serviceManager);
        break;

    case AdvisoryEventType::RunRefresh:
        runNow();
        break;

    default:
        LOG_WARN("Advisory event dropped: unhandled type (type={})", static_cast<std::uint32_t>(event.type()));
        break;
    }
}

void AdvisoryService::start(CollectordServiceManager& sm)
{
    m_run = std::make_unique<AdvisoryRun>(sm.ioContext());
    m_run->sm = &sm;

    const auto& cfg = pz::config::Config::section(pz::config::scope::kPretzel, "advisory");
    m_run->enabled = cfg.value("enabled", true);
    m_run->host = cfg.value("host", std::string(kDefaultHost));
    m_run->pageSize = std::max(1, std::min(cfg.value("page_size", kDefaultPageSize), 300));
    m_run->maxPages = std::max(1, cfg.value("max_pages", kDefaultMaxPages));
    m_run->interval = std::chrono::seconds(std::max(300, cfg.value("poll_interval_sec", kDefaultIntervalSec)));

    if (!m_run->enabled)
    {
        LOG_INFO("Advisory collection disabled by config (advisory.enabled=false)");
        return;
    }

    LOG_INFO("Advisory collection scheduled (host={}, interval={}s, page_size={}, max_pages={})", m_run->host,
             m_run->interval.count(), m_run->pageSize, m_run->maxPages);
    armRun(std::chrono::duration_cast<std::chrono::milliseconds>(kInitialDelay));
}

void AdvisoryService::runNow()
{
    if (!m_run || !m_run->enabled)
    {
        LOG_DEBUG("Advisory refresh request ignored: collection is disabled");
        return;
    }
    if (m_run->running)
    {
        LOG_DEBUG("Advisory refresh request ignored: a collection is already running");
        return;
    }
    LOG_INFO("Advisory refresh requested by operator; collecting now");
    armRun(std::chrono::milliseconds(0));
}

void AdvisoryService::armRun(std::chrono::milliseconds delay)
{
    m_run->timer.expires_after(delay);
    m_run->timer.async_wait(
        [this](const boost::system::error_code& ec)
        {
            if (ec)
                return;

            if (m_run->running)
                return fetchPage();

            if (!m_run->enabled)
                return;

            m_run->running = true;
            m_run->page = 1;
            m_run->listed = 0;
            m_run->batch = json::array();
            m_run->batchBytes = 0;
            m_run->startedAt = nowIso();
            LOG_DEBUG("Advisory collection started (host={}, page_size={})", m_run->host, m_run->pageSize);
            fetchPage();
        });
}

void AdvisoryService::fetchPage()
{
    pz::http::ClientRequest req;
    req.host = m_run->host;
    req.port = 443;
    req.method = "GET";
    req.target = "/json?limit=" + std::to_string(m_run->pageSize) + "&page=" + std::to_string(m_run->page);
    req.headers.emplace_back("User-Agent", kUserAgent);
    req.headers.emplace_back("Accept", "application/json");
    req.verifyCa = true;
    req.timeout = std::chrono::seconds(20);

    pz::http::requestAsync(m_run->sm->ioContext(), std::move(req),
                           [this](pz::http::ClientResponse res) { onPage(res); });
}

void AdvisoryService::onPage(const pz::http::ClientResponse& res)
{
    if (!res.error.empty() || res.status != 200)
    {
        std::string why;
        if (!res.error.empty())
            why = res.error;
        else if (res.status >= 300 && res.status < 400)
            why = "feed redirected (HTTP " + std::to_string(res.status)
                  + "); the HTTP client does not follow redirects — check the feed path";
        else
            why = "HTTP " + std::to_string(res.status);
        return finishRun("failed", why);
    }

    json page;
    try
    {
        page = json::parse(res.body);
    }
    catch (const std::exception& e)
    {
        return finishRun("failed", std::string("unparseable feed page: ") + e.what());
    }

    if (!page.is_array())
        return finishRun("failed", "feed page is not an array");

    const int received = static_cast<int>(page.size());
    for (const auto& a : page)
    {
        if (!a.is_object() || !a.contains("ID"))
            continue;
        json row = toRow(a);
        m_run->batchBytes += row.dump().size();
        m_run->batch.push_back(std::move(row));
        ++m_run->listed;

        if (m_run->batchBytes >= kBatchFlushBytes)
            sendBatch(false, {}, {});
    }

    if (received < m_run->pageSize || m_run->page >= m_run->maxPages)
        return finishRun("ok", {});

    ++m_run->page;
    armRun(kPageThrottle);
}

void AdvisoryService::finishRun(const std::string& status, const std::string& error)
{
    sendBatch(true, status, error);
    m_run->running = false;

    if (status == "ok")
        LOG_INFO("Advisory collection completed (advisories={}, pages={}, next_in={}s)", m_run->listed, m_run->page - 1,
                 m_run->interval.count());
    else
        LOG_WARN("Advisory collection failed; existing advisories kept, next attempt in {}s (host={}, "
                 "listed_before_failure={}, error={})",
                 m_run->interval.count(), m_run->host, m_run->listed, error);

    armRun(std::chrono::duration_cast<std::chrono::milliseconds>(m_run->interval));
}

void AdvisoryService::sendBatch(bool final, const std::string& status, const std::string& error)
{
    json payload;
    payload["advisories"] = m_run->batch;
    if (final)
    {
        json meta;
        meta["final"] = true;
        meta["status"] = status;
        meta["listed"] = m_run->listed;
        meta["started_at"] = m_run->startedAt;
        meta["error"] = error;
        payload["run"] = std::move(meta);
    }

    const std::string body = payload.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Collectord);
    msg->setDst(pz::ipc::IpcDaemon::Engined);
    msg->setCmd(pz::ipc::IpcCmd::AdvisoryUpdate);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(body.begin(), body.end()));

    m_run->sm->txRouter().handleIpcMessage(std::move(msg));
    m_run->batch = json::array();
    m_run->batchBytes = 0;
}

}
