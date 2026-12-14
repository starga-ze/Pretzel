#include "process/MgmtdProcess.h"

#include "grpc/GrpcClientHandler.h"
#include "http/HttpServer.h"
#include "ipc/IpcClient.h"
#include "service/MgmtdServiceManager.h"
#include "util/Logger.h"

namespace pz::mgmtd
{

namespace
{
constexpr int kIpcClientTimeoutMs = 10;
}

MgmtdProcess::MgmtdProcess(pz::ipc::IpcClient* ipcClient, pz::http::HttpServer* httpServer,
                           GrpcClientHandler* grpcClient, MgmtdServiceManager* serviceManager)
    : m_ipcClient(ipcClient), m_httpServer(httpServer), m_grpcClient(grpcClient),
      m_serviceManager(serviceManager)
{
}

bool MgmtdProcess::start()
{
    if (!m_httpServer)
    {
        LOG_ERROR("mgmtd process not started: HTTP server is not wired");
        return false;
    }

    if (!m_serviceManager)
    {
        LOG_ERROR("mgmtd process not started: service manager is not wired");
        return false;
    }

    m_serviceManager->start();
    return true;
}

void MgmtdProcess::tick()
{
    if (m_ipcClient)
    {
        m_ipcClient->poll(kIpcClientTimeoutMs);
    }

    if (m_httpServer)
    {
        m_httpServer->poll();
    }

    if (m_grpcClient)
    {
        m_grpcClient->poll();
    }

    if (m_serviceManager)
    {
        m_serviceManager->schedule();
        m_serviceManager->execute();
    }
}

}
