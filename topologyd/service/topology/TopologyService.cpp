#include "service/topology/TopologyService.h"

#include "service/TopologydServiceManager.h"
#include "service/topology/NgfwEstate.h"
#include "service/topology/NgfwModel.h"
#include "service/topology/NgfwOps.h"
#include "service/topology/NgfwPaths.h"
#include "router/TopologydTxRouter.h"

#include "config/Config.h"
#include "db/Database.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <algorithm>
#include <cstdlib>
#include <map>
#include <set>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace pz::topologyd
{

using json = nlohmann::json;

namespace
{
void ageLane(nlohmann::json& lane, const std::string& at)
{
    const std::string current = lane["collected_at"].get<std::string>();
    if (current.empty() || (!at.empty() && at < current))
        lane["collected_at"] = at;
}

constexpr const char* kTs = "YYYY-MM-DD\"T\"HH24:MI:SSOF";

enum class Role
{
    None,
    ZtnaGroups,
    ZtnaConnectors,
    SaseServiceConns,
    SaseIpsec,
    SaseIke,
    NgfwInterfaces,
    NgfwTunnels,
    NgfwIke,
    NgfwTunnelIfs,
    NgfwGpPortals,
    NgfwGpGateways,
    NgfwNat,
    NgfwPbf,
    NgfwSecurity,
    NgfwAddresses,
};

bool contains(const std::string& hay, const char* needle)
{
    std::string h;
    h.reserve(hay.size());
    for (char c : hay)
        h += static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    std::string n;
    for (const char* p = needle; *p; ++p)
        n += static_cast<char>(std::tolower(static_cast<unsigned char>(*p)));
    return h.find(n) != std::string::npos;
}

Role roleOf(const json& ep)
{
    const std::string deviceType = ep.value("device_type", std::string("ngfw"));

    if (deviceType == "sase")
    {
        const std::string path = ep.value("path", std::string());
        if (contains(path, "service-connections"))
            return Role::SaseServiceConns;
        if (contains(path, "ike-gateways"))
            return Role::SaseIke;
        if (contains(path, "ipsec-tunnels"))
            return Role::SaseIpsec;
        if (contains(path, "connector-groups"))
            return Role::ZtnaGroups;
        if (contains(path, "/connectors"))
            return Role::ZtnaConnectors;
        return Role::None;
    }

    const std::string path = pz::topologyd::ngfw::resourcePath(ep);

    if (contains(path, "GlobalProtectPortals"))
        return Role::NgfwGpPortals;
    if (contains(path, "GlobalProtectGateways"))
        return Role::NgfwGpGateways;
    if (contains(path, "IKEGateway") || contains(path, "ike-gateway"))
        return Role::NgfwIke;
    if (contains(path, "NatRules"))
        return Role::NgfwNat;
    if (contains(path, "PolicyBasedForwardingRules"))
        return Role::NgfwPbf;
    if (contains(path, "SecurityRules"))
        return Role::NgfwSecurity;
    if (contains(path, "Objects/Addresses"))
        return Role::NgfwAddresses;
    if (contains(path, "TunnelInterfaces"))
        return Role::NgfwTunnelIfs;
    if (contains(path, "IPSecTunnels") || contains(path, "ipsec"))
        return Role::NgfwTunnels;
    if (contains(path, "EthernetInterfaces") || contains(path, "ethernet"))
        return Role::NgfwInterfaces;
    return Role::None;
}

json dataOf(const json& doc)
{
    if (doc.is_object() && doc.contains("data") && doc["data"].is_array())
        return doc["data"];
    return json::array();
}

std::string str(const json& o, const char* key)
{
    if (!o.is_object() || !o.contains(key) || o[key].is_null())
        return {};
    const auto& v = o[key];
    return v.is_string() ? v.get<std::string>() : v.dump();
}


}

namespace
{
Collected collect(const std::string& siteOid);
}

void TopologyService::handleEvent(TopologydServiceManager& serviceManager, const TopologyEvent& event)
{
    if (event.type() != TopologyEventType::ReceiveRequest)
        return;

    const pz::ipc::IpcMessage* msg = event.message();
    if (!msg)
    {
        LOG_WARN("Topology request dropped: event carries no message");
        return;
    }

    std::string siteOid;
    const auto& pl = msg->getPayload();
    if (!pl.empty())
    {
        try
        {
            siteOid = json::parse(std::string(reinterpret_cast<const char*>(pl.data()), pl.size()))
                          .value("site", std::string());
        }
        catch (const std::exception& e)
        {
            LOG_DEBUG("Topology request payload is not JSON; composing all sites (error={})", e.what());
        }
    }

    json model;
    try
    {
        model = compose(siteOid);
    }
    catch (const std::exception& e)
    {
        static pz::util::LogThrottle s_composeThrottle{std::chrono::seconds(60)};
        if (s_composeThrottle.allow())
            LOG_ERROR("Topology composition failed; request answered with an error (site={}, error={}, suppressed={})",
                      siteOid.empty() ? "all" : siteOid, e.what(), s_composeThrottle.suppressed());
        model = json::object();
        model["error"] = "composition failed";
    }

    reply(serviceManager, msg->getSeqNo(), model);
}

nlohmann::json TopologyService::compose(const std::string& siteOid)
{
    json out;
    json sources = json::object();

    out["site"] = siteOid;
    out["sites"] = json::array();

    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            std::string("SELECT to_char(now(), '") + kTs + "')");
        out["generated_at"] = (!rows.empty() && !rows[0].empty()) ? rows[0][0] : std::string();
    }
    catch (const std::exception&)
    {
        out["generated_at"] = "";
    }

    const auto& site = pz::config::Config::section(pz::config::scope::kPretzel, "site");
    for (const auto& s : site.value("sites", json::array()))
    {
        if (!s.is_object())
            continue;
        const std::string oid = s.value("oid", std::string());
        if (oid.empty())
            continue;
        out["sites"].push_back({{"oid", oid}, {"name", s.value("name", std::string())}});
    }

    const Collected collected = collect(siteOid);
    out["sase"] = composeSase(siteOid, collected, sources);
    out["ngfw"] = composeNgfw(siteOid, collected, sources);
    linkServiceConnections(out, sources);

    namespace nm = pz::topologyd::ngfw;
    nm::resolvePeers(out);
    nm::pairHa(out["ngfw"]["devices"]);
    nm::pairTunnels(out["ngfw"]);
    out["ngfw"]["shape"] = nm::shapeOf(out["ngfw"]);
    sources["ngfw_links"] = out["ngfw"]["links"].size();
    out["sources"] = std::move(sources);

    nm::fitWithin(out, pz::ipc::IPC_MAX_FRAME_SIZE - 4096);

    LOG_DEBUG("Topology composed (site={}, tenants={}, firewalls={})", siteOid.empty() ? "all" : siteOid,
              out["sase"]["tenants"].size(), out["ngfw"]["devices"].size());
    return out;
}

