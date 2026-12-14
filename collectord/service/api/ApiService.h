#pragma once

#include "service/api/controller/AiModelController.h"
#include "service/api/controller/ConnectorController.h"
#include "service/api/controller/CredentialController.h"
#include "service/api/controller/NgfwController.h"
#include "service/api/controller/SaseController.h"
#include "service/api/controller/StatusController.h"

#include <boost/asio/io_context.hpp>

#include <nlohmann/json_fwd.hpp>

#include <chrono>
#include <cstdint>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

namespace pz::collectord
{

class ApiEvent;
class ApiAction;
class CollectordEvent;
class CollectordServiceManager;
class CollectordEventFactory;
struct ConnectorTest;

struct AuthProfile
{
    std::string oid;
    std::string name;
    std::string vendor;
    std::string username;
    std::string tls;
    std::string fingerprint;
    std::string device;
    std::string endpoint;
    std::string refreshMode{"manual"};
    int refreshIntervalMin{60};
};

enum class ApiVendor
{
    Ngfw,
    Sase,
};

enum class ApiSubtype
{
    Rest,
    Xml,
    Ztna,
    Pab,
    Scm,
};

struct ApiParam
{
    std::string name;
    std::string value;
};

struct ApiEndpoint
{
    std::string oid;
    std::string name;
    std::string path;
    std::vector<ApiParam> params;

    ApiVendor vendor{ApiVendor::Ngfw};
    ApiSubtype subtype{ApiSubtype::Rest};

    std::string host;
    std::vector<ApiParam> headers;
};

struct ApiCollectionItem
{
    std::string endpointOid;
    std::int64_t pollIntervalSec{60};
    bool enabled{true};
};

struct ApiConnector
{
    std::string oid;
    std::string name;
    std::string objectOid;
    std::string authProfileOid;
    std::vector<ApiCollectionItem> items;
};

struct IssuedCredential
{
    std::string id;
    std::string pw;
};

class ApiService
{
public:
    ApiService(boost::asio::io_context& ioc, CollectordEventFactory* eventFactory);
    ~ApiService() = default;

    void start();

    std::unique_ptr<CollectordEvent> schedule(std::chrono::steady_clock::time_point now);

    void handleEvent(CollectordServiceManager& serviceManager, const ApiEvent& event);
    void handleAction(CollectordServiceManager& serviceManager, const ApiAction& action);

    void requestKeys(CollectordServiceManager& serviceManager);

    const std::string& issuedKey(const std::string& authProfileOid) const;

    void rememberIssuedKey(const std::string& authProfileOid, std::string key);

    const IssuedCredential* credentialFor(const std::string& oid) const;

    void rememberCredential(const std::string& oid, std::string id, std::string pw);

    const std::vector<AuthProfile>& profiles() const;
    const AuthProfile* findProfile(const std::string& oid) const;

    const std::vector<ApiEndpoint>& endpoints() const;
    const ApiEndpoint* findEndpoint(const std::string& oid) const;

    const std::vector<ApiConnector>& connectors() const;

private:
    void loadProfiles(const nlohmann::json& cfg);
    void loadEndpoints(const nlohmann::json& cfg);
    void loadConnectors(const nlohmann::json& cfg);

    void cacheKeys(const nlohmann::json& payload);

    void route(CollectordServiceManager& sm, const ApiEvent& event);

    bool decodeTest(const ApiEvent& event, std::uint32_t& seqNo, nlohmann::json& input) const;

    void handleKeyState(CollectordServiceManager& sm, const ApiEvent& event);
    void handleSetup(CollectordServiceManager& sm, const ApiEvent& event);
    void handleRunPeriodic(CollectordServiceManager& sm, const ApiEvent& event);

    void autoRefreshTick(CollectordServiceManager& sm, std::chrono::steady_clock::time_point now);

    CollectordEventFactory* m_eventFactory{nullptr};
    bool m_setupDone{false};
    std::chrono::steady_clock::time_point m_lastPeriodicAt{};
    std::unordered_map<std::string, std::chrono::steady_clock::time_point> m_lastRefresh;

    std::vector<AuthProfile> m_profiles;
    std::unordered_map<std::string, std::string> m_issuedKeys;
    std::unordered_map<std::string, IssuedCredential> m_credentials;
    CredentialController m_credentialController;
    NgfwController m_ngfwController;
    SaseController m_saseController;
    ConnectorController m_connectorController;
    StatusController m_statusController;
    AiModelController m_aiModelController;
    std::vector<ApiEndpoint> m_endpoints;
    std::vector<ApiConnector> m_connectors;
};

}
