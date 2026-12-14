#include "core/MgmtdCore.h"
#include "service/ai/AiConfig.h"

#include "http/HttpHandler.h"
#include "http/StaticFileCache.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"

#include <chrono>
#include <cstdlib>
#include <thread>
#include <unistd.h>

namespace
{

std::string shareDir()
{
    const char* value = std::getenv("PRETZEL_SHARE_DIR");
    return (value && *value) ? std::string(value) : "/opt/pretzel/share";
}

}

namespace pz::mgmtd
{

MgmtdCore::MgmtdCore() : Core("mgmtd")
{
}

bool MgmtdCore::onInit()
{
    LOG_INFO("mgmtd starting: management console and web API (pid={})", ::getpid());

    if (!loadHttpConfig())
    {
        return false;
    }

    m_ipcClient = std::make_unique<pz::ipc::IpcClient>(ipcConfig(), pz::ipc::IpcDaemon::Mgmtd);
    if (!m_ipcClient->init())
    {
        LOG_WARN("mgmtd running without IPC: console serves metrics only; logins, commits and device actions are "
                 "unavailable until ipcd is reachable and mgmtd is restarted");
        m_ipcClient.reset();
    }

    m_eventFactory = std::make_unique<MgmtdEventFactory>();
    m_actionFactory = std::make_unique<MgmtdActionFactory>();

    auto httpHandler = std::make_shared<pz::http::HttpHandler>();

    const char* aiTargetEnv = std::getenv("PZ_PRETZEL_AI_TARGET");
    const std::string aiTarget = (aiTargetEnv && *aiTargetEnv) ? aiTargetEnv : "127.0.0.1:50051";
    m_grpcClientHandler = std::make_unique<GrpcClientHandler>(aiTarget);

    m_txRouter = std::make_unique<MgmtdTxRouter>(m_ipcClient ? m_ipcClient->handler() : nullptr,
                                                 httpHandler.get(), m_grpcClientHandler.get());

    m_serviceManager =
        std::make_unique<MgmtdServiceManager>(m_eventFactory.get(), m_actionFactory.get(), m_txRouter.get());

    if (!m_serviceManager)
    {
        LOG_ERROR("mgmtd startup aborted: service manager failed to initialise");
        return false;
    }

    if (!loadAuthConfig())
    {
        return false;
    }

    m_rxRouter = std::make_unique<MgmtdRxRouter>(m_eventFactory.get(), m_serviceManager.get());

    MgmtdRxRouter* const rxRouter = m_rxRouter.get();
    m_grpcClientHandler->setResultSink([rxRouter](GrpcCmd cmd, std::uint32_t ticket, std::string json)
                                       { rxRouter->handleGrpcMessage(cmd, ticket, std::move(json)); });

    m_grpcClientHandler->setReconnectSink(
        [sm = m_serviceManager.get()] { pushAiConfig(*sm, "pretzel-ai reconnected"); });

    if (m_ipcClient)
    {
        m_ipcClient->handler()->setRxRouter(m_rxRouter.get());
    }
    httpHandler->setRxRouter(m_rxRouter.get());

    const char* reloadEnv = std::getenv("PRETZEL_MGMTD_STATIC_RELOAD");
    const bool staticReload = reloadEnv && *reloadEnv && std::string(reloadEnv) != "0";
    auto httpCache = std::make_shared<pz::http::StaticFileCache>(shareDir() + "/mgmtd/www", staticReload);
    m_serviceManager->setStaticCache(httpCache);

    m_httpServer = std::make_unique<pz::http::HttpServer>(m_httpConfig.listenAddress, m_httpConfig.listenPort,
                                                          m_httpConfig.tlsEnabled, m_httpConfig.certFile,
                                                          m_httpConfig.keyFile, "pz-mgmtd", std::move(httpHandler));
    if (!m_httpServer || !m_httpServer->init())
    {
        LOG_ERROR("mgmtd startup aborted: HTTP server failed to initialise; console unreachable (address={}, port={})",
                  m_httpConfig.listenAddress, m_httpConfig.listenPort);
        return false;
    }

    m_process = std::make_unique<MgmtdProcess>(m_ipcClient.get(), m_httpServer.get(),
                                               m_grpcClientHandler.get(), m_serviceManager.get());
    if (!m_process)
    {
        LOG_ERROR("mgmtd startup aborted: process loop failed to initialise");
        return false;
    }

    return true;
}

void MgmtdCore::onLoop()
{
    if (!m_process->start())
    {
        LOG_ERROR("mgmtd main loop not entered: process failed to start; daemon will exit");
        return;
    }

    while (!stopping())
    {
        checkReload();
        ensureCredentialLoaded();
        m_process->tick();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
}

void MgmtdCore::ensureCredentialLoaded()
{
    if (!m_serviceManager || m_serviceManager->authService().credentialLoaded())
    {
        return;
    }

    const auto now = std::chrono::steady_clock::now();
    if (m_lastCredAttempt != std::chrono::steady_clock::time_point{} &&
        now - m_lastCredAttempt < std::chrono::seconds(1))
    {
        return;
    }
    m_lastCredAttempt = now;

    if (m_serviceManager->authService().loadCredential())
    {
        LOG_INFO("Local accounts loaded; console logins enabled");
    }
}

void MgmtdCore::onShutdown()
{
    LOG_INFO("mgmtd stopping: closing console listener");

    if (m_httpServer)
    {
        m_httpServer->stop();
    }

    pz::util::Logger::Shutdown();
}

bool MgmtdCore::loadHttpConfig()
{
    const auto& http = pz::config::Config::section(pz::config::scope::kPretzel, "console");

    if (http.empty())
    {
        LOG_ERROR("mgmtd startup aborted: running config has no 'console' section; refusing to bind a guessed address. "
                  "If engined is still seeding the config, the service restart will pick it up");
        return false;
    }
    m_httpConfig.listenAddress = http.value("listen_address", "0.0.0.0");
    m_httpConfig.listenPort = static_cast<std::uint16_t>(http.value("listen_port", 9101));

    m_httpConfig.tlsEnabled = http.value("tls_enabled", false);
    m_httpConfig.certFile = http.value("cert_file", "");
    m_httpConfig.keyFile = http.value("key_file", "");

    return true;
}

bool MgmtdCore::loadAuthConfig()
{
    if (!m_serviceManager)
    {
        return true;
    }

    m_serviceManager->authService().loadCredential();
    return true;
}

}
