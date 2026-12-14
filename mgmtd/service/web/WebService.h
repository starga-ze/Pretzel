#pragma once

#include "service/web/controller/AiController.h"
#include "service/web/controller/ApiController.h"
#include "service/web/controller/AuthController.h"
#include "service/web/controller/ChatController.h"
#include "service/web/controller/BenchtestController.h"
#include "service/web/controller/AdvisoryController.h"
#include "service/web/controller/TechDocController.h"
#include "service/web/controller/CollectionController.h"
#include "service/web/controller/UserRequestController.h"
#include "service/web/controller/LogsController.h"
#include "service/web/controller/SettingsController.h"
#include "service/web/controller/SsoController.h"
#include "service/web/controller/UserController.h"
#include "service/web/controller/StatusController.h"
#include "service/web/controller/TopologyController.h"

#include "http/HttpMessage.h"

#include <string>

namespace pz::mgmtd
{

class MgmtdServiceManager;
class WebEvent;
class WebAction;

enum class WebRoute
{
    None = 0,

    Metric,
    Health,

    Login,
    Logout,
    ChangePassword,
    Whoami,
    SessionKeepalive,

    SsoInfo,
    SsoLogin,
    SamlAcs,
    SamlResult,

    Settings,
    RunningConfig,
    SettingsCommit,
    ReloadStatus,
    CommitQueue,
    SaveConfig,
    SavedConfigs,
    SavedConfigContent,

    DeviceStatus,
    SiteTopology,

    KeygenTest,
    EndpointTest,
    SaseTest,
    SaseKeyStore,
    CredentialStore,
    TlsProbe,
    ApiTestResult,
    KeysState,

    CollectionOverview,
    CollectionSamples,
    CollectionSample,
    CollectionRunNow,
    CollectionEndpointStatus,

    UserRequests,
    UserRequestAction,

    AiCredentials,
    AiCredentialStore,
    AiModels,
    AiModelsUpdate,
    AiModelsUpdateResult,

    ChatSessions,
    ChatSession,
    ChatSessionDelete,
    ChatSessionPatch,

    UserCredentials,
    UserCredentialStore,

    ChatSend,
    ChatResult,
    ChatModels,

    TechDocStatus,
    TechDocResult,
    TechDocRefresh,
    TechDocProgress,
    TechDocCancel,
    TechDocDocuments,
    TechDocExceptions,

    AdvisoryOverview,
    AdvisoryList,
    AdvisoryDetail,
    AdvisoryRefresh,

    BenchtestDatasets,
    BenchtestUpload,
    BenchtestDelete,
    BenchtestSummary,
    BenchtestRows,
    BenchtestExport,
    BenchtestResult,
    BenchtestRunStart,
    BenchtestRunProgress,
    BenchtestRunCancel,
    BenchtestRuns,
    BenchtestRunInfo,
    BenchtestCases,
    BenchtestCase,

    Logs,
};

class WebService
{
public:
    WebService() = default;

    void handleEvent(MgmtdServiceManager& serviceManager, WebEvent& event);

    void handleAction(MgmtdServiceManager& serviceManager, WebAction& action);

private:
    using Request = pz::http::HttpRequest;
    using Response = pz::http::HttpResponse;

    enum class Access
    {
        Public,
        Authenticated,
    };

    enum class Match
    {
        Exact,
        Prefix,
    };

    struct Resolved
    {
        WebRoute route{WebRoute::None};
        Access access{Access::Authenticated};
        bool mustChangeExempt{false};
    };

    Resolved resolve(const std::string& method, const std::string& target) const;

    void route(MgmtdServiceManager& sm, const Request& req, Response& resp);

    void routeHttpEvent(MgmtdServiceManager& sm, WebEvent& event);
    void routeIpcEvent(MgmtdServiceManager& sm, WebEvent& event);
    void routeGrpcEvent(MgmtdServiceManager& sm, WebEvent& event);

    void metric(MgmtdServiceManager& sm, const Request& req, Response& resp);
    void health(MgmtdServiceManager& sm, const Request& req, Response& resp);

    void staticFallback(MgmtdServiceManager& sm, const Request& req, Response& resp);
    void serveStatic(MgmtdServiceManager& sm, const Request& req, Response& resp);

    bool isStaticTarget(const std::string& target) const;

    AuthController m_authController;
    SsoController m_ssoController;
    UserController m_userController;
    SettingsController m_settingsController;
    StatusController m_statusController;
    TopologyController m_topologyController;
    ApiController m_apiController;
    AiController m_aiController;
    ChatController m_chatController;
    TechDocController m_techDocController;
    AdvisoryController m_advisoryController;
    BenchtestController m_benchtestController;
    CollectionController m_collectionController;
    UserRequestController m_userRequestController;
    LogsController m_logsController;
};

}
