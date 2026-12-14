#include "router/ProbedRxRouter.h"

#include "ipc/IpcProtocol.h"
#include "util/Logger.h"

namespace pz::probed
{

ProbedRxRouter::ProbedRxRouter(ProbedEventFactory* eventFactory) : m_eventFactory(eventFactory)
{
}

void ProbedRxRouter::handleIpcMessage(std::unique_ptr<pz::ipc::IpcMessage> msg)
{
    if (!m_serviceManager)
    {
        LOG_ERROR("IPC message dropped: service manager is not wired");
        return;
    }

    if (!msg)
    {
        LOG_WARN("IPC message dropped: null message");
        return;
    }

    std::unique_ptr<ProbedEvent> event = m_eventFactory->create(std::move(msg));

    m_serviceManager->postEvent(std::move(event));
}

void ProbedRxRouter::handleIcmpPacket(const std::string& srcIp, std::unique_ptr<IcmpPacket> packet)
{
    if (!packet)
    {
        LOG_DEBUG("ICMP packet dropped: null packet (src={})", srcIp);
        return;
    }

    auto event = m_eventFactory->create(srcIp, std::move(packet));
    m_serviceManager->postEvent(std::move(event));
}

void ProbedRxRouter::setServiceManager(ProbedServiceManager* serviceManager)
{
    m_serviceManager = serviceManager;
}

}
