#include "service/web/controller/CollectionController.h"

#include "service/web/WebUtil.h"

#include "config/Config.h"
#include "db/Database.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "service/MgmtdServiceManager.h"
#include "http/HttpMessage.h"
#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <map>
#include <set>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace pz::mgmtd
{

using json = nlohmann::json;

namespace
{
bool allDigits(const std::string& s)
{
    if (s.empty())
        return false;
    for (char c : s)
    {
        if (!std::isdigit(static_cast<unsigned char>(c)))
            return false;
    }
    return true;
}

constexpr const char* kTs = "YYYY-MM-DD\"T\"HH24:MI:SSOF";

constexpr int kDefaultWindowHours = 24;
constexpr int kMaxWindowHours = 24 * 14;

constexpr int kSparkPoints = 20;

int intParam(const std::string& target, const char* key, int fallback, int lo, int hi)
{
    const auto s = queryParam(target, key);
    if (s.empty())
        return fallback;
    try
    {
        return std::clamp(std::stoi(s), lo, hi);
    }
    catch (...)
    {
        return fallback;
    }
}

std::string streamKey(const std::string& connector, const std::string& endpoint)
{
    return connector + '\x1f' + endpoint;
}

json numOrNull(const std::string& s)
{
    if (s.empty())
        return nullptr;
    try
    {
        return json(std::stoll(s));
    }
    catch (...)
    {
        return nullptr;
    }
}

std::string endpointDisplayPath(const json& ep)
{
    std::string path = ep.value("path", std::string());
    if (ep.value("device_type", std::string("ngfw")) == "sase")
    {
        const std::string host = ep.value("host", std::string());
        if (!host.empty())
            path = "https://" + host + path;
    }

    const auto params = ep.value("params", json::array());
    if (!params.is_array() || params.empty())
        return path;

    std::string qs;
    for (const auto& p : params)
    {
        if (!p.is_object())
            continue;
        const std::string name = p.value("name", std::string());
        if (name.empty())
            continue;
        qs += (qs.empty() ? "?" : "&");
        qs += name + "=" + p.value("value", std::string());
    }
    return path + qs;
}

std::string endpointKind(const json& ep)
{
    const bool sase = ep.value("device_type", std::string("ngfw")) == "sase";
    return ep.value("subtype", sase ? ep.value("product", std::string("ztna"))
                                    : ep.value("api_type", std::string()));
}

}

void CollectionController::overview(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                    pz::http::HttpResponse& resp)
{
    (void)sm;

    const int windowHours = intParam(req.target, "window", kDefaultWindowHours, 1, kMaxWindowHours);
    const std::string windowArg = std::to_string(windowHours);

    const std::string siteOid = queryParam(req.target, "site");
    const bool allSites = (siteOid == "all");

    json out;
    out["window_hours"] = windowHours;
    out["site"] = siteOid;
    out["scoped"] = !siteOid.empty();
    out["spark_points"] = kSparkPoints;
    out["sites"] = json::array();
    out["streams"] = json::array();
    out["orphan_streams"] = 0;

    try
    {
        auto& db = pz::db::Database::instance();

        const auto& site = pz::config::Config::section(pz::config::scope::kPretzel, "site");
        const auto& api = pz::config::Config::section(pz::config::scope::kPretzel, "connector");

        std::unordered_map<std::string, std::string> siteName;
        for (const auto& s : site.value("sites", json::array()))
        {
            if (!s.is_object())
                continue;
            const std::string oid = s.value("oid", std::string());
            if (oid.empty())
                continue;
            siteName[oid] = s.value("name", std::string());
            out["sites"].push_back({{"oid", oid}, {"name", s.value("name", std::string())}});
        }

        struct Device
        {
            std::string name, target, site, type;
        };
        std::unordered_map<std::string, Device> devices;
        for (const auto& [key, type] : {std::pair{"ngfw_devices", "ngfw"}, std::pair{"sase_devices", "sase"}})
            for (const auto& d : site.value(key, json::array()))
            {
                if (!d.is_object())
                    continue;
                const std::string oid = d.value("oid", std::string());
                if (!oid.empty())
                    devices[oid] = Device{d.value("name", std::string()), d.value("target", std::string()),
                                          d.value("site", std::string()), type};
            }

        std::unordered_map<std::string, json> endpoints;
        for (const auto& e : api.value("endpoints", json::array()))
        {
            if (!e.is_object())
                continue;
            const std::string oid = e.value("oid", std::string());
            if (!oid.empty())
                endpoints[oid] = e;
        }

        std::unordered_map<std::string, std::string> credentialName;
        for (const auto& c : api.value("api_credentials", json::array()))
        {
            if (!c.is_object())
                continue;
            const std::string oid = c.value("oid", std::string());
            if (!oid.empty())
                credentialName[oid] = c.value("name", std::string());
        }

        struct Last
        {
            std::string oid, at, status, latency, bytes, error;
            bool ok{false};
            bool truncated{false};
            bool bodyAged{false};
        };
        std::unordered_map<std::string, Last> last;
        for (const auto& r : db.queryRows(
                 std::string("SELECT DISTINCT ON (connector_oid, endpoint_oid) connector_oid, endpoint_oid, "
                             "oid::text, to_char(collected_at, '")
                 + kTs
                 + "'), ok::int, COALESCE(http_status::text,''), COALESCE(latency_ms::text,''), "
                   "COALESCE(bytes::text,''), truncated::int, COALESCE(error,''), body_aged::int "
                   "FROM api_collection ORDER BY connector_oid, endpoint_oid, collected_at DESC"))
        {
            if (r.size() < 11)
                continue;
            Last l;
            l.oid = r[2];
            l.at = r[3];
            l.ok = (r[4] == "1");
            l.status = r[5];
            l.latency = r[6];
            l.bytes = r[7];
            l.truncated = (r[8] == "1");
            l.error = r[9];
            l.bodyAged = (r[10] == "1");
            last[streamKey(r[0], r[1])] = std::move(l);
        }

        struct Window
        {
            std::string total, ok, p50, max, avgBytes, first, lastAt;
        };
        std::unordered_map<std::string, Window> window;
        for (const auto& r : db.queryRows(
                 std::string("SELECT connector_oid, endpoint_oid, count(*)::text, "
                             "count(*) FILTER (WHERE ok)::text, "
                             "COALESCE(percentile_disc(0.5) WITHIN GROUP (ORDER BY latency_ms)::text,''), "
                             "COALESCE(max(latency_ms)::text,''), COALESCE(round(avg(bytes))::text,''), "
                             "to_char(min(collected_at), '")
                 + kTs + "'), to_char(max(collected_at), '" + kTs
                 + "') FROM api_collection WHERE collected_at > now() - ($1 || ' hours')::interval "
                   "GROUP BY connector_oid, endpoint_oid",
                 {windowArg}))
        {
            if (r.size() < 9)
                continue;
            window[streamKey(r[0], r[1])] = Window{r[2], r[3], r[4], r[5], r[6], r[7], r[8]};
        }

        std::string connectors = "{", endpointsArr = "{";
        const auto quoted = [](const std::string& v) {
            std::string q = "\"";
            for (const char c : v)
            {
                if (c == '"' || c == '\\')
                    q += '\\';
                q += c;
            }
            return q + '"';
        };
        for (const auto& entry : last)
        {
            const std::string& key = entry.first;
            const auto cut = key.find('\x1f');
            if (cut == std::string::npos)
                continue;
            if (connectors.size() > 1)
            {
                connectors += ',';
                endpointsArr += ',';
            }
            connectors += quoted(key.substr(0, cut));
            endpointsArr += quoted(key.substr(cut + 1));
        }
        connectors += '}';
        endpointsArr += '}';

        std::unordered_map<std::string, json> spark;
        for (const auto& r : db.queryRows(
                 std::string("SELECT s.c, s.e, to_char(x.collected_at, '") + kTs
                     + "'), x.ok::int, COALESCE(x.latency_ms::text,'') "
                       "FROM unnest($2::text[], $3::text[]) AS s(c, e) "
                       "CROSS JOIN LATERAL ("
                       "  SELECT collected_at, ok, latency_ms FROM api_collection "
                       "  WHERE connector_oid = s.c AND endpoint_oid = s.e "
                       "  ORDER BY collected_at DESC LIMIT $1::int"
                       ") x "
                       "ORDER BY s.c, s.e, x.collected_at",
                 {std::to_string(kSparkPoints), connectors, endpointsArr}))
        {
            if (r.size() < 5)
                continue;
            auto& arr = spark[streamKey(r[0], r[1])];
            if (!arr.is_array())
                arr = json::array();
            arr.push_back({{"at", r[2]}, {"ok", r[3] == "1"}, {"latency_ms", numOrNull(r[4])}});
        }

        std::vector<std::string> declared;
        for (const auto& c : (siteOid.empty() ? json::array() : api.value("connectors", json::array())))
        {
            if (!c.is_object())
                continue;
            const std::string connectorOid = c.value("oid", c.value("uuid", std::string()));
            if (connectorOid.empty())
                continue;

            const std::string deviceOid = c.value("object", std::string());
            const std::string credOid = c.value("auth_profile", std::string());
            const auto dev = devices.find(deviceOid);

            const bool inScope = allSites || (dev != devices.end() && dev->second.site == siteOid);

            std::string configError;
            if (c.contains("endpoint") || c.contains("params"))
                configError = "connector still has the pre-policy single-endpoint shape — rebuild it";
            else if (credOid.empty())
                configError = "no API credential bound — collectord will not run this connector";
            else if (dev == devices.end())
                configError = "bound device no longer exists";

            for (const auto& i : c.value("items", json::array()))
            {
                if (!i.is_object())
                    continue;
                const std::string endpointOid = i.value("endpoint", std::string());
                if (endpointOid.empty())
                    continue;

                const auto ep = endpoints.find(endpointOid);
                const std::string key = streamKey(connectorOid, endpointOid);
                declared.push_back(key);
                if (!inScope)
                    continue;

                json s;
                s["key"] = key;
                s["connector_oid"] = connectorOid;
                s["connector_name"] = c.value("name", std::string());
                s["endpoint_oid"] = endpointOid;
                s["endpoint_name"] = ep != endpoints.end() ? ep->second.value("name", std::string()) : std::string();
                s["endpoint_path"] = ep != endpoints.end() ? endpointDisplayPath(ep->second) : std::string();
                s["api_type"] = ep != endpoints.end() ? endpointKind(ep->second) : std::string();
                s["device_type"] = ep != endpoints.end()
                                       ? ep->second.value("device_type", std::string("ngfw"))
                                       : std::string();
                s["device_oid"] = deviceOid;
                s["device_name"] = dev != devices.end() ? dev->second.name : std::string();
                s["device_target"] = dev != devices.end() ? dev->second.target : std::string();
                s["device_type"] = dev != devices.end() ? dev->second.type : std::string();
                s["site_oid"] = dev != devices.end() ? dev->second.site : std::string();
                s["site_name"] = (dev != devices.end() && siteName.count(dev->second.site))
                                     ? siteName[dev->second.site]
                                     : std::string();
                s["credential_oid"] = credOid;
                s["credential_name"] = credentialName.count(credOid) ? credentialName[credOid] : std::string();
                s["interval_sec"] = i.value("poll_interval_sec", 60);
                s["enabled"] = i.value("enabled", true);
                s["orphan"] = false;
                if (!configError.empty())
                    s["config_error"] = configError;
                if (ep == endpoints.end())
                    s["config_error"] = "the endpoint this item points at no longer exists";

                const auto l = last.find(key);
                if (l == last.end())
                {
                    s["last"] = nullptr;
                }
                else
                {
                    s["last"] = {{"oid", l->second.oid},
                                 {"at", l->second.at},
                                 {"ok", l->second.ok},
                                 {"http_status", numOrNull(l->second.status)},
                                 {"latency_ms", numOrNull(l->second.latency)},
                                 {"bytes", numOrNull(l->second.bytes)},
                                 {"truncated", l->second.truncated},
                                 {"body_aged", l->second.bodyAged},
                                 {"error", l->second.error}};
                }

                const auto w = window.find(key);
                if (w == window.end())
                {
                    s["window"] = {{"total", 0}, {"ok", 0}};
                }
                else
                {
                    s["window"] = {{"total", numOrNull(w->second.total)},
                                   {"ok", numOrNull(w->second.ok)},
                                   {"p50_latency_ms", numOrNull(w->second.p50)},
                                   {"max_latency_ms", numOrNull(w->second.max)},
                                   {"avg_bytes", numOrNull(w->second.avgBytes)},
                                   {"first_at", w->second.first},
                                   {"last_at", w->second.lastAt}};
                }

                const auto sp = spark.find(key);
                s["spark"] = sp == spark.end() ? json::array() : sp->second;

                out["streams"].push_back(std::move(s));
            }
        }

        for (const auto& kv : last)
            if (std::find(declared.begin(), declared.end(), kv.first) == declared.end())
                out["orphan_streams"] = out["orphan_streams"].get<int>() + 1;
    }
    catch (const std::exception& e)
    {
        static pz::util::LogThrottle s_queryThrottle{std::chrono::seconds(60)};
        if (s_queryThrottle.allow())
            LOG_ERROR("Collection overview query failed; request answered with an error (error={}, suppressed={})",
                      e.what(), s_queryThrottle.suppressed());
        return fill(resp, 500, json{{"error", "collection overview unavailable"}}.dump());
    }

    fill(resp, 200, out.dump());
}

void CollectionController::samples(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                   pz::http::HttpResponse& resp)
{
    (void)sm;

    const std::string connector = queryParam(req.target, "connector");
    const std::string endpoint = queryParam(req.target, "endpoint");
    const std::string status = queryParam(req.target, "status");
    const std::string before = queryParam(req.target, "before");
    const int limit = intParam(req.target, "limit", 50, 1, 200);

    if (!status.empty() && status != "ok" && status != "fail")
        return fill(resp, 400, json{{"error", "status must be ok or fail"}}.dump());

    json body;
    body["rows"] = json::array();
    body["next_cursor"] = nullptr;

    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            std::string("SELECT oid::text, connector_oid, endpoint_oid, to_char(collected_at, '") + kTs
                + "'), ok::int, COALESCE(http_status::text,''), COALESCE(latency_ms::text,''), "
                  "COALESCE(bytes::text,''), truncated::int, COALESCE(error,''), "
                  "(body IS NOT NULL)::int, body_aged::int "
                  "FROM api_collection "
                  "WHERE ($1 = '' OR connector_oid = $1) "
                  "AND ($2 = '' OR endpoint_oid = $2) "
                  "AND ($3 = '' OR ok = ($3 = 'ok')) "
                  "AND ($4 = '' OR oid < NULLIF($4,'')::bigint) "
                  "ORDER BY oid DESC LIMIT $5::int",
            {connector, endpoint, status, before, std::to_string(limit)});

        for (const auto& r : rows)
        {
            if (r.size() < 12)
                continue;
            body["rows"].push_back({{"oid", r[0]},
                                    {"connector_oid", r[1]},
                                    {"endpoint_oid", r[2]},
                                    {"at", r[3]},
                                    {"ok", r[4] == "1"},
                                    {"http_status", numOrNull(r[5])},
                                    {"latency_ms", numOrNull(r[6])},
                                    {"bytes", numOrNull(r[7])},
                                    {"truncated", r[8] == "1"},
                                    {"error", r[9]},
                                    {"has_body", r[10] == "1"},
                                    {"body_aged", r[11] == "1"}});
        }

        if (!rows.empty() && static_cast<int>(rows.size()) == limit)
            body["next_cursor"] = rows.back()[0];
    }
    catch (const std::exception& e)
    {
        static pz::util::LogThrottle s_queryThrottle{std::chrono::seconds(60)};
        if (s_queryThrottle.allow())
            LOG_ERROR("Collection samples query failed; request answered with an error (error={}, suppressed={})",
                      e.what(), s_queryThrottle.suppressed());
        return fill(resp, 500, json{{"error", "samples unavailable"}}.dump());
    }

    fill(resp, 200, body.dump());
}