namespace
{
std::unordered_map<std::string, std::string> siteNames()
{
    std::unordered_map<std::string, std::string> out;
    for (const auto& s : pz::config::Config::section(pz::config::scope::kPretzel, "site").value("sites", json::array()))
    {
        if (!s.is_object())
            continue;
        const std::string oid = s.value("oid", std::string());
        if (!oid.empty())
            out[oid] = s.value("name", std::string());
    }
    return out;
}

bool isOurs(const json& endpoint)
{
    return roleOf(endpoint) != Role::None || pz::topologyd::ngfw::opOf(endpoint) != pz::topologyd::ngfw::Op::None;
}

std::unordered_map<std::string, std::vector<Stream>> streamsInScope(const std::string& siteOid)
{
    std::unordered_map<std::string, std::vector<Stream>> out;
    const auto& site = pz::config::Config::section(pz::config::scope::kPretzel, "site");
    for (const char* kind : {"ngfw_devices", "sase_devices"})
        for (const auto& d : site.value(kind, json::array()))
            if (d.is_object() && (siteOid.empty() || d.value("site", std::string()) == siteOid))
                out[d.value("oid", std::string())];

    const auto& api = pz::config::Config::section(pz::config::scope::kPretzel, "connector");
    std::unordered_map<std::string, json> endpoints;
    for (const auto& e : api.value("endpoints", json::array()))
        if (e.is_object() && isOurs(e))
            endpoints[e.value("oid", std::string())] = e;

    for (const auto& c : api.value("connectors", json::array()))
    {
        if (!c.is_object())
            continue;
        const auto device = out.find(c.value("object", std::string()));
        if (device == out.end())
            continue;
        const std::string connectorOid = c.value("oid", c.value("uuid", std::string()));
        for (const auto& i : c.value("items", json::array()))
        {
            if (!i.is_object() || i.value("enabled", true) == false)
                continue;
            const auto ep = endpoints.find(i.value("endpoint", std::string()));
            if (ep != endpoints.end())
                device->second.push_back({connectorOid, ep->first, ep->second, i.value("poll_interval_sec", 0L)});
        }
    }
    return out;
}

std::string arrayLiteral(const std::vector<std::string>& values)
{
    std::string out = "{";
    for (const auto& v : values)
    {
        out += out.size() > 1 ? ",\"" : "\"";
        for (const char c : v)
        {
            if (c == '"' || c == '\\')
                out += '\\';
            out += c;
        }
        out += '"';
    }
    return out + "}";
}

Collected collect(const std::string& siteOid)
{
    Collected out;
    out.streams = streamsInScope(siteOid);

    std::vector<std::string> connectors, endpoints;
    for (const auto& entry : out.streams)
        for (const auto& s : entry.second)
        {
            connectors.push_back(s.connectorOid);
            endpoints.push_back(s.endpointOid);
        }
    if (connectors.empty())
        return out;

    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            std::string("SELECT s.c, s.e, COALESCE(to_char(g.collected_at, '") + kTs +
                "'), ''), COALESCE(g.body, ''), COALESCE(EXTRACT(EPOCH FROM now() - g.collected_at)::bigint, -1), "
                "n.ok::int, COALESCE(n.error, ''), COALESCE(g.truncated, false)::int "
                "FROM unnest($1::text[], $2::text[]) AS s(c, e) "
                "JOIN LATERAL (SELECT ok, error FROM api_collection "
                "  WHERE connector_oid = s.c AND endpoint_oid = s.e "
                "  ORDER BY collected_at DESC LIMIT 1) n ON true "
                "LEFT JOIN LATERAL (SELECT collected_at, body, truncated FROM api_collection "
                "  WHERE connector_oid = s.c AND endpoint_oid = s.e AND ok AND body IS NOT NULL "
                "  ORDER BY collected_at DESC LIMIT 1) g ON true",
            {arrayLiteral(connectors), arrayLiteral(endpoints)});

        for (const auto& r : rows)
        {
            if (r.size() < 8)
                continue;
            CollectedSample s;
            s.at = r[2];
            s.body = r[3];
            s.ageSec = std::strtol(r[4].c_str(), nullptr, 10);
            s.ok = !s.body.empty();
            s.lastOk = (r[5] == "1");
            s.error = r[6];
            s.truncated = (r[7] == "1");
            if (s.truncated && !s.body.empty() && s.body.front() == '<')
                s.body = pz::topologyd::ngfw::wholeEntries(s.body);
            out.samples[r[0] + '\x1f' + r[1]] = std::move(s);
        }
    }
    catch (const std::exception& e)
    {
        static pz::util::LogThrottle s_samplesThrottle{std::chrono::seconds(60)};
        if (s_samplesThrottle.allow())
            LOG_WARN(
                "Topology composed without collection samples: api_collection read failed (error={}, suppressed={})",
                e.what(), s_samplesThrottle.suppressed());
    }
    return out;
}

