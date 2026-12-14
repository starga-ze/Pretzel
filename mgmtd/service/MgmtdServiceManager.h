#pragma once

#include "service/ServiceManager.h"

#include "action/MgmtdAction.h"
#include "event/MgmtdEvent.h"

#include "service/auth/AuthService.h"
#include "service/bootstrap/BootstrapService.h"
#include "service/heartbeat/HeartbeatService.h"
#include "service/metrics/MetricService.h"
#include "service/web/WebService.h"

#include "algorithm/TicketMap.h"
#include "http/StaticFileCache.h"

#include "router/MgmtdTxRouter.h"

#include <atomic>
#include <chrono>
#include <cstdint>
#include <memory>
#include <optional>
#include <queue>
#include <string>
#include <unordered_map>
#include <vector>

namespace pz::mgmtd
{

class MgmtdEventFactory;
class MgmtdActionFactory;

class MgmtdServiceManager : public pz::service::ServiceManager<MgmtdEvent, MgmtdAction>
{
public:
    MgmtdServiceManager(MgmtdEventFactory* eventFactory, MgmtdActionFactory* actionFactory, MgmtdTxRouter* txRouter);
    ~MgmtdServiceManager() override = default;

    void start() override;
    void schedule() override;
    void postEvent(std::unique_ptr<MgmtdEvent> event) override;
    void postAction(std::unique_ptr<MgmtdAction> action) override;
    void execute() override;

    AuthService& authService();
    MetricService& metricService();
    BootstrapService& bootstrapService();
    HeartbeatService& heartbeatService();
    WebService& webService();

    MgmtdTxRouter& txRouter();

    enum class ReloadStatus
    {
        Idle,
        Reloading,
        Complete,
        Failed
    };
    void startReload();
    void completeReload();
    void failReload();
    ReloadStatus reloadStatus() const;
    std::int64_t reloadElapsedMs() const;

    void setCommitQueue(std::string snapshotJson);
    std::string commitQueueSnapshot() const;

    void setSsoResult(std::uint32_t ticket, std::string resultJson);
    std::optional<std::string> takeSsoResult(std::uint32_t ticket);

    void setApiTestResult(std::uint32_t ticket, std::string resultJson);
    std::optional<std::string> takeApiTestResult(std::uint32_t ticket);

    void setAiModelResult(std::uint32_t ticket, std::string resultJson);
    std::optional<std::string> takeAiModelResult(std::uint32_t ticket);

    void setChatResult(std::uint32_t ticket, std::string resultJson);
    std::optional<std::string> takeChatResult(std::uint32_t ticket);

    void appendChatPartial(std::uint32_t ticket, const std::string& delta);
    std::string chatPartial(std::uint32_t ticket) const;

    struct ChatContext
    {
        std::string sessionOid;
        std::string ownerOid;
        std::string service;
        std::string title;
        std::string model;
        std::string draft;
        std::string question;
        std::string questionOid;
        std::string answerOid;
    };
    void setChatContext(std::uint32_t ticket, ChatContext ctx);
    std::optional<ChatContext> takeChatContext(std::uint32_t ticket);

    void setRetrievalResult(std::uint32_t ticket, std::string resultJson);
    std::optional<std::string> takeRetrievalResult(std::uint32_t ticket);

    bool beginCorpusRefresh();
    void setCorpusProgress(std::string json, bool finished);
    const std::string& corpusProgress() const;
    bool corpusRefreshing() const;

    bool beginBenchtestRun();
    void setBenchtestProgress(std::string json, bool finished);
    const std::string& benchtestProgress() const;
    bool benchtestRunning() const;

    void queueBenchtestCase(std::string json);
    std::vector<std::string> takeBenchtestCases();

    void setTopology(const std::string& siteOid, std::string modelJson);
    const std::string* topology(const std::string& siteOid) const;
    bool topologyFresh(const std::string& siteOid, std::chrono::seconds within) const;
    bool topologyRequested(const std::string& siteOid) const;
    void markTopologyRequested(const std::string& siteOid);

    void setStaticCache(std::shared_ptr<pz::http::StaticFileCache> cache);
    const std::shared_ptr<pz::http::StaticFileCache>& staticCache() const;

    std::uint32_t nextSsoTicket();
    std::uint32_t nextApiTestTicket();
    std::uint32_t nextChatTicket();
    std::uint32_t nextAiModelTicket();

private:
    MgmtdEventFactory* m_eventFactory{nullptr};
    MgmtdActionFactory* m_actionFactory{nullptr};
    MgmtdTxRouter* m_txRouter{nullptr};

    AuthService m_authService;
    MetricService m_metricService;
    std::unique_ptr<BootstrapService> m_bootstrapService;
    std::unique_ptr<HeartbeatService> m_heartbeatService;
    WebService m_webService;

    std::queue<std::unique_ptr<MgmtdEvent>> m_eventQueue;
    std::queue<std::unique_ptr<MgmtdAction>> m_actionQueue;

    std::atomic<int> m_reloadStatus{static_cast<int>(ReloadStatus::Idle)};
    std::chrono::steady_clock::time_point m_reloadStartedAt{};

    std::string m_commitQueueSnapshot{"[]"};

    pz::algorithm::TicketMap<std::string> m_ssoResults;

    pz::algorithm::TicketMap<std::string> m_apiTestResults;
    pz::algorithm::TicketMap<std::string> m_aiModelResults;

    pz::algorithm::TicketMap<std::string> m_chatResults;
    pz::algorithm::TicketMap<std::string> m_chatPartials;
    pz::algorithm::TicketMap<ChatContext> m_chatContexts;
    std::string m_corpusProgress;
    std::string m_benchtestProgress;
    bool m_benchtestRunning{false};
    std::vector<std::string> m_benchtestCases;
    bool m_corpusRefreshing{false};
    pz::algorithm::TicketMap<std::string> m_retrievalResults;

    std::unordered_map<std::string, std::string> m_topology;
    std::unordered_map<std::string, std::chrono::steady_clock::time_point> m_topologyAt;
    std::unordered_map<std::string, std::chrono::steady_clock::time_point> m_topologyAsked;

    std::shared_ptr<pz::http::StaticFileCache> m_staticCache;
};

}
