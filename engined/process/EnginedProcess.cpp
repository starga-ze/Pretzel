#include "process/EnginedProcess.h"
#include "util/Logger.h"

namespace pz::engined
{

constexpr int kIpcClientTimeoutMs = 10;

EnginedProcess::EnginedProcess(pz::ipc::IpcClient* ipcClient, EnginedServiceManager* serviceManager)
    : m_ipcClient(ipcClient), m_serviceManager(serviceManager)
{
}

bool EnginedProcess::start()
{
    if (!m_ipcClient)
    {
        LOG_ERROR("engined process not started: IPC client is not wired");
        return false;
    }

    if (!m_serviceManager)
    {
        LOG_ERROR("engined process not started: service manager is not wired");
        return false;
    }

    m_serviceManager->start();

    return true;
}

void EnginedProcess::tick()
{
    m_ipcClient->poll(kIpcClientTimeoutMs);

    m_serviceManager->schedule();

    m_serviceManager->execute();
}

}
