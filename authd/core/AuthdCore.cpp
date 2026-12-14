#include "AuthdCore.h"
#include "util/Logger.h"
#include <unistd.h>

namespace pz::authd
{

AuthdCore::AuthdCore() : Core("authd")
{
}

bool AuthdCore::onInit()
{
    LOG_INFO("authd starting: local and SSO (OIDC/SAML) authentication (pid={})", ::getpid());

    m_ipcClient = std::make_unique<pz::ipc::IpcClient>(ipcConfig(), pz::ipc::IpcDaemon::Authd);

    if (!m_ipcClient->init())
    {
        LOG_ERROR("authd startup aborted: IPC client failed to initialise; logins cannot be served");
        return false;
    }

    m_eventFactory = std::make_unique<AuthdEventFactory>();
    m_actionFactory = std::make_unique<AuthdActionFactory>();

    m_rxRouter = std::make_unique<AuthdRxRouter>(m_eventFactory.get());
    m_txRouter = std::make_unique<AuthdTxRouter>(m_ipcClient->handler());

    if (!m_txRouter or !m_rxRouter)
    {
        LOG_ERROR("authd startup aborted: IPC router failed to initialise");
        return false;
    }

    m_serviceManager =
        std::make_unique<AuthdServiceManager>(m_eventFactory.get(), m_actionFactory.get(), m_txRouter.get());

    if (!m_serviceManager)
    {
        LOG_ERROR("authd startup aborted: service manager failed to initialise");
        return false;
    }

    m_serviceManager->configure(pz::config::Config::section(pz::config::scope::kPretzel, "auth"));

    m_process = std::make_unique<AuthdProcess>(m_ipcClient.get(), m_serviceManager.get());

    if (!m_process)
    {
        LOG_ERROR("authd startup aborted: process loop failed to initialise");
        return false;
    }

    m_ipcClient->handler()->setRxRouter(m_rxRouter.get());

    m_rxRouter->setServiceManager(m_serviceManager.get());

    return true;
}

void AuthdCore::onLoop()
{
    if (!m_process->start())
    {
        LOG_ERROR("authd main loop not entered: process failed to start; daemon will exit");
        return;
    }

    while (!stopping())
    {
        checkReload();
        m_process->tick();
    }
}

void AuthdCore::onShutdown()
{
    LOG_INFO("authd stopping");

    pz::util::Logger::Shutdown();
}

}