bool isStale(const Stream& stream, const CollectedSample& sample)
{
    return stream.intervalSec > 0 && sample.ageSec > std::max(stream.intervalSec * 3, 600L);
}

const std::vector<Stream>& streamsOf(const Collected& collected, const std::string& deviceOid)
{
    static const std::vector<Stream> kNone;
    const auto it = collected.streams.find(deviceOid);
    return it == collected.streams.end() ? kNone : it->second;
}

json parseBody(const CollectedSample& s)
{
    if (!s.ok || s.body.empty())
        return json::object();
    if (s.body.front() == '<')
        return pz::topologyd::ngfw::fromConfigXml(s.body);
    try
    {
        return json::parse(s.body);
    }
    catch (const std::exception&)
    {
        return json::object();
    }
}

}

nlohmann::json TopologyService::composeSase(const std::string& siteOid, const Collected& collected,
                                            nlohmann::json& sources)
{
    json out;
    out["tenants"] = json::array();

    const auto names = siteNames();
    int ztnaStreams = 0;
    int scStreams = 0;

    std::unordered_map<std::string, json> deviceRows;
    try
    {
        const std::string sql =
            std::string("SELECT oid, COALESCE(name,''), COALESCE(site,''), COALESCE(target,''), "
                        "COALESCE(status,''), COALESCE(to_char(last_seen, '")
            + kTs + "'), ''), COALESCE(egress_result::text, '') FROM sase_device ORDER BY name";
        for (const auto& r : pz::db::Database::instance().queryRows(sql))
        {
            if (r.size() < 7 || r[0].empty())
                continue;
            deviceRows[r[0]] = json{{"oid", r[0]},   {"name", r[1]},      {"site", r[2]}, {"target", r[3]},
                                    {"status", r[4]}, {"last_seen", r[5]}, {"egress_raw", r[6]}};
        }
    }
    catch (const std::exception& e)
    {
        static pz::util::LogThrottle s_saseThrottle{std::chrono::seconds(60)};
        if (s_saseThrottle.allow())
            LOG_WARN("Topology composed without SASE tenants: sase_device read failed (error={}, suppressed={})",
                     e.what(), s_saseThrottle.suppressed());
    }

    const auto& site = pz::config::Config::section(pz::config::scope::kPretzel, "site");
    for (const auto& d : site.value("sase_devices", json::array()))
    {
        if (!d.is_object())
            continue;
        const std::string oid = d.value("oid", std::string());
        const std::string devSite = d.value("site", std::string());
        if (oid.empty() || (!siteOid.empty() && devSite != siteOid))
            continue;

        json t;
        t["oid"] = oid;
        t["name"] = d.value("name", std::string());
        t["site"] = devSite;
        t["site_name"] = names.count(devSite) ? names.at(devSite) : std::string();
        t["target"] = d.value("target", std::string());

        const auto row = deviceRows.find(oid);
        t["status"] = row == deviceRows.end() ? "" : row->second.value("status", std::string());
        t["last_seen"] = row == deviceRows.end() ? "" : row->second.value("last_seen", std::string());

        t["egress"] = nullptr;
        if (row != deviceRows.end())
        {
            const std::string raw = row->second.value("egress_raw", std::string());
            if (!raw.empty())
            {
                try
                {
                    t["egress"] = json::parse(raw);
                }
                catch (const std::exception&)
                {
                }
            }
        }

        json ztna;
        ztna["groups"] = json::array();
        ztna["connectors"] = json::array();
        ztna["collected_at"] = "";

        json sc;
        sc["connections"] = json::array();
        sc["collected_at"] = "";

        json scmTunnels = json::array();
        json scmGateways = json::array();

        for (const auto& s : streamsOf(collected, oid))
        {
            const Role role = roleOf(s.endpoint);
            if (role != Role::ZtnaGroups && role != Role::ZtnaConnectors &&
                role != Role::SaseServiceConns && role != Role::SaseIpsec && role != Role::SaseIke)
                continue;

            const auto it = collected.samples.find(s.connectorOid + '\x1f' + s.endpointOid);
            if (it == collected.samples.end())
                continue;

            const json rows = dataOf(parseBody(it->second));
            const std::string at = it->second.at;


            if (role == Role::SaseIpsec || role == Role::SaseIke)
            {
                json& into = (role == Role::SaseIpsec) ? scmTunnels : scmGateways;
                if (rows.size() >= into.size())
                    into = rows;
                ageLane(sc, at);
                continue;
            }

            if (role == Role::SaseServiceConns)
            {
                ++scStreams;
                if (rows.size() >= sc["connections"].size())
                    sc["connections"] = rows;
                ageLane(sc, at);
                continue;
            }

            ++ztnaStreams;
            if (role == Role::ZtnaGroups)
                ztna["groups"] = rows;
            else
                ztna["connectors"] = rows;
            ageLane(ztna, at);
        }

        {
            std::unordered_map<std::string, std::string> gwOfTunnel;
            for (const auto& t : scmTunnels)
            {
                if (!t.is_object())
                    continue;
                const std::string name = str(t, "name");
                if (name.empty() || !t.contains("auto_key") || !t["auto_key"].is_object())
                    continue;
                const auto& gw = t["auto_key"]["ike_gateway"];
                if (gw.is_array() && !gw.empty() && gw[0].is_object())
                    gwOfTunnel[name] = str(gw[0], "name");
                else if (gw.is_object())
                    gwOfTunnel[name] = str(gw, "name");
            }

            struct GwPeer { std::string ip, fqdn; bool dynamic{false}; };
            std::unordered_map<std::string, GwPeer> peerOfGw;
            for (const auto& g : scmGateways)
            {
                if (!g.is_object())
                    continue;
                const std::string name = str(g, "name");
                if (name.empty() || !g.contains("peer_address") || !g["peer_address"].is_object())
                    continue;
                const auto& pa = g["peer_address"];
                GwPeer p;
                p.ip = str(pa, "ip");
                p.fqdn = str(pa, "fqdn");
                p.dynamic = pa.contains("dynamic");
                peerOfGw[name] = std::move(p);
            }

            for (auto& c : sc["connections"])
            {
                if (!c.is_object())
                    continue;
                const std::string tun = str(c, "ipsec_tunnel");
                const auto gi = gwOfTunnel.find(tun);
                const std::string gw = (gi == gwOfTunnel.end()) ? std::string() : gi->second;
                c["ike_gateway"] = gw;

                const auto pi = peerOfGw.find(gw);
                c["peer_ip"] = (pi == peerOfGw.end()) ? std::string() : pi->second.ip;
                c["peer_fqdn"] = (pi == peerOfGw.end()) ? std::string() : pi->second.fqdn;
                c["peer_dynamic"] = (pi != peerOfGw.end()) && pi->second.dynamic;
                c["linked"] = false;
                c["linked_device"] = "";
                c["linked_device_name"] = "";
                c["linked_interface"] = "";
            }
        }

        json groupNames = json::object();
        for (const auto& g : ztna["groups"])
            if (g.is_object() && !str(g, "oid").empty())
                groupNames[str(g, "oid")] = str(g, "name");
        ztna["group_names"] = std::move(groupNames);

        t["ztna"] = std::move(ztna);
        t["sc"] = std::move(sc);
        out["tenants"].push_back(std::move(t));
    }

    sources["sase_tenants"] = out["tenants"].size();
    sources["ztna_streams"] = ztnaStreams;
    sources["sc_streams"] = scStreams;
    return out;
}

