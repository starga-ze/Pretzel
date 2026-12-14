#include "IpcdCore.h"
#include "util/Logger.h"
#include <unistd.h>

namespace pz::ipcd
{

IpcdCore::IpcdCore() : Core("ipcd")
{
}

bool IpcdCore::onInit()
{
    LOG_INFO("ipcd starting: IPC relay for all pretzel daemons (pid={})", ::getpid());

    m_ipcServer = std::make_unique<IpcServer>(ipcConfig(), pz::ipc::IpcDaemon::Ipcd);
    if (!m_ipcServer->init())
    {
        LOG_ERROR("ipcd startup aborted: IPC server failed to initialise; no daemon can connect");
        return false;
    }

    m_eventFactory = std::make_unique<IpcdEventFactory>();
    m_actionFactory = std::make_unique<IpcdActionFactory>();

    m_txRouter = std::make_unique<IpcdTxRouter>(m_ipcServer->handler());

    m_serviceManager = std::make_unique<IpcdServiceManager>(m_eventFactory.get(), m_actionFactory.get(),
                                                            m_ipcServer->handler(), m_txRouter.get());

    if (!m_serviceManager)
    {
        LOG_ERROR("ipcd startup aborted: service manager failed to initialise");
        return false;
    }

    m_rxRouter = std::make_unique<IpcdRxRouter>(m_eventFactory.get(), m_serviceManager.get(), m_txRouter.get());

    if (!m_rxRouter)
    {
        LOG_ERROR("ipcd startup aborted: rx router failed to initialise");
        return false;
    }

    m_process = std::make_unique<IpcdProcess>(m_ipcServer.get(), m_serviceManager.get());
    if (!m_process)
    {
        LOG_ERROR("ipcd startup aborted: process loop failed to initialise");
        return false;
    }

    m_ipcServer->handler()->setRxRouter(m_rxRouter.get());

    return true;
}

void IpcdCore::onLoop()
{
    if (!m_process->start())
    {
        LOG_ERROR("ipcd main loop not entered: process failed to start; daemon will exit");
        return;
    }

    while (!stopping())
    {
        checkReload();
        m_process->tick();
    }
}

void IpcdCore::onShutdown()
{
    LOG_INFO("ipcd stopping: closing IPC server; connected daemons lose their link");

    pz::util::Logger::Shutdown();
}

}
