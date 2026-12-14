#include "router/TopologydRxRouter.h"

#include "ipc/IpcProtocol.h"
#include "service/TopologydServiceManager.h"
#include "util/Logger.h"

namespace pz::topologyd
{

TopologydRxRouter::TopologydRxRouter(TopologydEventFactory* eventFactory) : m_eventFactory(eventFactory)
{
}

void TopologydRxRouter::handleIpcMessage(std::unique_ptr<pz::ipc::IpcMessage> msg)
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

    LOG_TRACE("IPC rx (cmd={}, src={})", pz::ipc::IpcProtocol::cmdToStr(msg->getCmd()),
              pz::ipc::IpcProtocol::daemonToStr(msg->getSrc()));

    auto event = m_eventFactory->create(std::move(msg));

    m_serviceManager->postEvent(std::move(event));
}

void TopologydRxRouter::setServiceManager(TopologydServiceManager* serviceManager)
{
    m_serviceManager = serviceManager;
}

}
