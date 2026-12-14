#include "service/probe/ProbeService.h"

#include "event/EnginedEventFactory.h"

#include "service/probe/InventoryProjection.h"

#include "router/EnginedTxRouter.h"
#include "service/EnginedServiceManager.h"

#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"

#include "config/Config.h"
#include "db/Database.h"
#include "util/Logger.h"

#include <nlohmann/json.hpp>

#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace pz::engined
{

namespace
{
std::unordered_map<std::string, std::pair<std::string, std::string>> readDeviceStatus(const std::string& table)
{
    std::unordered_map<std::string, std::pair<std::string, std::string>> out;
    for (const auto& r : pz::db::Database::instance().queryRows("SELECT target, COALESCE(name, ''), "
                                                                "COALESCE(status, '') FROM " +
                                                                table + " WHERE target IS NOT NULL"))
    {
        if (r.size() >= 3)
            out[r[0]] = {r[1], r[2]};
    }
    return out;
}

void logStatusChange(const char* kind, const std::string& target, const std::string& name, const std::string& before,
                     const std::string& after, const char* downCause)
{
    if (before == after)
        return;
    const std::string previous = before.empty() ? "unknown" : before;
    if (after == "down")
        LOG_WARN("{} device down: {} (device={}, target={}, previous={})", kind, downCause, name, target, previous);
    else
        LOG_INFO("{} device up (device={}, target={}, previous={})", kind, name, target, previous);
}

std::chrono::milliseconds pollInterval()
{
    const auto& p = pz::config::Config::section(pz::config::scope::kPretzel, "probe");
    return std::chrono::seconds(p.value("poll_interval_sec", 30));
}

std::chrono::milliseconds responseTimeout()
{
    const auto& p = pz::config::Config::section(pz::config::scope::kPretzel, "probe");
    return std::chrono::seconds(p.value("response_timeout_sec", 20));
}

}

ProbeService::ProbeService(EnginedEventFactory* eventFactory) : m_eventFactory(eventFactory)
{
}

void ProbeService::start()
{
    m_pending = false;
    m_lastPollAt = {};
    LOG_DEBUG("Probe service started (poll_interval={}s)",
              std::chrono::duration_cast<std::chrono::seconds>(pollInterval()).count());
}

std::unique_ptr<EnginedEvent> ProbeService::schedule(std::chrono::steady_clock::time_point now)
{
    if (m_pending)
    {
        if (now - m_requestedAt >= responseTimeout())
        {
            if (m_timeoutLatch.fail())
                LOG_WARN("ICMP probe result not received from probed within {}s; device status left unchanged, "
                         "retrying every {}s — is probed running?",
                         std::chrono::duration_cast<std::chrono::seconds>(responseTimeout()).count(),
                         std::chrono::duration_cast<std::chrono::seconds>(pollInterval()).count());
            else
                LOG_DEBUG("ICMP probe result still not received (missed={})", m_timeoutLatch.failures());
            m_pending = false;
        }
        return nullptr;
    }

    if (m_lastPollAt.time_since_epoch().count() == 0 || now - m_lastPollAt >= pollInterval())
    {
        m_lastPollAt = now;
        return m_eventFactory->create(EnginedEventDomain::Probe,
                                  static_cast<std::uint32_t>(ProbeEventType::TriggerProbe));
    }

    return nullptr;
}

void ProbeService::handleEvent(EnginedServiceManager& serviceManager, const ProbeEvent& event)
{
    switch (event.type())
    {
    case ProbeEventType::TriggerProbe:
        sendProbeRequest(serviceManager);
        break;

    case ProbeEventType::ReceiveProbeResult:
        onProbeResult(serviceManager, event);
        break;

    case ProbeEventType::ReceiveSaseHealthResult:
        onSaseHealthResult(serviceManager, event);
        break;

    default:
        LOG_WARN("Probe event dropped: unhandled type (type={})", static_cast<std::uint32_t>(event.type()));
        break;
    }
}

void ProbeService::sendProbeRequest(EnginedServiceManager& serviceManager)
{
    const auto flag = pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request);

    pz::ipc::IpcHeader header = pz::ipc::IpcHeader::build(pz::ipc::IpcDaemon::Engined, pz::ipc::IpcDaemon::Probed,
                                                          pz::ipc::IpcCmd::ProbeRequest, 0, flag);

    auto msg = std::make_unique<pz::ipc::IpcMessage>(std::move(header));

    m_pending = true;
    m_requestedAt = std::chrono::steady_clock::now();

    LOG_TRACE("ICMP probe request sent to probed");

    serviceManager.txRouter().handleIpcMessage(std::move(msg));
}