nlohmann::json TopologyService::composeNgfw(const std::string& siteOid, const Collected& collected,
                                            nlohmann::json& sources)
{
    namespace nm = pz::topologyd::ngfw;

    json out;
    out["devices"] = json::array();
    out["links"] = json::array();

    const auto names = siteNames();
    int ifStreams = 0;
    int tunStreams = 0;
    int ikeStreams = 0;
    int gpStreams = 0;

    std::unordered_map<std::string, json> deviceRows;
    try
    {
        const std::string sql =
            std::string("SELECT oid, COALESCE(status,''), COALESCE(to_char(last_seen, '") + kTs +
            "'), '') FROM ngfw_device";
        for (const auto& r : pz::db::Database::instance().queryRows(sql))
            if (r.size() >= 3 && !r[0].empty())
                deviceRows[r[0]] = json{{"status", r[1]}, {"last_seen", r[2]}};
    }
    catch (const std::exception& e)
    {
        static pz::util::LogThrottle s_ngfwThrottle{std::chrono::seconds(60)};
        if (s_ngfwThrottle.allow())
            LOG_WARN("Topology composed without firewalls: ngfw_device read failed (error={}, suppressed={})", e.what(),
                     s_ngfwThrottle.suppressed());
    }

    const auto& site = pz::config::Config::section(pz::config::scope::kPretzel, "site");
    for (const auto& d : site.value("ngfw_devices", json::array()))
    {
        if (!d.is_object())
            continue;
        const std::string oid = d.value("oid", std::string());
        const std::string devSite = d.value("site", std::string());
        if (oid.empty() || (!siteOid.empty() && devSite != siteOid))
            continue;

        json fw;
        fw["oid"] = oid;
        fw["name"] = d.value("name", std::string());
        fw["site"] = devSite;
        fw["site_name"] = names.count(devSite) ? names.at(devSite) : std::string();
        fw["target"] = d.value("target", std::string());

        const auto row = deviceRows.find(oid);
        fw["status"] = row == deviceRows.end() ? "" : row->second.value("status", std::string());
        fw["last_seen"] = row == deviceRows.end() ? "" : row->second.value("last_seen", std::string());

        json interfaces = {{"list", json::array()}, {"total", 0}, {"up", 0}, {"down", 0},
                           {"with_ip", 0},          {"wan", 0},   {"edge", 0},  {"lan", 0},
                           {"collected_at", ""},    {"collected", false}};
        json tunnels = {{"list", json::array()}, {"total", 0}, {"enabled", 0}, {"disabled", 0},
                        {"collected_at", ""},    {"collected", false}};
        json ike = {{"list", json::array()}, {"total", 0}, {"collected_at", ""}, {"collected", false}};
        json gp = {{"portals", json::array()}, {"gateways", json::array()},
                   {"collected_at", ""},       {"collected", false}};
        json nat = {{"list", json::array()}, {"total", 0}, {"collected_at", ""}, {"collected", false}};
        json pbf = nat;
        json security = nat;

        json ifDoc, tunDoc, ikeDoc, tunIfDoc, portalDoc, gwDoc, natDoc, pbfDoc, secDoc;
        nm::Addresses addresses;
        std::map<nm::Op, json> ops;
        bool emptyRoutes = false;
        int streams = 0;
        json failing = json::array();
        json stale = json::array();

        for (const auto& s : streamsOf(collected, oid))
        {
            const Role role = roleOf(s.endpoint);
            const std::string endpointName = nm::str(s.endpoint, "name");
            ++streams;

            const auto it = collected.samples.find(s.connectorOid + '\x1f' + s.endpointOid);
            if (it == collected.samples.end())
                continue;

            if (!it->second.lastOk)
                failing.push_back({{"name", endpointName}, {"error", it->second.error.substr(0, 200)}});
            else if (it->second.truncated)
                failing.push_back({{"name", endpointName}, {"error", "larger than the stored limit, so the end of the list is missing"}});
            else if (isStale(s, it->second))
                stale.push_back({{"name", endpointName}, {"collected_at", it->second.at}});

            if (const nm::Op op = nm::opOf(s.endpoint); op != nm::Op::None)
            {
                json facts = it->second.ok ? nm::readOp(op, it->second.body) : json::object();
                emptyRoutes = emptyRoutes || (op == nm::Op::Routes && it->second.ok && facts.empty());
                if (!facts.empty())
                {
                    facts["collected_at"] = it->second.at;
                    ops[op] = std::move(facts);
                }
                continue;
            }

            const json doc = parseBody(it->second);
            const std::string at = it->second.at;

            const auto take = [&doc](json& slot)
            {
                if (doc.empty() && !slot.empty())
                    return false;
                slot = doc;
                return true;
            };

            switch (role)
            {
            case Role::NgfwInterfaces:
                ++ifStreams;
                interfaces["collected"] = true;
                if (take(ifDoc))
                    interfaces["collected_at"] = at;
                break;
            case Role::NgfwTunnels:
                ++tunStreams;
                tunnels["collected"] = true;
                if (take(tunDoc))
                    tunnels["collected_at"] = at;
                break;
            case Role::NgfwIke:
                ++ikeStreams;
                ike["collected"] = true;
                if (take(ikeDoc))
                    ike["collected_at"] = at;
                break;
            case Role::NgfwTunnelIfs:
                take(tunIfDoc);
                break;
            case Role::NgfwGpPortals:
                ++gpStreams;
                gp["collected"] = true;
                if (take(portalDoc))
                    gp["collected_at"] = at;
                break;
            case Role::NgfwGpGateways:
                ++gpStreams;
                gp["collected"] = true;
                if (take(gwDoc) && gp["collected_at"].get<std::string>().empty())
                    gp["collected_at"] = at;
                break;
            case Role::NgfwNat:
                nat["collected"] = true;
                if (take(natDoc))
                {
                    nat["collected_at"] = at;
                    nat["incomplete"] = it->second.truncated;
                }
                break;
            case Role::NgfwPbf:
                pbf["collected"] = true;
                if (take(pbfDoc))
                {
                    pbf["collected_at"] = at;
                    pbf["incomplete"] = it->second.truncated;
                }
                break;
            case Role::NgfwSecurity:
                security["collected"] = true;
                if (take(secDoc))
                {
                    security["collected_at"] = at;
                    security["incomplete"] = it->second.truncated;
                }
                break;
            case Role::NgfwAddresses:
                nm::readAddresses(doc, addresses);
                break;
            default:
                break;
            }
        }

        const auto ikeGws = nm::readIkeGateways(ikeDoc);
        const auto portals = nm::readGpPortals(portalDoc);
        auto gateways = nm::readGpGateways(gwDoc);

        const auto opList = [&ops](nm::Op op) -> const json&
        {
            static const json kNone = json::array();
            const auto it = ops.find(op);
            return it == ops.end() ? kNone : it->second["list"];
        };

        for (const auto& run : opList(nm::Op::GpGateways))
        {
            gp["collected"] = true;
            const std::string name = nm::str(run, "name");
            auto g = std::find_if(gateways.begin(), gateways.end(), [&name](const auto& x) { return x.name == name; });
            if (g == gateways.end())
            {
                nm::GpGateway running;
                running.name = name;
                running.tunnelMode = true;
                running.pools = run["pools"].get<std::vector<std::string>>();
                g = gateways.insert(gateways.end(), std::move(running));
            }
            if (const std::string port = nm::str(run, "interface"); !port.empty())
            {
                g->interfaceName = port;
                g->localIp = nm::str(run, "local_ip");
            }
            if (const std::string inner = nm::str(run, "tunnel_interface"); !inner.empty())
                g->tunnelInterface = inner;
        }

        struct Tunnel
        {
            std::string name, inner, gateway, crypto, monitor;
            bool enabled{true};
            json run;
            nm::Peer peer;
            std::string outer, localIp, localId, peerId;
        };
        std::vector<Tunnel> tuns;
        const bool live = ops.count(nm::Op::VpnFlow) > 0;
        const json runs = live ? nm::tunnelRuns(opList(nm::Op::VpnFlow)) : json::object();

        std::unordered_map<std::string, const nm::IkeGateway*> byName;
        for (const auto& g : ikeGws)
            byName[g.name] = &g;
        std::unordered_map<std::string, json> identityOf;
        for (const auto& g : opList(nm::Op::VpnGateways))
            identityOf.emplace(nm::str(g, "name"), g);

        for (const auto& e : nm::entriesOf(tunDoc))
        {
            if (!e.is_object())
                continue;
            Tunnel t;
            t.name = nm::str(e, "@name");
            t.inner = nm::str(e, "tunnel-interface");
            if (e.contains("auto-key") && e["auto-key"].is_object())
            {
                const json& ak = e["auto-key"];
                t.crypto = nm::str(ak, "ipsec-crypto-profile");
                if (ak.contains("ike-gateway"))
                    for (const auto& g : nm::entriesOf(ak["ike-gateway"]))
                        if (const std::string n = nm::str(g, "@name"); !n.empty())
                            t.gateway += (t.gateway.empty() ? "" : ", ") + n;
            }
            const std::string dis = nm::str(e, "disabled");
            t.enabled = !(dis == "yes" || dis == "true");
            if (e.contains("tunnel-monitor") && e["tunnel-monitor"].is_object())
                t.monitor = nm::str(e["tunnel-monitor"], "enable");
            tuns.push_back(std::move(t));
        }
        if (tuns.empty())
            for (const auto& [name, run] : runs.items())
            {
                Tunnel t;
                t.name = name;
                tuns.push_back(std::move(t));
            }

        for (auto& t : tuns)
        {
            if (t.enabled && runs.contains(t.name))
            {
                t.run = runs[t.name];
                t.outer = nm::str(t.run, "outer");
                t.localIp = nm::str(t.run, "local");
                if (t.inner.empty())
                    t.inner = nm::str(t.run, "inner");
            }
            if (const auto g = byName.find(t.gateway); g != byName.end())
            {
                t.peer = g->second->peer;
                if (t.outer.empty())
                    t.outer = g->second->interfaceName;
                if (t.localIp.empty())
                    t.localIp = g->second->localIp;
            }
            const auto id = identityOf.find(t.gateway);
            if (id != identityOf.end())
            {
                t.localId = nm::str(id->second, "local_id");
                t.peerId = nm::str(id->second, "peer_id");
                if (t.localIp.empty())
                    t.localIp = nm::str(id->second, "local");
            }
            if (t.peer.kind == nm::PeerKind::Unknown)
            {
                std::string addr = nm::str(t.run, "peer");
                if (addr.empty() && id != identityOf.end())
                    addr = nm::str(id->second, "peer");
                if (addr != "0.0.0.0")
                    t.peer = nm::classifyPeer(addr);
            }
        }

        std::unordered_map<std::string, int> vpnOn;
        std::unordered_map<std::string, int> gpOn;
        for (const auto& t : tuns)
            if (t.enabled && !t.outer.empty())
                ++vpnOn[t.outer];
        if (tuns.empty())
            for (const auto& g : ikeGws)
                if (!g.interfaceName.empty())
                    ++vpnOn[g.interfaceName];
        for (const auto& p : portals)
            if (!p.interfaceName.empty())
                ++gpOn[p.interfaceName];
        for (const auto& g : gateways)
            if (!g.interfaceName.empty())
                ++gpOn[g.interfaceName];
        const json routes = ops.count(nm::Op::Routes) ? ops[nm::Op::Routes] : json::object();
        std::set<std::string> leavesBy;
        for (const auto& r : routes.value("defaults", json::array()))
            if (const std::string port = nm::str(r, "interface"); !port.empty())
                leavesBy.insert(port);

        {
            struct Row
            {
                std::string name, mode, comment, admin;
                std::vector<std::string> addresses;
                json running = json::object();
            };
            std::vector<Row> rows;
            std::unordered_map<std::string, std::size_t> at;
            const auto rowFor = [&rows, &at](const std::string& name) -> Row&
            {
                const auto [it, isNew] = at.emplace(name, rows.size());
                if (isNew)
                    rows.push_back({name, {}, {}, "up", {}, json::object()});
                return rows[it->second];
            };

            const auto running = ops.find(nm::Op::Interfaces);
            if (running != ops.end())
            {
                interfaces["collected"] = true;
                interfaces["collected_at"] = running->second["collected_at"];
                for (const auto& r : running->second["list"])
                {
                    Row& row = rowFor(nm::str(r, "name"));
                    row.running = r;
                    const std::string ip = nm::str(r, "ip");
                    if (!ip.empty())
                        row.addresses = {ip};
                }
            }
            for (const json* configured : {&ifDoc, &tunIfDoc})
                for (const auto& e : nm::entriesOf(*configured))
                {
                    if (!e.is_object())
                        continue;
                    Row& row = rowFor(nm::str(e, "@name"));
                    row.mode = configured == &tunIfDoc ? "tunnel" : nm::interfaceMode(e);
                    row.comment = nm::str(e, "comment");
                    row.admin = nm::adminState(e);
                    const auto addresses = nm::interfaceAddresses(e);
                    if (row.addresses.empty() || addresses.size() > 1)
                        row.addresses = addresses;
                }

            std::set<std::string> waysOut = leavesBy;
            for (const Row& row : rows)
                if (nm::hasPublicAddress(row.addresses) && row.name.rfind("loopback", 0) != 0 &&
                    row.name.rfind("tunnel", 0) != 0)
                    waysOut.insert(row.name);

            int up = 0, down = 0, withIp = 0;
            std::unordered_map<std::string, int> roles;
            for (const Row& row : rows)
            {
                row.admin == "down" ? ++down : ++up;
                if (!row.addresses.empty())
                    ++withIp;

                nm::PortUse use;
                use.defaultRoute = leavesBy.count(row.name) > 0;
                use.vpn = vpnOn.count(row.name) > 0;
                use.globalProtect = gpOn.count(row.name) > 0;
                use.anotherWayOut = waysOut.size() > waysOut.count(row.name);
                const nm::IfRole role = nm::interfaceRole(row.name, row.addresses, use);
                ++roles[nm::ifRoleName(role)];

                std::string joined;
                for (const auto& a : row.addresses)
                    joined += (joined.empty() ? "" : ", ") + a;

                interfaces["list"].push_back({{"name", row.name},
                                              {"ip", joined},
                                              {"addresses", row.addresses},
                                              {"mode", row.mode},
                                              {"comment", row.comment},
                                              {"role", nm::ifRoleName(role)},
                                              {"zone", nm::str(row.running, "zone")},
                                              {"router", nm::str(row.running, "router")},
                                              {"link", nm::str(row.running, "link")},
                                              {"speed", nm::str(row.running, "speed")},
                                              {"vpn_count", vpnOn.count(row.name) ? vpnOn.at(row.name) : 0},
                                              {"gp_count", gpOn.count(row.name) ? gpOn.at(row.name) : 0},
                                              {"admin_state", row.admin}});
            }
            interfaces["total"] = interfaces["list"].size();
            interfaces["up"] = up;
            interfaces["down"] = down;
            interfaces["with_ip"] = withIp;
            interfaces["wan"] = roles["wan"];
            interfaces["edge"] = roles["edge"];
            interfaces["lan"] = roles["lan"];
        }

        const auto peerJson = [](const nm::Peer& p)
        {
            return json{{"kind", nm::peerKindName(p.kind)}, {"addr", p.addr}, {"label", p.label},
                        {"region", p.region},               {"tenant", p.tenant}};
        };
        const auto linkTo = [&](const std::string& interfaceName, const std::string& localIp, const nm::Peer& p)
        {
            return json{{"device", oid},
                        {"device_name", fw["name"]},
                        {"site", devSite},
                        {"interface", interfaceName},
                        {"local_ip", localIp},
                        {"gateway", ""},
                        {"tunnel", ""},
                        {"state", ""},
                        {"kind", nm::peerKindName(p.kind)},
                        {"peer", p.addr},
                        {"label", p.label},
                        {"region", p.region},
                        {"tenant", p.tenant}};
        };

        int enabled = 0, tunnelsUp = 0;
        for (const auto& t : tuns)
        {
            enabled += t.enabled ? 1 : 0;
            const std::string state = nm::str(t.run, "state");
            const int up = t.run.is_object() ? t.run.value("up", 0) : 0;
            const int total = t.run.is_object() ? t.run.value("total", 0) : 0;
            tunnelsUp += up > 0 ? 1 : 0;

            const bool known = t.peer.kind != nm::PeerKind::Unknown;
            tunnels["list"].push_back({{"name", t.name},
                                       {"state", state},
                                       {"up", up},
                                       {"total", total},
                                       {"interface", t.inner},
                                       {"outer", t.outer},
                                       {"gateway", t.gateway},
                                       {"crypto", t.crypto},
                                       {"monitor", t.monitor},
                                       {"peer", known ? peerJson(t.peer) : json(nullptr)},
                                       {"enabled", t.enabled}});

            if (!t.enabled || (!known && state.empty() && t.peerId.empty()))
                continue;
            json l = linkTo(t.outer, t.localIp, t.peer);
            l["gateway"] = t.gateway;
            l["tunnel"] = t.name;
            l["tunnel_interface"] = t.inner;
            l["state"] = state;
            l["up"] = up;
            l["total"] = total;
            if (!t.localId.empty())
                l["local_id"] = t.localId;
            if (!t.peerId.empty())
                l["peer_id"] = t.peerId;
            if (!known)
                l["kind"] = "dynamic";
            out["links"].push_back(std::move(l));
        }
        tunnels["collected"] = tunnels["collected"].get<bool>() || live;
        if (tunnels["collected_at"].get<std::string>().empty() && live)
            tunnels["collected_at"] = ops[nm::Op::VpnFlow]["collected_at"];
        tunnels["total"] = tunnels["list"].size();
        tunnels["live"] = live;
        tunnels["up"] = tunnelsUp;
        tunnels["enabled"] = enabled;
        tunnels["disabled"] = static_cast<int>(tuns.size()) - enabled;

        for (const auto& g : ikeGws)
        {
            ike["list"].push_back({{"name", g.name},
                                   {"interface", g.interfaceName},
                                   {"local_ip", g.localIp},
                                   {"version", g.version},
                                   {"peer", peerJson(g.peer)}});

            if (!tuns.empty() || g.peer.kind == nm::PeerKind::Unknown || g.peer.addr.empty())
                continue;
            json l = linkTo(g.interfaceName, g.localIp, g.peer);
            l["gateway"] = g.name;
            out["links"].push_back(std::move(l));
        }
        ike["total"] = ike["list"].size();

        nat["list"] = nm::readNatRules(natDoc, addresses);
        nat["total"] = nat["list"].size();
        nat["unresolved"] = nm::unresolvedTargets(nat["list"]);
        std::vector<std::string> outsideZones;
        std::unordered_map<std::string, std::string> addressOf;
        for (const auto& i : fw["interfaces"]["list"])
        {
            const std::string role = nm::str(i, "role");
            if (const std::string zone = nm::str(i, "zone"); (role == "wan" || role == "edge") && !zone.empty())
                outsideZones.push_back(zone);
            if (!i["addresses"].empty())
                addressOf[nm::str(i, "name")] = i["addresses"][0].get<std::string>();
        }
        const auto published = [&](json& row)
        {
            const std::string local = nm::str(row, "local_ip");
            json at = nm::publishedAs(nat["list"], local.empty() ? addressOf[nm::str(row, "interface")] : local, outsideZones);
            if (!at.is_null())
                row["published"] = std::move(at);
        };
        for (const auto& p : portals)
        {
            gp["portals"].push_back({{"name", p.name},
                                     {"interface", p.interfaceName},
                                     {"local_ip", p.localIp},
                                     {"gateways", p.gateways}});
            published(gp["portals"].back());
        }
        const auto stats = ops.find(nm::Op::GpStats);
        for (const auto& g : gateways)
        {
            json row = {{"name", g.name},
                        {"interface", g.interfaceName},
                        {"local_ip", g.localIp},
                        {"tunnel_interface", g.tunnelInterface},
                        {"tunnel_mode", g.tunnelMode},
                        {"pools", g.pools}};
            if (stats != ops.end() && stats->second.contains("gp_gateway_users"))
                if (const auto& users = stats->second["gp_gateway_users"]; users.contains(g.name))
                    row["users"] = users[g.name];
            published(row);
            gp["gateways"].push_back(std::move(row));
        }

        json health = json::object();
        for (const nm::Op op : {nm::Op::Resources, nm::Op::Dataplane, nm::Op::Session, nm::Op::GpStats})
        {
            const auto facts = ops.find(op);
            if (facts == ops.end())
                continue;
            const std::string before = health.value("collected_at", std::string());
            health.update(facts->second);
            if (!before.empty() && before < nm::str(health, "collected_at"))
                health["collected_at"] = before;
        }
        fw["health"] = std::move(health);
        fw["system"] = ops.count(nm::Op::System) ? ops[nm::Op::System] : json::object();
        fw["ha"] = ops.count(nm::Op::Ha) ? ops[nm::Op::Ha] : json::object();
        fw["license"] = ops.count(nm::Op::License) ? ops[nm::Op::License] : json::object();
        fw["collection"] = {{"streams", streams}, {"failing", std::move(failing)}, {"stale", std::move(stale)}};

        fw["interfaces"] = std::move(interfaces);
        fw["tunnels"] = std::move(tunnels);
        fw["ike"] = std::move(ike);
        fw["gp"] = std::move(gp);

        pbf["list"] = nm::readPbfRules(pbfDoc, addresses);
        pbf["total"] = pbf["list"].size();
        nm::PathInputs paths{fw["interfaces"]["list"], routes, nat["list"], pbf["list"], {}, {}};
        for (const auto& t : tuns)
            if (t.enabled && !t.inner.empty() && !t.outer.empty())
                paths.outerOf.emplace(t.inner, t.outer);
        for (const auto& g : gateways)
            if (!g.tunnelInterface.empty())
                paths.gpTunnels.push_back(g.tunnelInterface);
        std::vector<std::string> online;
        for (std::size_t n = 0; n < gateways.size(); ++n)
        {
            const auto& g = gateways[n];
            if (g.tunnelInterface.empty())
                continue;
            std::vector<std::string> access;
            for (const auto& a : g.access)
                access.push_back(addresses.count(a) ? addresses[a] : a);
            json reach = nm::reachOf(paths, g.tunnelInterface, g.everything, access);
            if (reach["internet"])
                online.push_back(g.tunnelInterface);
            json& row = fw["gp"]["gateways"][n];
            row["split"] = !g.everything;
            row["access"] = std::move(access);
            row["reach"] = std::move(reach);
        }
        paths.gpTunnels = std::move(online);
        fw["paths"] = nm::pathsOut(paths);

        json routing = {{"collected", !routes.empty()},
                        {"empty", emptyRoutes && routes.empty()},
                        {"advanced", routes.value("advanced", false)},
                        {"collected_at", routes.value("collected_at", std::string())},
                        {"defaults", routes.value("defaults", json::array())},
                        {"networks", routes.value("networks", json::object())},
                        {"routes", routes.value("routes", json::object())}};
        for (auto& n : routing["networks"])
            if (n["list"].size() > 60)
                n["list"].erase(n["list"].begin() + 60, n["list"].end());
        fw["routing"] = std::move(routing);
        fw["nat"] = std::move(nat);
        fw["pbf"] = std::move(pbf);
        security["list"] = nm::readSecurityRules(secDoc, addresses);
        security["total"] = security["list"].size();
        if (security["list"].size() > 1500)
            security["list"].erase(security["list"].begin() + 1500, security["list"].end());
        fw["security"] = std::move(security);
        out["devices"].push_back(std::move(fw));
    }

    sources["ngfw_devices"] = out["devices"].size();
    sources["interface_streams"] = ifStreams;
    sources["tunnel_streams"] = tunStreams;
    sources["ike_streams"] = ikeStreams;
    sources["gp_streams"] = gpStreams;
    return out;
}

