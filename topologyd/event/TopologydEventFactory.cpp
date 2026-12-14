#include "event/TopologydEventFactory.h"

#include "service/bootstrap/BootstrapEvent.h"
#include "service/heartbeat/HeartbeatEvent.h"
#include "service/reload/ReloadEvent.h"
#include "service/topology/TopologyEvent.h"

#include "util/Logger.h"

namespace pz::topologyd
{

std::unique_ptr<TopologydEvent> TopologydEventFactory::create()
{
    return nullptr;
}

std::unique_ptr<TopologydEvent> TopologydEventFactory::create(TopologydEventDomain domain, std::uint32_t type)
{
    switch (domain)
    {
    case TopologydEventDomain::Bootstrap:
        return std::make_unique<BootstrapEvent>(static_cast<BootstrapEventType>(type));

    case TopologydEventDomain::Heartbeat:
        return std::make_unique<HeartbeatEvent>(static_cast<HeartbeatEventType>(type));

    case TopologydEventDomain::Reload:
        return std::make_unique<ReloadEvent>(static_cast<ReloadEventType>(type));

    case TopologydEventDomain::Topology:
        return std::make_unique<TopologyEvent>(static_cast<TopologyEventType>(type));

    default:
        LOG_WARN("Event dropped: no factory for domain (domain={})", static_cast<std::uint32_t>(domain));
        return nullptr;
    }
}

std::unique_ptr<TopologydEvent> TopologydEventFactory::create(std::unique_ptr<pz::ipc::IpcMessage> msg)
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

    case pz::ipc::IpcCmd::TopologyRequest:
        return std::make_unique<TopologyEvent>(TopologyEventType::ReceiveRequest, std::move(msg));

    default:
        LOG_DEBUG("IPC message ignored: command not handled by topologyd (cmd={})",
                  pz::ipc::IpcProtocol::cmdToStr(msg->getCmd()));
        return nullptr;
    }
}

}
