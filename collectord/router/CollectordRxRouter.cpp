#include "router/CollectordRxRouter.h"

#include "ipc/IpcProtocol.h"
#include "util/Logger.h"

namespace pz::collectord
{

CollectordRxRouter::CollectordRxRouter(CollectordEventFactory* eventFactory) : m_eventFactory(eventFactory)
{
}

void CollectordRxRouter::handleIpcMessage(std::unique_ptr<pz::ipc::IpcMessage> msg)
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

    std::unique_ptr<CollectordEvent> event = m_eventFactory->create(std::move(msg));

    m_serviceManager->postEvent(std::move(event));
}

void CollectordRxRouter::setServiceManager(CollectordServiceManager* serviceManager)
{
    m_serviceManager = serviceManager;
}

}
