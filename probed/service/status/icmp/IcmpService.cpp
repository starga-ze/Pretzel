#include "service/status/icmp/IcmpService.h"

#include "action/ProbedActionFactory.h"
#include "config/Config.h"
#include "event/ProbedEventFactory.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "router/ProbedTxRouter.h"
#include "service/ProbedServiceManager.h"
#include "util/Logger.h"
#include <nlohmann/json.hpp>

#include <arpa/inet.h>
#include <unistd.h>

#include <algorithm>
#include <sstream>
#include <stdexcept>
#include <unordered_map>
#include <utility>

namespace pz::probed
{

namespace
{

const nlohmann::json& probeConfig()
{
    return pz::config::Config::section(pz::config::scope::kPretzel, "probe");
}

std::size_t probeBatchSize()
{
    return probeConfig().value("batch_size", 32);
}

std::chrono::milliseconds probeBatchInterval()
{
    return std::chrono::milliseconds(probeConfig().value("batch_interval_ms", 20));
}

std::chrono::milliseconds replyIdleTimeout()
{
    return std::chrono::seconds(probeConfig().value("reply_idle_timeout_sec", 5));
}

std::chrono::milliseconds replyMaxWaitTimeout()
{
    return std::chrono::seconds(probeConfig().value("reply_max_wait_timeout_sec", 15));
}

std::vector<std::string> probeExcludedIps()
{
    const std::string raw = probeConfig().value("excluded_ips", std::string(""));
    std::vector<std::string> result;
    std::stringstream ss(raw);
    std::string token;
    while (std::getline(ss, token, ','))
    {
        const auto b = token.find_first_not_of(" \t");
        const auto e = token.find_last_not_of(" \t");
        if (b != std::string::npos)
            result.push_back(token.substr(b, e - b + 1));
    }
    return result;
}

std::string pingAddress(const std::string& target)
{
    const auto colon = target.find(':');
    if (colon == std::string::npos || colon != target.rfind(':'))
        return target;
    return target.substr(0, colon);
}

std::vector<std::string> probeExplicitTargets()
{
    std::vector<std::string> result;
    const auto& cfg = pz::config::Config::section(pz::config::scope::kPretzel, "site");
    for (const auto& t : cfg.value("ngfw_devices", nlohmann::json::array()))
    {
        if (!t.is_object())
            continue;
        const std::string target = t.value("target", std::string());
        if (!target.empty())
            result.push_back(target);
    }
    return result;
}

}

IcmpService::IcmpService(ProbedEventFactory* eventFactory, ProbedActionFactory* actionFactory)
    : m_eventFactory(eventFactory), m_actionFactory(actionFactory)
{
}

void IcmpService::start()
{
    m_state = State::Idle;

    m_localIps.clear();
    for (const auto& ip : probeExcludedIps())
        m_localIps.insert(ip);

    LOG_DEBUG("ICMP probe service started (excluded_local_ips={})", m_localIps.size());
}

std::unique_ptr<ProbedEvent> IcmpService::schedule(std::chrono::steady_clock::time_point now)
{
    if (!m_eventFactory)
    {
        LOG_ERROR("ICMP probe scheduling stalled: event factory is not wired");
        return nullptr;
    }

    switch (m_state)
    {
    case State::Init:
    case State::Idle:
        return nullptr;

    case State::Sending:
    {
        if (!allProbeSent() && now - m_lastBatchSentAt >= probeBatchInterval())
        {
            return m_eventFactory->create(ProbedEventDomain::Icmp,
                                          static_cast<std::uint32_t>(IcmpEventType::SendProbeBatch));
        }

        if (allProbeSent())
        {
            m_waitingStartedAt = now;
            m_lastReplyAt = now;
            m_state = State::WaitingReplies;

            LOG_TRACE("ICMP sweep: all echoes sent, waiting for replies (idle_timeout_ms={}, max_timeout_ms={})",
                      std::chrono::duration_cast<std::chrono::milliseconds>(replyIdleTimeout()).count(),
                      std::chrono::duration_cast<std::chrono::milliseconds>(replyMaxWaitTimeout()).count());
        }

        return nullptr;
    }

    case State::WaitingReplies:
    {
        if (replyWaitExpired(now))
        {
            return m_eventFactory->create(ProbedEventDomain::Icmp,
                                          static_cast<std::uint32_t>(IcmpEventType::ProbeCompleted));
        }

        return nullptr;
    }
    }

    return nullptr;
}

void IcmpService::handleEvent(ProbedServiceManager& serviceManager, const IcmpEvent& event)
{
    if (!m_actionFactory)
    {
        LOG_ERROR("ICMP probe event dropped: action factory is not wired");
        return;
    }

    switch (event.type())
    {
    case IcmpEventType::StartProbe:
    {
        auto action =
            m_actionFactory->create(ProbedActionDomain::Icmp, static_cast<std::uint32_t>(IcmpActionType::StartProbe));

        serviceManager.postAction(std::move(action));
        break;
    }

    case IcmpEventType::SendProbeBatch:
    {
        auto action = m_actionFactory->create(ProbedActionDomain::Icmp,
                                              static_cast<std::uint32_t>(IcmpActionType::SendProbeBatch));

        serviceManager.postAction(std::move(action));
        break;
    }

    case IcmpEventType::EchoReply:
    {
        onEchoReply(event);
        break;
    }

    case IcmpEventType::ProbeCompleted:
    {
        completeProbeSession();

        auto action = m_actionFactory->create(ProbedActionDomain::Icmp,
                                              static_cast<std::uint32_t>(IcmpActionType::SendProbeResult));

        serviceManager.postAction(std::move(action));
        break;
    }

    default:
    {
        LOG_DEBUG("ICMP probe event ignored: unhandled type (type={})", static_cast<std::uint32_t>(event.type()));
        break;
    }
    }
}

void IcmpService::handleAction(ProbedServiceManager& serviceManager, const IcmpAction& action)
{
    switch (action.type())
    {
    case IcmpActionType::StartProbe:
    {
        if (m_state == State::Sending || m_state == State::WaitingReplies)
        {
            LOG_DEBUG("ICMP sweep request ignored: a sweep is already running (state={})", static_cast<int>(m_state));
            return;
        }

        beginProbeSession();

        if (m_targets.empty())
        {
            auto result = m_actionFactory->create(ProbedActionDomain::Icmp,
                                                  static_cast<std::uint32_t>(IcmpActionType::SendProbeResult));
            serviceManager.postAction(std::move(result));
        }
        break;
    }

    case IcmpActionType::SendProbeBatch:
    {
        if (m_state != State::Sending)
        {
            LOG_DEBUG("ICMP batch skipped: not in sending state (state={})", static_cast<int>(m_state));
            return;
        }

        sendProbeBatch(serviceManager);
        break;
    }

    case IcmpActionType::SendProbeResult:
    {
        sendProbeResult(serviceManager);
        break;
    }

    default:
    {
        LOG_DEBUG("ICMP probe action ignored: unhandled type (type={})", static_cast<std::uint32_t>(action.type()));
        break;
    }
    }
}

void IcmpService::beginProbeSession()
{
    m_identifier = static_cast<std::uint16_t>(::getpid() & 0xffff);

    const auto explicitTargets = probeExplicitTargets();

    m_targets.clear();
    m_targetIndexByIp.clear();
    m_nextSendIndex = 0;

    if (explicitTargets.empty())
    {
        m_lastAliveCount = 0;
        m_state = State::Idle;
        if (!m_noTargetsReported)
            LOG_INFO("ICMP sweep skipped: no devices with a management IP are configured; reporting 0 reachable");
        m_noTargetsReported = true;
        m_reportedAliveCount.reset();
        return;
    }

    for (const auto& configured : explicitTargets)
    {
        const std::string ip = pingAddress(configured);
        if (m_localIps.find(ip) != m_localIps.end())
            continue;

        const auto [it, isNew] = m_targetIndexByIp.emplace(ip, m_targets.size());
        if (isNew)
        {
            ProbeTarget t;
            t.ip = ip;
            m_targets.push_back(std::move(t));
        }
        m_targets[it->second].configured.push_back(configured);
    }

    for (std::size_t i = 0; i < m_targets.size(); ++i)
    {
        m_targets[i].sequence = static_cast<std::uint16_t>(i + 1);
        m_targets[i].alive = false;
    }

    m_nextSendIndex = 0;

    const auto now = std::chrono::steady_clock::now();
    m_probeStartedAt = now;
    m_lastBatchSentAt = now - probeBatchInterval();
    m_waitingStartedAt = {};
    m_lastReplyAt = {};
    m_state = State::Sending;

    LOG_DEBUG("ICMP sweep started (targets={})", m_targets.size());
}

void IcmpService::sendProbeBatch(ProbedServiceManager& serviceManager)
{
    const auto now = std::chrono::steady_clock::now();

    std::size_t sentCount = 0;

    while (m_nextSendIndex < m_targets.size() && sentCount < probeBatchSize())
    {
        auto& target = m_targets[m_nextSendIndex];

        LOG_TRACE("ICMP echo request queued (dst={}, seq={})", target.ip, target.sequence);

        auto packet = buildEchoRequestPacket(target.sequence);
        serviceManager.txRouter().handleIcmpPacket(std::move(packet), target.ip);

        ++m_nextSendIndex;
        ++sentCount;
    }

    m_lastBatchSentAt = now;

    LOG_TRACE("ICMP batch sent (count={}, progress={}/{})", sentCount, m_nextSendIndex, m_targets.size());
}

void IcmpService::onEchoReply(const IcmpEvent& event)
{
    const auto& srcIp = event.srcIp();

    auto it = m_targetIndexByIp.find(srcIp);
    if (it == m_targetIndexByIp.end())
    {
        LOG_TRACE("ICMP echo reply ignored: source is not a probe target (src={})", srcIp);
        return;
    }

    if (!canAcceptReply())
    {
        LOG_DEBUG("ICMP echo reply ignored: arrived after the sweep closed (src={}, state={})", srcIp,
                  static_cast<int>(m_state));
        return;
    }

    const auto* packet = event.packet();
    if (!packet)
    {
        LOG_DEBUG("ICMP echo reply ignored: null packet (src={})", srcIp);
        return;
    }

    auto& target = m_targets[it->second];

    if (packet->identifier() != m_identifier)
    {
        LOG_TRACE("ICMP echo reply ignored: identifier mismatch (src={}, recv={}, expected={})", srcIp,
                  packet->identifier(), m_identifier);
        return;
    }

    if (packet->sequence() != target.sequence)
    {
        LOG_TRACE("ICMP echo reply ignored: sequence mismatch (src={}, recv={}, expected={})", srcIp,
                  packet->sequence(), target.sequence);
        return;
    }

    m_lastReplyAt = std::chrono::steady_clock::now();

    if (target.alive)
        return;

    target.alive = true;

    LOG_TRACE("ICMP echo reply matched; target reachable (ip={})", srcIp);
}

void IcmpService::completeProbeSession()
{
    if (m_state != State::WaitingReplies)
    {
        LOG_DEBUG("ICMP sweep completion skipped: not waiting for replies (state={})", static_cast<int>(m_state));
        return;
    }

    std::vector<std::string> aliveIps;

    for (const auto& target : m_targets)
    {
        if (target.alive)
            aliveIps.push_back(target.ip);
    }

    std::sort(aliveIps.begin(), aliveIps.end(), IcmpService::byNumericAddress);

    const auto now = std::chrono::steady_clock::now();

    m_lastAliveCount = static_cast<std::uint32_t>(aliveIps.size());

    LOG_DEBUG("ICMP sweep complete (targets={}, reachable={}, unreachable={}, elapsed_ms={})", m_targets.size(),
              aliveIps.size(), m_targets.size() - aliveIps.size(),
              std::chrono::duration_cast<std::chrono::milliseconds>(now - m_probeStartedAt).count());

    m_noTargetsReported = false;
    if (!m_reportedAliveCount || *m_reportedAliveCount != m_lastAliveCount ||
        m_reportedTargetCount != m_targets.size())
    {
        LOG_INFO("ICMP reachability changed (reachable={}/{}, previous={})", m_lastAliveCount, m_targets.size(),
                 m_reportedAliveCount ? std::to_string(*m_reportedAliveCount) : std::string("none"));
        m_reportedAliveCount = m_lastAliveCount;
        m_reportedTargetCount = m_targets.size();
    }

    for (const auto& ip : aliveIps)
        LOG_TRACE("ICMP sweep: reachable (ip={})", ip);

    m_lastProbeCompletedAt = now;
    m_state = State::Idle;
}

bool IcmpService::allProbeSent() const
{
    return m_nextSendIndex >= m_targets.size();
}

bool IcmpService::replyWaitExpired(std::chrono::steady_clock::time_point now) const
{
    using namespace std::chrono;

    const auto idleElapsed = duration_cast<milliseconds>(now - m_lastReplyAt);
    const auto maxElapsed = duration_cast<milliseconds>(now - m_waitingStartedAt);

    const bool idleExpired = idleElapsed >= replyIdleTimeout();
    const bool maxExpired = maxElapsed >= replyMaxWaitTimeout();

    if (idleExpired || maxExpired)
    {
        std::string reason = idleExpired ? "ReplyIdleTimeout" : "ReplyMaxWaitTimeout";

        if (idleExpired && maxExpired)
        {
            reason = "ReplyIdleTimeout|ReplyMaxWaitTimeout";
        }

        LOG_DEBUG("ICMP reply wait ended (reason={}, idle_elapsed_ms={}/{}, max_elapsed_ms={}/{})", reason,
                  idleElapsed.count(), duration_cast<milliseconds>(replyIdleTimeout()).count(), maxElapsed.count(),
                  duration_cast<milliseconds>(replyMaxWaitTimeout()).count());
    }

    return idleExpired || maxExpired;
}

bool IcmpService::canAcceptReply() const
{
    return m_state == State::Sending || m_state == State::WaitingReplies;
}

std::unique_ptr<IcmpPacket> IcmpService::buildEchoRequestPacket(std::uint16_t sequence) const
{
    const std::string payload = "pz-probed-probe";

    IcmpHeader header = IcmpHeader::buildEchoRequest(m_identifier, sequence);

    auto packet = std::make_unique<IcmpPacket>(std::move(header));
    packet->setPayload(payload.data(), payload.size());

    return packet;
}

void IcmpService::sendProbeResult(ProbedServiceManager& serviceManager)
{
    nlohmann::json payload;
    payload["alive"] = m_lastAliveCount;
    nlohmann::json ips = nlohmann::json::array();
    for (const auto& t : m_targets)
    {
        if (!t.alive)
            continue;
        for (const auto& configured : t.configured)
            ips.push_back(configured);
    }
    payload["ips"] = std::move(ips);

    const std::string payloadStr = payload.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Probed);
    msg->setDst(pz::ipc::IpcDaemon::Engined);
    msg->setCmd(pz::ipc::IpcCmd::ProbeResult);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Response));
    msg->setPayload(reinterpret_cast<const std::uint8_t*>(payloadStr.data()), payloadStr.size());

    LOG_DEBUG("ICMP probe result sent to engined (reachable={})", m_lastAliveCount);

    serviceManager.txRouter().handleIpcMessage(std::move(msg));
}

std::uint32_t IcmpService::ipv4ToHostU32(const std::string& ip)
{
    in_addr addr{};
    if (::inet_pton(AF_INET, ip.c_str(), &addr) != 1)
        throw std::invalid_argument("invalid ipv4: " + ip);

    return ntohl(addr.s_addr);
}

bool IcmpService::byNumericAddress(const std::string& lhs, const std::string& rhs)
{
    return ipv4ToHostU32(lhs) < ipv4ToHostU32(rhs);
}

}
