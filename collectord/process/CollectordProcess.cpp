#include "process/CollectordProcess.h"
#include "util/Logger.h"

namespace pz::collectord
{

constexpr int kIpcClientTimeoutMs = 10;

CollectordProcess::CollectordProcess(pz::ipc::IpcClient* ipcClient, CollectordServiceManager* serviceManager,
                           boost::asio::io_context* ioContext)
    : m_ipcClient(ipcClient), m_serviceManager(serviceManager), m_ioContext(ioContext)
{
}

bool CollectordProcess::start()
{
    if (!m_ipcClient)
    {
        LOG_ERROR("collectord process not started: IPC client is not wired");
        return false;
    }

    if (!m_serviceManager)
    {
        LOG_ERROR("collectord process not started: service manager is not wired");
        return false;
    }

    m_serviceManager->start();

    return true;
}

void CollectordProcess::tick()
{
    m_ipcClient->poll(kIpcClientTimeoutMs);

    if (m_ioContext)
    {
        m_ioContext->poll();

        if (m_ioContext->stopped())
        {
            m_ioContext->restart();
        }
    }

    m_serviceManager->schedule();

    m_serviceManager->execute();
}

}
