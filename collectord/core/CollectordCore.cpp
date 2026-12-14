#include "CollectordCore.h"
#include "util/Logger.h"
#include <unistd.h>

namespace pz::collectord
{

CollectordCore::CollectordCore() : Core("collectord")
{
}

bool CollectordCore::onInit()
{
    LOG_INFO("collectord starting: vendor API collection, credential issuance and SASE health (pid={})", ::getpid());

    m_ipcClient = std::make_unique<pz::ipc::IpcClient>(ipcConfig(), pz::ipc::IpcDaemon::Collectord);

    if (!m_ipcClient->init())
    {
        LOG_ERROR("collectord startup aborted: IPC client failed to initialise; collected data cannot be delivered");
        return false;
    }

    m_eventFactory = std::make_unique<CollectordEventFactory>();
    m_actionFactory = std::make_unique<CollectordActionFactory>();

    m_rxRouter = std::make_unique<CollectordRxRouter>(m_eventFactory.get());
    m_txRouter = std::make_unique<CollectordTxRouter>(m_ipcClient->handler());

    if (!m_txRouter or !m_rxRouter)
    {
        LOG_ERROR("collectord startup aborted: IPC router failed to initialise");
        return false;
    }

    m_ioContext = std::make_unique<boost::asio::io_context>();

    m_serviceManager = std::make_unique<CollectordServiceManager>(m_eventFactory.get(), m_actionFactory.get(),
                                                             m_txRouter.get(), m_ioContext.get());

    if (!m_serviceManager)
    {
        LOG_ERROR("collectord startup aborted: service manager failed to initialise");
        return false;
    }

    m_process = std::make_unique<CollectordProcess>(m_ipcClient.get(), m_serviceManager.get(), m_ioContext.get());

    if (!m_process)
    {
        LOG_ERROR("collectord startup aborted: process loop failed to initialise");
        return false;
    }

    m_ipcClient->handler()->setRxRouter(m_rxRouter.get());
    m_rxRouter->setServiceManager(m_serviceManager.get());

    return true;
}

void CollectordCore::onLoop()
{
    if (!m_process->start())
    {
        LOG_ERROR("collectord main loop not entered: process failed to start; daemon will exit");
        return;
    }

    while (!stopping())
    {
        checkReload();
        m_process->tick();
    }
}

void CollectordCore::onShutdown()
{
    LOG_INFO("collectord stopping: pending collections and tests are abandoned");

    pz::util::Logger::Shutdown();
}

}
