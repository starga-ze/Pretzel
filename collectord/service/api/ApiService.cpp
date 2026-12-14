#include "service/api/ApiService.h"

#include "event/CollectordEventFactory.h"

#include "service/CollectordServiceManager.h"
#include "service/api/ApiAction.h"
#include "service/api/ApiEvent.h"
#include "service/api/controller/ConnectorController.h"
#include "service/api/controller/ConnectorTest.h"
#include "service/api/controller/StatusController.h"
#include "service/api/ApiUtil.h"

#include "config/Config.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"
#include "util/Secret.h"

#include <chrono>
#include <memory>

#include <nlohmann/json.hpp>

namespace pz::collectord
{

using json = nlohmann::json;

namespace
{
void readNameValuePairs(const nlohmann::json& owner, const char* key, std::vector<ApiParam>& out)
{
    const auto it = owner.find(key);
    if (it == owner.end() || !it->is_array())
        return;

    for (const auto& entry : *it)
    {
        if (!entry.is_object())
            continue;
        ApiParam pair;
        pair.name = entry.value("name", std::string());
        pair.value = entry.value("value", std::string());
        if (!pair.name.empty())
            out.push_back(std::move(pair));
    }
}

const json& apiConfig()
{
    return pz::config::Config::section(pz::config::scope::kPretzel, "connector");
}

}

ApiService::ApiService(boost::asio::io_context& ioc, CollectordEventFactory* eventFactory)
    : m_eventFactory(eventFactory), m_statusController(ioc)
{
}

void ApiService::loadProfiles(const nlohmann::json& cfg)
{
    const auto it = cfg.find("api_credentials");
    if (it == cfg.end() || !it->is_array())
        return;

    for (const auto& p : *it)
    {
        if (!p.is_object())
            continue;

        AuthProfile profile;
        profile.oid = p.value("oid", p.value("uuid", p.value("id", std::string())));
        profile.name = p.value("name", std::string());
        profile.vendor = p.value("vendor", std::string());
        profile.username = p.value("username", std::string());
        profile.tls = p.value("tls", std::string("pin"));
        profile.fingerprint = p.value("fingerprint", std::string());
        profile.device = p.value("device", std::string());
        profile.endpoint = p.value("endpoint", std::string());
        profile.refreshMode = p.value("refresh_mode", std::string("manual"));
        profile.refreshIntervalMin = p.value("refresh_interval_min", 60);

        if (profile.oid.empty())
        {
            LOG_WARN("API auth profile ignored: config entry has no oid (name={})", profile.name);
            continue;
        }

        m_profiles.push_back(std::move(profile));
    }
}

void ApiService::loadEndpoints(const nlohmann::json& cfg)
{
    const auto it = cfg.find("endpoints");
    if (it == cfg.end() || !it->is_array())
        return;

    for (const auto& e : *it)
    {
        if (!e.is_object())
            continue;


        ApiEndpoint endpoint;
        endpoint.oid = e.value("oid", e.value("uuid", std::string()));
        endpoint.name = e.value("name", std::string());
        endpoint.path = e.value("path", std::string());
        readNameValuePairs(e, "params", endpoint.params);

        endpoint.vendor = (e.value("device_type", std::string("ngfw")) == "sase") ? ApiVendor::Sase : ApiVendor::Ngfw;

        const std::string subtype = e.value(
            "subtype", endpoint.vendor == ApiVendor::Sase ? e.value("product", std::string("ztna"))
                                                          : e.value("api_type", std::string()));

        if (endpoint.vendor == ApiVendor::Sase)
        {
            if (subtype == "ztna")
                endpoint.subtype = ApiSubtype::Ztna;
            else if (subtype == "scm")
                endpoint.subtype = ApiSubtype::Scm;
            else if (subtype == "pab")
                endpoint.subtype = ApiSubtype::Pab;
            else
            {
                LOG_WARN("API endpoint ignored: SASE subtype is not supported yet (name={}, subtype={})", endpoint.name,
                         subtype);
                continue;
            }

            endpoint.host = e.value("host", std::string());
            readNameValuePairs(e, "headers", endpoint.headers);

            if (endpoint.host.empty())
            {
                LOG_WARN("API endpoint ignored: SASE endpoint has no host (name={})", endpoint.name);
                continue;
            }
        }
        else
        {
            const bool xml = subtype.empty() ? endpoint.path.rfind("/restapi/", 0) != 0 : subtype == "xml";
            endpoint.subtype = xml ? ApiSubtype::Xml : ApiSubtype::Rest;
        }

        if (endpoint.oid.empty())
        {
            LOG_WARN("API endpoint ignored: config entry has no oid (name={})", endpoint.name);
            continue;
        }

        if (endpoint.path.empty() || endpoint.path.front() != '/')
        {
            LOG_WARN("API endpoint ignored: path is invalid (name={}, path={})", endpoint.name, endpoint.path);
            continue;
        }

        m_endpoints.push_back(std::move(endpoint));
    }
}

void ApiService::loadConnectors(const nlohmann::json& cfg)
{
    const auto it = cfg.find("connectors");
    if (it == cfg.end() || !it->is_array())
        return;

    for (const auto& c : *it)
    {
        if (!c.is_object())
            continue;

        ApiConnector connector;
        connector.oid = c.value("oid", c.value("uuid", std::string()));
        connector.name = c.value("name", std::string());
        connector.objectOid = c.value("object", std::string());
        connector.authProfileOid = c.value("auth_profile", std::string());
        if (c.contains("endpoint") || c.contains("params"))
        {
            LOG_WARN("Connector ignored: it still uses the legacy single-endpoint shape — rebuild it with a list of "
                     "collected endpoints (name={})",
                     connector.name);
            continue;
        }

        const auto items = c.find("items");
        if (items != c.end() && items->is_array())
        {
            for (const auto& i : *items)
            {
                if (!i.is_object())
                    continue;

                ApiCollectionItem item;
                item.endpointOid = i.value("endpoint", std::string());
                item.pollIntervalSec = i.value("poll_interval_sec", std::int64_t{60});
                item.enabled = i.value("enabled", true);

                if (item.endpointOid.empty())
                {
                    LOG_WARN("Connector collection item ignored: no endpoint selected (connector={})", connector.name);
                    continue;
                }

                if (item.pollIntervalSec < 1)
                {
                    LOG_WARN("Connector collection interval is not positive; using 60s (connector={}, endpoint={})",
                             connector.name, item.endpointOid);
                    item.pollIntervalSec = 60;
                }

                connector.items.push_back(std::move(item));
            }
        }

        if (connector.oid.empty() || connector.objectOid.empty() || connector.authProfileOid.empty())
        {
            LOG_WARN("Connector ignored: oid, object or auth profile is missing (name={})", connector.name);
            continue;
        }

        if (!findProfile(connector.authProfileOid))
        {
            LOG_WARN("Connector ignored: auth profile does not exist (name={}, auth_profile={})", connector.name,
                     connector.authProfileOid);
        }

        if (connector.items.empty())
        {
            LOG_WARN("Connector collects nothing: no endpoints listed (name={})", connector.name);
        }

        for (const auto& item : connector.items)
        {
            if (!findEndpoint(item.endpointOid))
            {
                LOG_WARN("Connector collection item ignored: endpoint does not exist (connector={}, endpoint={})",
                         connector.name, item.endpointOid);
            }
        }

        m_connectors.push_back(std::move(connector));
    }
}

void ApiService::start()
{
    m_profiles.clear();
    m_endpoints.clear();
    m_connectors.clear();

    const auto& cfg = apiConfig();

    loadProfiles(cfg);
    loadEndpoints(cfg);
    loadConnectors(cfg);

    LOG_INFO("API service config loaded (auth_profiles={}, endpoints={}, connectors={})", m_profiles.size(),
             m_endpoints.size(), m_connectors.size());
}

const std::vector<AuthProfile>& ApiService::profiles() const
{
    return m_profiles;
}

const AuthProfile* ApiService::findProfile(const std::string& oid) const
{
    for (const auto& p : m_profiles)
    {
        if (p.oid == oid)
            return &p;
    }
    return nullptr;
}

const std::vector<ApiEndpoint>& ApiService::endpoints() const
{
    return m_endpoints;
}

const ApiEndpoint* ApiService::findEndpoint(const std::string& oid) const
{
    for (const auto& e : m_endpoints)
    {
        if (e.oid == oid)
            return &e;
    }
    return nullptr;
}

const std::vector<ApiConnector>& ApiService::connectors() const
{
    return m_connectors;
}

void ApiService::handleEvent(CollectordServiceManager& serviceManager, const ApiEvent& event)
{
    route(serviceManager, event);
}

void ApiService::handleAction(CollectordServiceManager& serviceManager, const ApiAction& action)
{
    switch (action.type())
    {
    case ApiActionType::RequestKeys:
        requestKeys(serviceManager);
        break;

    default:
        LOG_DEBUG("API action ignored: unhandled type (type={})", static_cast<std::uint32_t>(action.type()));
        break;
    }
}

void ApiService::route(CollectordServiceManager& sm, const ApiEvent& event)
{
    std::uint32_t seqNo = 0;
    json input;

    switch (event.type())
    {
    case ApiEventType::RunKeygenTest:
        if (decodeTest(event, seqNo, input))
            m_credentialController.runKeygenTest(*this, sm, seqNo, input);
        break;

    case ApiEventType::RunEndpointTest:
        if (decodeTest(event, seqNo, input))
        {
            if (input.value("device_type", std::string("ngfw")) == "sase")
                m_saseController.runEndpointTest(*this, sm, seqNo, input);
            else
                m_ngfwController.runEndpointTest(*this, sm, seqNo, input);
        }
        break;

    case ApiEventType::RunSaseTest:
        if (decodeTest(event, seqNo, input))
            m_statusController.runSaseTest(*this, sm, seqNo, input);
        break;

    case ApiEventType::RunTlsProbe:
        if (decodeTest(event, seqNo, input))
            m_credentialController.runTlsProbe(sm, seqNo, input);
        break;

    case ApiEventType::StoreSaseKey:
        if (decodeTest(event, seqNo, input))
            m_statusController.storeApiKey(*this, sm, seqNo, input);
        break;

    case ApiEventType::StoreCredential:
        if (decodeTest(event, seqNo, input))
            m_credentialController.storeCredential(*this, sm, seqNo, input);
        break;

    case ApiEventType::RefreshAiModels:
        if (decodeTest(event, seqNo, input))
            m_aiModelController.refresh(sm, seqNo, input);
        break;

    case ApiEventType::ReceiveAiKeyState:
        if (decodeTest(event, seqNo, input))
            m_aiModelController.receiveKey(sm, seqNo, input);
        break;

    case ApiEventType::RunSaseCall:
        if (decodeTest(event, seqNo, input))
            m_saseController.runCall(*this, sm, seqNo, input);
        break;

    case ApiEventType::RunCollectionNow:
        if (decodeTest(event, seqNo, input))
            m_connectorController.runNow(input.value("connector", std::string()),
                                         input.value("endpoint", std::string()));
        break;

    case ApiEventType::ReceiveKeyState:
        handleKeyState(sm, event);
        break;

    case ApiEventType::Setup:
        handleSetup(sm, event);
        break;

    case ApiEventType::RunPeriodic:
        handleRunPeriodic(sm, event);
        break;

    default:
        LOG_DEBUG("API event ignored: no route for type (type={})", static_cast<std::uint32_t>(event.type()));
        break;
    }
}

std::unique_ptr<CollectordEvent> ApiService::schedule(std::chrono::steady_clock::time_point now)
{
    using namespace std::chrono;

    if (!m_setupDone)
    {
        m_setupDone = true;
        return m_eventFactory->create(CollectordEventDomain::Api,
                                      static_cast<std::uint32_t>(ApiEventType::Setup));
    }

    if (m_lastPeriodicAt.time_since_epoch().count() == 0 || now - m_lastPeriodicAt >= seconds(1))
    {
        m_lastPeriodicAt = now;
        return m_eventFactory->create(CollectordEventDomain::Api,
                                      static_cast<std::uint32_t>(ApiEventType::RunPeriodic));
    }

    return nullptr;
}

bool ApiService::decodeTest(const ApiEvent& event, std::uint32_t& seqNo, json& input) const
{
    const pz::ipc::IpcMessage* msg = event.message();
    if (!msg || msg->getPayload().empty())
    {
        LOG_WARN("Connector test dropped: request carries no payload");
        return false;
    }
    seqNo = msg->getSeqNo();
    const auto& pl = msg->getPayload();
    try
    {
        input = json::parse(std::string(reinterpret_cast<const char*>(pl.data()), pl.size()));
        return true;
    }
    catch (const std::exception& e)
    {
        LOG_WARN("Connector test dropped: payload is not valid JSON (error={})", e.what());
        return false;
    }
}

void ApiService::handleKeyState(CollectordServiceManager& sm, const ApiEvent& event)
{
    (void)sm;
    const pz::ipc::IpcMessage* msg = event.message();
    if (!msg || msg->getPayload().empty())
    {
        LOG_WARN("API credential state dropped: response carries no payload");
        return;
    }
    const auto& body = msg->getPayload();
    try
    {
        cacheKeys(json::parse(std::string(reinterpret_cast<const char*>(body.data()), body.size())));
    }
    catch (const std::exception& e)
    {
        LOG_WARN("API credential state dropped: payload is not valid JSON (error={})", e.what());
    }
}

void ApiService::handleSetup(CollectordServiceManager& sm, const ApiEvent& event)
{
    (void)event;
    sm.postAction(std::make_unique<ApiAction>(ApiActionType::RequestKeys));
    m_connectorController.start(sm, *this);
}

void ApiService::handleRunPeriodic(CollectordServiceManager& sm, const ApiEvent& event)
{
    (void)event;
    const auto now = std::chrono::steady_clock::now();
    m_statusController.tick(now, *this, sm);
    autoRefreshTick(sm, now);
}

void ApiService::requestKeys(CollectordServiceManager& serviceManager)
{
    LOG_DEBUG("API credentials requested from engined");
    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Collectord);
    msg->setDst(pz::ipc::IpcDaemon::Engined);
    msg->setCmd(pz::ipc::IpcCmd::ApiCredentialStateRequest);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));

    serviceManager.txRouter().handleIpcMessage(std::move(msg));
}

