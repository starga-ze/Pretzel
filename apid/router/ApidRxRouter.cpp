#include "router/ApidRxRouter.h"


#include "ipc/IpcProtocol.h"
#include "util/Logger.h"

#include <memory>

namespace pz::apid
{

ApidRxRouter::ApidRxRouter(ApidEventFactory* eventFactory, ApidServiceManager* serviceManager)
    : m_eventFactory(eventFactory), m_serviceManager(serviceManager)
{
}

void ApidRxRouter::handleIpcMessage(std::unique_ptr<pz::ipc::IpcMessage> msg)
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

    std::unique_ptr<ApidEvent> event = m_eventFactory->create(std::move(msg));

    m_serviceManager->postEvent(std::move(event));
}

void ApidRxRouter::handleHttpMessage(pz::http::HttpRequest req, pz::http::SessionId id)
{
    m_serviceManager->postEvent(m_eventFactory->create(std::move(req), id));
}

}
