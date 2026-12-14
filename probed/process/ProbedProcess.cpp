#include "process/ProbedProcess.h"
#include "util/Logger.h"

namespace pz::probed
{

constexpr int kIpcClientEngineTimeoutMs = 10;
constexpr int kIcmpEngineTimeoutMs = 10;

ProbedProcess::ProbedProcess(pz::ipc::IpcClient* ipcClientEngine, IcmpEngine* icmpEngine,
                           ProbedServiceManager* serviceManager, boost::asio::io_context* ioContext)
    : m_ipcClientEngine(ipcClientEngine), m_icmpEngine(icmpEngine), m_serviceManager(serviceManager),
      m_ioContext(ioContext)
{
}

bool ProbedProcess::start()
{
    if (!m_ipcClientEngine)
    {
        LOG_ERROR("probed process not started: IPC client is not wired");
        return false;
    }

    if (!m_serviceManager)
    {
        LOG_ERROR("probed process not started: service manager is not wired");
        return false;
    }

    m_serviceManager->start();

    return true;
}

void ProbedProcess::tick()
{
    m_ipcClientEngine->poll(kIpcClientEngineTimeoutMs);

    m_icmpEngine->poll(kIcmpEngineTimeoutMs);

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
