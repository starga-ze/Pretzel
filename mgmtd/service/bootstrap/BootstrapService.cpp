#include "service/bootstrap/BootstrapService.h"

#include "action/MgmtdActionFactory.h"
#include "event/MgmtdEventFactory.h"
#include "router/MgmtdTxRouter.h"
#include "service/MgmtdServiceManager.h"
#include "service/ai/AiConfig.h"

#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"

#include "config/Config.h"

#include "util/Logger.h"

#include <nlohmann/json.hpp>

namespace pz::mgmtd
{

namespace
{

const nlohmann::json& bootstrapConfig()
{
    return pz::config::Config::section(pz::config::scope::kPretzel, "bootstrap");
}

std::chrono::milliseconds clientHelloInterval()
{
    return std::chrono::seconds(bootstrapConfig().value("client_hello_interval_sec", 1));
}

std::chrono::milliseconds bootstrapTimeout()
{
    return std::chrono::seconds(bootstrapConfig().value("bootstrap_timeout_sec", 10));
}

}

BootstrapService::BootstrapService(MgmtdEventFactory* eventFactory, MgmtdActionFactory* actionFactory)
    : m_eventFactory(eventFactory), m_actionFactory(actionFactory)
{
}

void BootstrapService::start()
{
    m_state = State::Init;
    m_startedAt = std::chrono::steady_clock::now();
    m_lastClientHelloSentAt = {};

    LOG_DEBUG("Bootstrap started: sending ClientHello to ipcd");
}

std::unique_ptr<MgmtdEvent> BootstrapService::schedule(std::chrono::steady_clock::time_point now)
{
    if (!m_eventFactory)
    {
        LOG_ERROR("Bootstrap stalled: event factory is not wired");
        return nullptr;
    }

    switch (m_state)
    {
    case State::Init:
    {
        if (checkTimeout(now, "Init"))
        {
            return nullptr;
        }

        m_state = State::WaitServerHello;
        m_lastClientHelloSentAt = now;

        LOG_DEBUG("Bootstrap ClientHello scheduled");

        return m_eventFactory->create(MgmtdEventDomain::Bootstrap,
                                      static_cast<std::uint32_t>(BootstrapEventType::SendClientHello));
    }

    case State::WaitServerHello:
    {
        if (checkTimeout(now, "WaitServerHello"))
        {
            return nullptr;
        }

        if (now - m_lastClientHelloSentAt >= clientHelloInterval())
        {
            m_lastClientHelloSentAt = now;

            LOG_DEBUG("Bootstrap ClientHello re-sent: no ServerHello yet");

            return m_eventFactory->create(MgmtdEventDomain::Bootstrap,
                                          static_cast<std::uint32_t>(BootstrapEventType::SendClientHello));
        }

        return nullptr;
    }

    case State::Ready:
    {
        m_state = State::Running;
        LOG_DEBUG("Bootstrap state Ready -> Running");
        return m_eventFactory->create(MgmtdEventDomain::Bootstrap,
                                      static_cast<std::uint32_t>(BootstrapEventType::Ready));
    }

    case State::Running:
    case State::Failed:
        return nullptr;
    }

    return nullptr;
}

bool BootstrapService::isReady() const
{
    return m_state == State::Running;
}

void BootstrapService::handleEvent(MgmtdServiceManager& serviceManager, const BootstrapEvent& event)
{
    if (!m_actionFactory)
    {
        LOG_ERROR("Bootstrap event dropped: action factory is not wired");
        return;
    }

    switch (event.type())
    {
    case BootstrapEventType::SendClientHello:
    {
        auto action = m_actionFactory->create(MgmtdActionDomain::Bootstrap,
                                              static_cast<std::uint32_t>(BootstrapActionType::SendClientHello));

        serviceManager.postAction(std::move(action));
        break;
    }

    case BootstrapEventType::ReceiveServerHello:
    {
        const auto* msg = event.message();
        if (!msg)
        {
            LOG_WARN("Bootstrap ServerHello dropped: event carries no message");
            return;
        }

        onServerHello(serviceManager, *msg);
        break;
    }

    case BootstrapEventType::ReceiveRuntimeStart:
    {
        const auto* msg = event.message();
        if (!msg)
        {
            LOG_WARN("Bootstrap RuntimeStart dropped: event carries no message");
            return;
        }

        onRuntimeStart(serviceManager, *msg);
        break;
    }

    case BootstrapEventType::Ready:
    {
        pushAiConfig(serviceManager, "mgmtd ready");
        break;
    }

    case BootstrapEventType::ReceiveSettingsCommitResponse:
    {
        const auto* msg = event.message();
        if (!msg)
        {
            LOG_WARN("Commit result dropped: event carries no message");
            return;
        }

        onSettingsCommitResponse(serviceManager, *msg);
        break;
    }

    default:
        LOG_WARN("Bootstrap event dropped: unhandled type (type={})", static_cast<std::uint32_t>(event.type()));
        break;
    }
}

void BootstrapService::onSettingsCommitResponse(MgmtdServiceManager& serviceManager,
                                                const pz::ipc::IpcMessage& msg)
{
    bool ok = !pz::ipc::IpcProtocol::hasFlag(msg.getFlags(), pz::ipc::IpcFlag::Error);

    const auto& pl = msg.getPayload();
    if (!pl.empty())
    {
        try
        {
            const auto body = nlohmann::json::parse(std::string(pl.begin(), pl.end()));
            if (body.contains("ok") && body["ok"].is_boolean())
                ok = body["ok"].get<bool>();
        }
        catch (const std::exception& e)
        {
            LOG_DEBUG("Commit result payload is not JSON; using the header flag (error={})", e.what());
        }
    }

    if (ok)
    {
        LOG_DEBUG("Commit result from engined: applied");
        serviceManager.completeReload();
        pushAiConfig(serviceManager, "settings commit");
        return;
    }

    LOG_DEBUG("Commit result from engined: failed (engined logs the cause)");
    serviceManager.failReload();
    pushAiConfig(serviceManager, "settings commit (fleet did not converge)");
}

void BootstrapService::handleAction(MgmtdServiceManager& serviceManager, const BootstrapAction& action)
{
    std::unique_ptr<pz::ipc::IpcMessage> msg = nullptr;

    switch (action.type())
    {
    case BootstrapActionType::SendClientHello:
    {
        if (m_state != State::WaitServerHello)
        {
            LOG_DEBUG("Bootstrap ClientHello skipped: not waiting for ServerHello (state={})",
                      static_cast<int>(m_state));
            return;
        }

        LOG_DEBUG("Bootstrap ClientHello sent; awaiting ServerHello");
        msg = buildClientHelloMessage();
        break;
    }

    default:
        LOG_WARN("Bootstrap action dropped: unhandled type (type={})", static_cast<std::uint32_t>(action.type()));
        return;
    }

    serviceManager.txRouter().handleIpcMessage(std::move(msg));
}

void BootstrapService::onServerHello(MgmtdServiceManager& serviceManager, const pz::ipc::IpcMessage& msg)
{
    (void)msg;

    if (m_state != State::WaitServerHello)
    {
        LOG_DEBUG("Bootstrap ServerHello ignored: handshake already past that step (state={})",
                  static_cast<int>(m_state));
        return;
    }

    serviceManager.txRouter().handleIpcMessage(buildRuntimeReadyMessage());

    m_state = State::Ready;

    LOG_INFO("Bootstrap complete: registered with ipcd and reported RuntimeReady");
}

void BootstrapService::onRuntimeStart(MgmtdServiceManager& serviceManager, const pz::ipc::IpcMessage& msg)
{
    (void)msg;

    LOG_TRACE("Bootstrap RuntimeStart received: not gated on it, used only to time the assistant config push");
    pushAiConfig(serviceManager, "fleet runtime start");
}

bool BootstrapService::checkTimeout(std::chrono::steady_clock::time_point now, const char* stateName)
{
    if (m_state == State::Failed)
    {
        return true;
    }

    if (now - m_startedAt < bootstrapTimeout())
    {
        return false;
    }

    LOG_ERROR(
        "Bootstrap timed out; mgmtd stays up but IPC-backed features may not work — check ipcd/engined (state={})",
        stateName);

    m_state = State::Failed;
    return true;
}

std::unique_ptr<pz::ipc::IpcMessage> BootstrapService::buildClientHelloMessage() const
{
    const std::string name = pz::ipc::IpcProtocol::daemonToStr(pz::ipc::IpcDaemon::Mgmtd);

    const auto flag = pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request);

    pz::ipc::IpcHeader header = pz::ipc::IpcHeader::build(pz::ipc::IpcDaemon::Mgmtd, pz::ipc::IpcDaemon::Ipcd,
                                                          pz::ipc::IpcCmd::ClientHello, 0, flag);

    auto msg = std::make_unique<pz::ipc::IpcMessage>(std::move(header));
    msg->setPayload(reinterpret_cast<const std::uint8_t*>(name.data()), name.size());

    return msg;
}

std::unique_ptr<pz::ipc::IpcMessage> BootstrapService::buildRuntimeReadyMessage() const
{
    const std::string name = pz::ipc::IpcProtocol::daemonToStr(pz::ipc::IpcDaemon::Mgmtd);

    const auto flag = pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request);

    pz::ipc::IpcHeader header = pz::ipc::IpcHeader::build(pz::ipc::IpcDaemon::Mgmtd, pz::ipc::IpcDaemon::Ipcd,
                                                          pz::ipc::IpcCmd::RuntimeReady, 0, flag);

    auto msg = std::make_unique<pz::ipc::IpcMessage>(std::move(header));
    msg->setPayload(reinterpret_cast<const std::uint8_t*>(name.data()), name.size());

    return msg;
}

}