void ApiService::cacheKeys(const json& payload)
{
    const auto keys = payload.value("keys", json::array());
    if (!keys.is_array())
        return;

    std::unordered_map<std::string, std::string> opened;
    std::unordered_map<std::string, IssuedCredential> creds;
    std::size_t failed = 0;

    for (const auto& k : keys)
    {
        if (!k.is_object())
            continue;

        const std::string oid = k.value("oid", std::string());
        if (oid.empty())
            continue;

        const std::string sealed = k.value("key_enc", std::string());
        if (!sealed.empty())
        {
            if (auto plain = pz::util::secret::decrypt(sealed))
                opened.emplace(oid, *plain);
            else
                ++failed;
        }

        const std::string idEnc = k.value("id_enc", std::string());
        const std::string pwEnc = k.value("pw_enc", std::string());
        if (!idEnc.empty() && !pwEnc.empty())
        {
            auto id = pz::util::secret::decrypt(idEnc);
            auto pw = pz::util::secret::decrypt(pwEnc);
            if (id && pw)
                creds.emplace(oid, IssuedCredential{*id, *pw});
        }
    }

    m_issuedKeys = std::move(opened);
    m_credentials = std::move(creds);

    if (failed)
    {
        LOG_WARN("API credentials partly unreadable: {} could not be decrypted — credentials.key may have changed; "
                 "re-run key generation for those auth profiles (usable={})",
                 failed, m_issuedKeys.size());
    }
    else
    {
        LOG_DEBUG("API credentials loaded from engined (usable={})", m_issuedKeys.size());
    }
}

