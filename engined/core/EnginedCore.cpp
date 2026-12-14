#include "EnginedCore.h"
#include "util/Logger.h"

#include <iostream>
#include <unistd.h>

namespace pz::engined
{

EnginedCore::EnginedCore() : Core("engined")
{
}

void EnginedCore::onPreConfigLoad()
{
    m_preflighted = pz::config::Config::preflight();
    if (!m_preflighted)
    {
        std::cerr << "engined: config store preflight failed — continuing on "
                     "startup-config fallback; will retry once the DB is reachable"
                  << std::endl;
    }
}

bool EnginedCore::onInit()
{
    LOG_INFO("engined starting: config store, commit orchestration and persistence (pid={})", ::getpid());

    m_ipcClient = std::make_unique<pz::ipc::IpcClient>(ipcConfig(), pz::ipc::IpcDaemon::Engined);

    if (!m_ipcClient->init())
    {
        LOG_ERROR("engined startup aborted: IPC client failed to initialise; no daemon can be configured");
        return false;
    }

    m_eventFactory = std::make_unique<EnginedEventFactory>();
    m_actionFactory = std::make_unique<EnginedActionFactory>();

    m_txRouter = std::make_unique<EnginedTxRouter>(m_ipcClient->handler());

    m_serviceManager =
        std::make_unique<EnginedServiceManager>(m_eventFactory.get(), m_actionFactory.get(), m_txRouter.get());

    if (!m_serviceManager)
    {
        LOG_ERROR("engined startup aborted: service manager failed to initialise");
        return false;
    }

    m_rxRouter = std::make_unique<EnginedRxRouter>(m_eventFactory.get(), m_serviceManager.get());

    if (!m_rxRouter)
    {
        LOG_ERROR("engined startup aborted: rx router failed to initialise");
        return false;
    }

    m_process = std::make_unique<EnginedProcess>(m_ipcClient.get(), m_serviceManager.get());

    if (!m_process)
    {
        LOG_ERROR("engined startup aborted: process loop failed to initialise");
        return false;
    }

    m_ipcClient->handler()->setRxRouter(m_rxRouter.get());

    return true;
}

void EnginedCore::onLoop()
{
    if (!m_process->start())
    {
        LOG_ERROR("engined main loop not entered: process failed to start; daemon will exit");
        return;
    }

    while (!stopping())
    {
        checkReload();
        ensureStorePreflighted();
        m_process->tick();
    }
}

void EnginedCore::ensureStorePreflighted()
{
    if (m_preflighted)
    {
        return;
    }

    const auto now = std::chrono::steady_clock::now();
    if (m_lastPreflightAttempt != std::chrono::steady_clock::time_point{} &&
        now - m_lastPreflightAttempt < std::chrono::seconds(3))
    {
        return;
    }
    m_lastPreflightAttempt = now;

    if (!pz::config::Config::preflight())
    {
        if (m_preflightLatch.fail())
            LOG_ERROR("Config store unavailable: database not reachable; config reads use defaults, retrying every 3s "
                      "— check PostgreSQL");
        return;
    }

    m_preflighted = true;

    pz::config::Config::invalidateConfigCache();

    LOG_INFO("Config store ready: database reachable again, config cache reloaded (failed_attempts={})",
             m_preflightLatch.failures());
    m_preflightLatch.reset();
}

void EnginedCore::onShutdown()
{
    LOG_INFO("engined stopping");

    pz::util::Logger::Shutdown();
}

}