void TopologyService::linkServiceConnections(nlohmann::json& out, nlohmann::json& sources)
{
    if (!out.contains("sase") || !out.contains("ngfw"))
        return;

    const auto owners = pz::topologyd::ngfw::addressOwners(out["ngfw"]["devices"]);

    int linked = 0, total = 0;
    for (auto& t : out["sase"]["tenants"])
    {
        if (!t.is_object() || !t.contains("sc") || !t["sc"].is_object())
            continue;
        int tenantLinked = 0;
        for (auto& c : t["sc"]["connections"])
        {
            if (!c.is_object())
                continue;
            ++total;
            const std::string peer = c.value("peer_ip", std::string());
            if (peer.empty())
                continue;
            const auto it = owners.find(peer);
            if (it == owners.end())
                continue;

            c["linked"] = true;
            c["linked_device"] = it->second.oid;
            c["linked_device_name"] = it->second.name;
            c["linked_interface"] = it->second.iface;
            ++tenantLinked;
            ++linked;
        }
        t["sc"]["linked"] = tenantLinked;
    }

    sources["sc_linked"] = linked;
    sources["sc_connections"] = total;
    LOG_TRACE("Topology: service connections linked to firewall interfaces (linked={}, total={})", linked, total);
}

void TopologyService::reply(TopologydServiceManager& sm, std::uint32_t seqNo, const nlohmann::json& model)
{
    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Topologyd);
    msg->setDst(pz::ipc::IpcDaemon::Mgmtd);
    msg->setCmd(pz::ipc::IpcCmd::TopologyResponse);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Response));
    msg->setSeqNo(seqNo);

    const std::string body = model.dump();
    msg->setPayload(std::vector<std::uint8_t>(body.begin(), body.end()));

    sm.txRouter().handleIpcMessage(std::move(msg));
}

}