const std::string& ApiService::issuedKey(const std::string& authProfileOid) const
{
    static const std::string kNone;
    const auto it = m_issuedKeys.find(authProfileOid);
    return it == m_issuedKeys.end() ? kNone : it->second;
}

void ApiService::rememberIssuedKey(const std::string& authProfileOid, std::string key)
{
    m_issuedKeys[authProfileOid] = std::move(key);
}

const IssuedCredential* ApiService::credentialFor(const std::string& oid) const
{
    const auto it = m_credentials.find(oid);
    return it == m_credentials.end() ? nullptr : &it->second;
}

void ApiService::rememberCredential(const std::string& oid, std::string id, std::string pw)
{
    m_credentials[oid] = IssuedCredential{std::move(id), std::move(pw)};
}

void ApiService::autoRefreshTick(CollectordServiceManager& sm, std::chrono::steady_clock::time_point now)
{
    using namespace std::chrono;

    const auto& site = pz::config::Config::section(pz::config::scope::kPretzel, "site");
    json devices = json::array();
    for (const char* key : {"ngfw_devices", "sase_devices"})
    {
        const std::string dt = std::string(key) == "sase_devices" ? "sase" : "ngfw";
        for (auto d : site.value(key, json::array()))
        {
            if (d.is_object())
                d["device_type"] = dt;
            devices.push_back(std::move(d));
        }
    }

    for (const auto& p : m_profiles)
    {
        if (p.refreshMode != "auto")
            continue;

        const auto interval = minutes(p.refreshIntervalMin > 0 ? p.refreshIntervalMin : 60);
        const auto it = m_lastRefresh.find(p.oid);
        if (it != m_lastRefresh.end() && now - it->second < interval)
            continue;

        const IssuedCredential* cred = credentialFor(p.oid);
        if (!cred)
            continue;

        std::string target, deviceType = "ngfw", fingerprint;
        for (const auto& d : devices)
        {
            if (!d.is_object())
                continue;
            const std::string doid = d.value("oid", d.value("uuid", d.value("id", std::string())));
            if (doid == p.device)
            {
                target = d.value("target", std::string());
                deviceType = d.value("device_type", std::string()) == "sase" ? "sase" : "ngfw";
                fingerprint = d.value("fingerprint", std::string());
                break;
            }
        }
        if (target.empty())
        {
            m_lastRefresh[p.oid] = now;
            continue;
        }

        m_lastRefresh[p.oid] = now;

        const json input = {
            {"oid", p.oid},
            {"mode", "keygen"},
            {"device_type", deviceType},
            {"target", target},
            {"fingerprint", fingerprint},
            {"endpoint", p.endpoint},
            {"secrets", {{"username", cred->id}, {"password", cred->pw}}},
        };

        LOG_DEBUG("Credential auto-refresh: re-issuing (oid={}, type={}, interval_min={})", p.oid, deviceType,
                  p.refreshIntervalMin);
        m_credentialController.runKeygenTest(*this, sm, 0, input);
    }
}

}
