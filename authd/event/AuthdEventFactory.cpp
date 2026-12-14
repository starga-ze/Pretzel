#include "event/AuthdEventFactory.h"

#include "service/auth/AuthEvent.h"
#include "service/bootstrap/BootstrapEvent.h"
#include "service/heartbeat/HeartbeatEvent.h"
#include "service/reload/ReloadEvent.h"

#include "util/Logger.h"

namespace pz::authd
{

std::unique_ptr<AuthdEvent> AuthdEventFactory::create()
{
    return nullptr;
}

std::unique_ptr<AuthdEvent> AuthdEventFactory::create(AuthdEventDomain domain, std::uint32_t type)
{
    switch (domain)
    {
    case AuthdEventDomain::Bootstrap:
        return std::make_unique<BootstrapEvent>(static_cast<BootstrapEventType>(type));

    case AuthdEventDomain::Heartbeat:
        return std::make_unique<HeartbeatEvent>(static_cast<HeartbeatEventType>(type));

    case AuthdEventDomain::Reload:
        return std::make_unique<ReloadEvent>(static_cast<ReloadEventType>(type));

    default:
        LOG_WARN("Event dropped: no factory for domain (domain={})", static_cast<std::uint32_t>(domain));
        return nullptr;
    }
}

std::unique_ptr<AuthdEvent> AuthdEventFactory::create(std::unique_ptr<pz::ipc::IpcMessage> msg)
{
    if (!msg)
    {
        LOG_DEBUG("IPC message ignored: null message");
        return nullptr;
    }

    switch (msg->getCmd())
    {
    case pz::ipc::IpcCmd::ServerHello:
        return std::make_unique<BootstrapEvent>(BootstrapEventType::ReceiveServerHello, std::move(msg));

    case pz::ipc::IpcCmd::RuntimeStart:
        return std::make_unique<BootstrapEvent>(BootstrapEventType::ReceiveRuntimeStart, std::move(msg));

    case pz::ipc::IpcCmd::HeartbeatRequest:
        return std::make_unique<HeartbeatEvent>(HeartbeatEventType::ReceiveHeartbeatRequest, std::move(msg));

    case pz::ipc::IpcCmd::ConfigApply:
        return std::make_unique<ReloadEvent>(ReloadEventType::ReceiveConfigReload);

    case pz::ipc::IpcCmd::AuthLoginRequest:
        return std::make_unique<AuthEvent>(AuthEventType::ReceiveLoginRequest, std::move(msg));

    case pz::ipc::IpcCmd::AuthOidcStartRequest:
        return std::make_unique<AuthEvent>(AuthEventType::ReceiveOidcStartRequest, std::move(msg));

    case pz::ipc::IpcCmd::AuthOidcCallbackRequest:
        return std::make_unique<AuthEvent>(AuthEventType::ReceiveOidcCallbackRequest, std::move(msg));

    case pz::ipc::IpcCmd::AuthSamlStartRequest:
        return std::make_unique<AuthEvent>(AuthEventType::ReceiveSamlStartRequest, std::move(msg));

    case pz::ipc::IpcCmd::AuthSamlAcsRequest:
        return std::make_unique<AuthEvent>(AuthEventType::ReceiveSamlAcsRequest, std::move(msg));

    default:
        LOG_DEBUG("IPC message ignored: command not handled by authd (cmd={})",
                  pz::ipc::IpcProtocol::cmdToStr(msg->getCmd()));
        return nullptr;
    }
}

}
