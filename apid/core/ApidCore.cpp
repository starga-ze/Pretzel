#include "core/ApidCore.h"

#include "http/HttpHandler.h"
#include "util/Logger.h"

#include <nlohmann/json.hpp>

#include <chrono>
#include <thread>
#include <unistd.h>

namespace pz::apid
{

ApidCore::ApidCore() : Core("apid")
{
}

bool ApidCore::onInit()
{
    LOG_INFO("apid starting: northbound ingest API (pid={})", ::getpid());

    if (!loadHttpConfig())
    {
        return false;
    }

    m_ipcClient = std::make_unique<pz::ipc::IpcClient>(ipcConfig(), pz::ipc::IpcDaemon::Apid);
    if (!m_ipcClient->init())
    {
        LOG_WARN("apid running without IPC: ingest endpoint stays up but accepted reports are not forwarded to other "
                 "daemons");
        m_ipcClient.reset();
    }

    m_eventFactory = std::make_unique<ApidEventFactory>();
    m_actionFactory = std::make_unique<ApidActionFactory>();

    auto httpHandler = std::make_shared<pz::http::HttpHandler>();

    m_txRouter = std::make_unique<ApidTxRouter>(m_ipcClient ? m_ipcClient->handler() : nullptr, httpHandler.get());

    m_serviceManager =
        std::make_unique<ApidServiceManager>(m_eventFactory.get(), m_actionFactory.get(), m_txRouter.get());

    m_rxRouter = std::make_unique<ApidRxRouter>(m_eventFactory.get(), m_serviceManager.get());

    if (m_ipcClient)
    {
        m_ipcClient->handler()->setRxRouter(m_rxRouter.get());
    }
    httpHandler->setRxRouter(m_rxRouter.get());

    m_httpServer = std::make_unique<pz::http::HttpServer>(m_httpConfig.listenAddress, m_httpConfig.listenPort,
                                                          m_httpConfig.tlsEnabled, m_httpConfig.certFile,
                                                          m_httpConfig.keyFile, "pz-apid", std::move(httpHandler));
    if (!m_httpServer || !m_httpServer->init())
    {
        LOG_ERROR("apid startup aborted: HTTP server failed to initialise (address={}, port={})",
                  m_httpConfig.listenAddress, m_httpConfig.listenPort);
        return false;
    }

    m_process = std::make_unique<ApidProcess>(m_ipcClient.get(), m_httpServer.get(), m_serviceManager.get());
    return true;
}

void ApidCore::onLoop()
{
    if (!m_process->start())
    {
        LOG_ERROR("apid main loop not entered: process failed to start; daemon will exit");
        return;
    }

    while (!stopping())
    {
        checkReload();
        m_process->tick();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
}

void ApidCore::onShutdown()
{
    LOG_INFO("apid stopping: closing HTTP listener");

    if (m_httpServer)
    {
        m_httpServer->stop();
    }

    pz::util::Logger::Shutdown();
}

bool ApidCore::loadHttpConfig()
{
    const auto& http = pz::config::Config::section(pz::config::scope::kPretzel, "api");

    if (http.empty())
    {
        LOG_ERROR("apid startup aborted: running config has no 'api' section; refusing to bind a guessed address. If "
                  "engined is still seeding the config, the service restart will pick it up");
        return false;
    }
    m_httpConfig.listenAddress = http.value("listen_address", "0.0.0.0");
    m_httpConfig.listenPort = static_cast<std::uint16_t>(http.value("listen_port", 8443));
    m_httpConfig.tlsEnabled = http.value("tls_enabled", false);
    m_httpConfig.certFile = http.value("cert_file", "");
    m_httpConfig.keyFile = http.value("key_file", "");

    return true;
}

}