void CollectionController::sample(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                  pz::http::HttpResponse& resp)
{
    (void)sm;

    const std::string oid = queryParam(req.target, "oid");
    if (!allDigits(oid))
        return fill(resp, 400, json{{"error", "oid required"}}.dump());

    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            std::string("SELECT oid::text, connector_oid, endpoint_oid, to_char(collected_at, '") + kTs
                + "'), ok::int, COALESCE(http_status::text,''), COALESCE(latency_ms::text,''), "
                  "COALESCE(bytes::text,''), truncated::int, COALESCE(error,''), COALESCE(body,''), "
                  "(body IS NOT NULL)::int, body_aged::int "
                  "FROM api_collection WHERE oid = $1::bigint",
            {oid});

        if (rows.empty() || rows[0].size() < 13)
            return fill(resp, 404, json{{"error", "no such sample"}}.dump());

        const auto& r = rows[0];
        json out = {{"oid", r[0]},
                    {"connector_oid", r[1]},
                    {"endpoint_oid", r[2]},
                    {"at", r[3]},
                    {"ok", r[4] == "1"},
                    {"http_status", numOrNull(r[5])},
                    {"latency_ms", numOrNull(r[6])},
                    {"bytes", numOrNull(r[7])},
                    {"truncated", r[8] == "1"},
                    {"error", r[9]},
                    {"has_body", r[11] == "1"},
                    {"body_aged", r[12] == "1"}};
        out["body"] = (r[11] == "1") ? json(r[10]) : json(nullptr);

        fill(resp, 200, out.dump());
    }
    catch (const std::exception& e)
    {
        static pz::util::LogThrottle s_queryThrottle{std::chrono::seconds(60)};
        if (s_queryThrottle.allow())
            LOG_ERROR("Collection sample query failed; request answered with an error (error={}, suppressed={})",
                      e.what(), s_queryThrottle.suppressed());
        fill(resp, 500, json{{"error", "sample unavailable"}}.dump());
    }
}


