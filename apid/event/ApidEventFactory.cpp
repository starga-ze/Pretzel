#include "event/ApidEventFactory.h"

#include "service/bootstrap/BootstrapEvent.h"
#include "service/ingest/IngestEvent.h"
#include "service/heartbeat/HeartbeatEvent.h"
#include "service/reload/ReloadEvent.h"

#include "util/Logger.h"

namespace pz::apid
{

std::unique_ptr<ApidEvent> ApidEventFactory::create()
{
    return nullptr;
}

std::unique_ptr<ApidEvent> ApidEventFactory::create(ApidEventDomain domain, std::uint32_t type)
{
    switch (domain)
    {
    case ApidEventDomain::Bootstrap:
        return std::make_unique<BootstrapEvent>(static_cast<BootstrapEventType>(type));

    case ApidEventDomain::Heartbeat:
        return std::make_unique<HeartbeatEvent>(static_cast<HeartbeatEventType>(type));

    default:
        LOG_WARN("Event dropped: no factory for domain (domain={})", static_cast<std::uint32_t>(domain));
        return nullptr;
    }
}

std::unique_ptr<ApidEvent> ApidEventFactory::create(std::unique_ptr<pz::ipc::IpcMessage> msg)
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

    default:
        LOG_DEBUG("IPC message ignored: command not handled by apid (cmd={})",
                  pz::ipc::IpcProtocol::cmdToStr(msg->getCmd()));
        return nullptr;
    }
}

std::unique_ptr<ApidEvent> ApidEventFactory::create(pz::http::HttpRequest request, pz::http::SessionId id)
{
    return std::make_unique<IngestEvent>(std::move(request), id);
}

}
