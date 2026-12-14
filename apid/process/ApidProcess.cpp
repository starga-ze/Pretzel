#include "process/ApidProcess.h"

#include "http/HttpServer.h"
#include "ipc/IpcClient.h"
#include "service/ApidServiceManager.h"
#include "util/Logger.h"

namespace pz::apid
{

namespace
{
constexpr int kIpcClientTimeoutMs = 10;
}

ApidProcess::ApidProcess(pz::ipc::IpcClient* ipcClient, pz::http::HttpServer* httpServer,
                         ApidServiceManager* serviceManager)
    : m_ipcClient(ipcClient), m_httpServer(httpServer), m_serviceManager(serviceManager)
{
}

bool ApidProcess::start()
{
    if (!m_httpServer)
    {
        LOG_ERROR("apid process not started: HTTP server is not wired");
        return false;
    }

    if (!m_serviceManager)
    {
        LOG_ERROR("apid process not started: service manager is not wired");
        return false;
    }

    m_serviceManager->start();
    return true;
}

void ApidProcess::tick()
{
    if (m_ipcClient)
    {
        m_ipcClient->poll(kIpcClientTimeoutMs);
    }

    if (m_httpServer)
    {
        m_httpServer->poll();
    }

    if (m_serviceManager)
    {
        m_serviceManager->schedule();
        m_serviceManager->execute();
    }
}

}