void CollectionController::runNow(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                  pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    const std::string connector = input.value("connector", std::string());
    const std::string endpoint = input.value("endpoint", std::string());
    if (connector.empty() || endpoint.empty())
        return fill(resp, 400, json{{"error", "connector and endpoint are both required"}}.dump());

    json payload;
    payload["connector"] = connector;
    payload["endpoint"] = endpoint;
    const std::string body = payload.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Mgmtd);
    msg->setDst(pz::ipc::IpcDaemon::Collectord);
    msg->setCmd(pz::ipc::IpcCmd::ApiCollectionRunNow);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(body.begin(), body.end()));

    sm.txRouter().handleIpcMessage(std::move(msg));

    LOG_DEBUG("Collection run-now forwarded to collectord (connector={}, endpoint={})", connector, endpoint);
    fill(resp, 202, json{{"status", "requested"}}.dump());
}


void CollectionController::endpointStatus(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                          pz::http::HttpResponse& resp)
{
    (void)sm;
    (void)req;

    json body;
    body["rows"] = json::array();

    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            std::string("SELECT DISTINCT ON (endpoint_oid) endpoint_oid, ok::int, "
                        "COALESCE(http_status::text,''), to_char(collected_at, '")
                + kTs + "') FROM api_collection ORDER BY endpoint_oid, collected_at DESC");

        for (const auto& r : rows)
        {
            if (r.size() < 4)
                continue;
            body["rows"].push_back({{"endpoint_oid", r[0]},
                                    {"ok", r[1] == "1"},
                                    {"http_status", numOrNull(r[2])},
                                    {"at", r[3]}});
        }
    }
    catch (const std::exception& e)
    {
        static pz::util::LogThrottle s_queryThrottle{std::chrono::seconds(60)};
        if (s_queryThrottle.allow())
            LOG_ERROR("Endpoint status query failed; request answered with an error (error={}, suppressed={})",
                      e.what(), s_queryThrottle.suppressed());
        return fill(resp, 500, json{{"error", "endpoint status unavailable"}}.dump());
    }

    fill(resp, 200, body.dump());
}

}
