#include "router/AuthdRxRouter.h"

#include "ipc/IpcProtocol.h"
#include "util/Logger.h"

namespace pz::authd
{

AuthdRxRouter::AuthdRxRouter(AuthdEventFactory* eventFactory) : m_eventFactory(eventFactory)
{
}

void AuthdRxRouter::handleIpcMessage(std::unique_ptr<pz::ipc::IpcMessage> msg)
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

    std::unique_ptr<AuthdEvent> event = m_eventFactory->create(std::move(msg));

    m_serviceManager->postEvent(std::move(event));
}

void AuthdRxRouter::setServiceManager(AuthdServiceManager* serviceManager)
{
    m_serviceManager = serviceManager;
}

}