void ProbeService::onProbeResult(EnginedServiceManager& serviceManager, const ProbeEvent& event)
{
    m_pending = false;
    if (m_timeoutLatch.ok())
    {
        LOG_INFO("ICMP probe results from probed resumed (missed={})", m_timeoutLatch.failures());
        m_timeoutLatch.reset();
    }

    const pz::ipc::IpcMessage* msg = event.message();
    if (!msg || msg->getPayload().empty())
    {
        LOG_WARN("ICMP probe result dropped: payload is empty; device status left unchanged");
        return;
    }

    const auto& pl = msg->getPayload();
    std::vector<std::string> ips;
    std::uint32_t aliveCount = 0;

    try
    {
        const std::string json(reinterpret_cast<const char*>(pl.data()), pl.size());
        const auto root = nlohmann::json::parse(json);
        aliveCount = root.value("alive", 0u);
        for (const auto& ip : root.value("ips", nlohmann::json::array()))
            ips.push_back(ip.get<std::string>());
    }
    catch (const std::exception& e)
    {
        LOG_WARN("ICMP probe result dropped: payload is not valid JSON; device status left unchanged (error={})",
                 e.what());
        return;
    }

    LOG_DEBUG("ICMP probe result received (reachable={}, ips={})", aliveCount, ips.size());

    projectInventory();

    auto& db = pz::db::Database::instance();
    const std::string alive = nlohmann::json(ips).dump();

    {
        const std::unordered_set<std::string> aliveSet(ips.begin(), ips.end());
        for (const auto& [target, row] : readDeviceStatus("ngfw_device"))
            logStatusChange("NGFW", target, row.first, row.second, aliveSet.count(target) ? "active" : "down",
                            "no ICMP echo reply");
    }

    db.exec("UPDATE ngfw_device SET status='down' "
            "WHERE target <> ALL(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))",
            {alive});
    db.exec("UPDATE ngfw_device SET status='active', last_seen=now() "
            "WHERE target = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))",
            {alive});

    serviceManager.setAliveIps(std::move(ips));
}

void ProbeService::onSaseHealthResult(EnginedServiceManager& serviceManager, const ProbeEvent& event)
{
    (void)serviceManager;

    const pz::ipc::IpcMessage* msg = event.message();
    if (!msg || msg->getPayload().empty())
    {
        LOG_WARN("SASE health result dropped: payload is empty; SASE status left unchanged");
        return;
    }

    std::vector<std::string> saseAlive;
    std::vector<std::string> saseDown;
    nlohmann::json saseEgress = nlohmann::json::object();

    try
    {
        const auto& pl = msg->getPayload();
        const auto root = nlohmann::json::parse(std::string(reinterpret_cast<const char*>(pl.data()), pl.size()));
        for (const auto& t : root.value("sase_alive", nlohmann::json::array()))
            saseAlive.push_back(t.get<std::string>());
        for (const auto& t : root.value("sase_down", nlohmann::json::array()))
            saseDown.push_back(t.get<std::string>());
        if (root.contains("sase_egress") && root["sase_egress"].is_object())
            saseEgress = root["sase_egress"];
    }
    catch (const std::exception& e)
    {
        LOG_WARN("SASE health result dropped: payload is not valid JSON; SASE status left unchanged (error={})",
                 e.what());
        return;
    }

    {
        const auto current = readDeviceStatus("sase_device");
        for (const auto& t : saseAlive)
            if (auto it = current.find(t); it != current.end())
                logStatusChange("SASE", t, it->second.first, it->second.second, "active", "");
        for (const auto& t : saseDown)
            if (auto it = current.find(t); it != current.end())
                logStatusChange("SASE", t, it->second.first, it->second.second, "down",
                                "getPrismaAccessIP health call failed");
    }

    auto& db = pz::db::Database::instance();
    if (!saseAlive.empty())
        db.exec("UPDATE sase_device SET status='active', last_seen=now() "
                "WHERE target = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))",
                {nlohmann::json(saseAlive).dump()});
    if (!saseDown.empty())
        db.exec("UPDATE sase_device SET status='down' "
                "WHERE target = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))",
                {nlohmann::json(saseDown).dump()});

    for (const auto& [target, result] : saseEgress.items())
        db.exec("UPDATE sase_device SET egress_result = $2::jsonb WHERE target = $1",
                {target, result.dump()});
}

void ProbeService::projectInventory()
{
    const auto& site = pz::config::Config::section(pz::config::scope::kPretzel, "site");
    const auto projection = inventory::projectSite(site);
    auto& db = pz::db::Database::instance();

    for (const auto& r : projection.ngfw)
    {
        db.exec("INSERT INTO ngfw_device (oid, site, target, name, description, fingerprint) "
                "VALUES ($1,$2,$3,$4,$5,$6) "
                "ON CONFLICT (oid) DO UPDATE SET site=EXCLUDED.site, target=EXCLUDED.target, "
                "name=EXCLUDED.name, description=EXCLUDED.description, fingerprint=EXCLUDED.fingerprint, "
                "updated_at=now()",
                {r.oid, r.site, r.target, r.name, r.description, r.fingerprint});
    }
    db.exec("DELETE FROM ngfw_device WHERE oid <> ALL(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))",
            {inventory::oidsOf(projection.ngfw).dump()});

    for (const auto& r : projection.sase)
    {
        db.exec("INSERT INTO sase_device (oid, site, target, name, description, health_url, health_body) "
                "VALUES ($1,$2,$3,$4,$5,$6,$7) "
                "ON CONFLICT (oid) DO UPDATE SET site=EXCLUDED.site, target=EXCLUDED.target, "
                "name=EXCLUDED.name, description=EXCLUDED.description, health_url=EXCLUDED.health_url, "
                "health_body=EXCLUDED.health_body, updated_at=now()",
                {r.oid, r.site, r.target, r.name, r.description, r.healthUrl, r.healthBody});
    }
    db.exec("DELETE FROM sase_device WHERE api_key_enc IS NULL "
            "AND oid <> ALL(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))",
            {inventory::oidsOf(projection.sase).dump()});
}

}
