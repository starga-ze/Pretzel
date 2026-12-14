#include "service/topology/NgfwOps.h"

#include "service/topology/NgfwModel.h"

#include <boost/property_tree/ptree.hpp>
#include <boost/property_tree/xml_parser.hpp>

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <map>
#include <optional>
#include <set>
#include <sstream>
#include <utility>
#include <vector>

namespace pz::topologyd::ngfw
{

using json = nlohmann::json;
using boost::property_tree::ptree;

namespace
{

// The first descendant with this name. PAN-OS moves fields between wrappers across releases and
// platforms, and the name is the part that stays.
const ptree* find(const ptree& node, const std::string& name)
{
    for (const auto& [tag, child] : node)
        if (tag == name)
            return &child;
    for (const auto& [tag, child] : node)
        if (const ptree* hit = find(child, name))
            return hit;
    return nullptr;
}

std::string text(const ptree& node, const std::string& name)
{
    const ptree* hit = find(node, name);
    return hit ? hit->data() : std::string();
}

void put(json& out, const char* key, const std::string& value)
{
    if (!value.empty() && value != "unknown" && value != "N/A")
        out[key] = value;
}

std::optional<long long> number(const std::string& s)
{
    char* end = nullptr;
    const long long v = std::strtoll(s.c_str(), &end, 10);
    if (end == s.c_str())
        return std::nullopt;
    return v;
}

void putNumber(json& out, const char* key, const std::string& value)
{
    if (const auto v = number(value))
        out[key] = *v;
}

void eachNamed(const ptree& node, const std::string& name, std::vector<const ptree*>& out)
{
    for (const auto& [tag, child] : node)
    {
        if (tag == name)
            out.push_back(&child);
        eachNamed(child, name, out);
    }
}

json readSystem(const ptree& result)
{
    json out = json::object();
    put(out, "hostname", text(result, "hostname"));
    put(out, "model", text(result, "model"));
    put(out, "serial", text(result, "serial"));
    put(out, "version", text(result, "sw-version"));
    put(out, "uptime", text(result, "uptime"));
    put(out, "mgmt_ip", text(result, "ip-address"));
    put(out, "app_version", text(result, "app-version"));
    put(out, "threat_version", text(result, "threat-version"));
    // The GlobalProtect app this firewall hands to its users. All zeros is PAN-OS for "none activated".
    const std::string gpApp = text(result, "global-protect-client-package-version");
    if (gpApp != "0.0.0")
        put(out, "gp_version", gpApp);
    return out;
}

// "%Cpu(s): 12.0 us,  2.0 sy, … 86.0 id, …" on current releases, "90.2%id" on older ones.
json readResources(const ptree& result)
{
    const std::string& top = result.data();
    const auto line = top.find("Cpu(s)");
    if (line == std::string::npos)
        return json::object();
    const std::string cpu = top.substr(line, top.find('\n', line) - line);

    std::size_t at = cpu.find("id");
    while (at != std::string::npos && at > 0 && cpu[at - 1] != ' ' && cpu[at - 1] != '%')
        at = cpu.find("id", at + 1);
    if (at == std::string::npos || at == 0)
        return json::object();

    const auto last = cpu.find_last_of("0123456789", at - 1);
    if (last == std::string::npos)
        return json::object();
    const auto before = cpu.find_last_not_of("0123456789.", last);
    const double idle = std::strtod(cpu.c_str() + (before == std::string::npos ? 0 : before + 1), nullptr);
    return json{{"mgmt_cpu", std::clamp(static_cast<int>(100.0 - idle + 0.5), 0, 100)}};
}

json readDataplane(const ptree& result)
{
    std::vector<const ptree*> loads;
    eachNamed(result, "cpu-load-average", loads);

    long long sum = 0, count = 0, peak = 0;
    for (const ptree* load : loads)
    {
        std::vector<const ptree*> values;
        eachNamed(*load, "value", values);
        for (const ptree* v : values)
        {
            // One figure per sampled interval, comma-separated; newest first.
            const auto n = number(v->data());
            if (!n)
                continue;
            sum += *n;
            ++count;
            peak = std::max(peak, *n);
        }
    }
    if (count == 0)
        return json::object();
    return json{{"dp_cpu", (sum + count / 2) / count}, {"dp_cpu_peak", peak}};
}

json readSession(const ptree& result)
{
    json out = json::object();
    putNumber(out, "sessions", text(result, "num-active"));
    putNumber(out, "sessions_max", text(result, "num-max"));
    putNumber(out, "kbps", text(result, "kbps"));
    putNumber(out, "cps", text(result, "cps"));
    return out;
}

json readInterfaces(const ptree& result)
{
    const ptree* ifnet = find(result, "ifnet");
    if (!ifnet)
        return json::object();

    std::map<std::string, std::pair<std::string, std::string>> link;   // name -> state, speed
    if (const ptree* hw = find(result, "hw"))
        for (const auto& [tag, e] : *hw)
            if (tag == "entry")
                link[e.get<std::string>("name", "")] = {e.get<std::string>("state", ""),
                                                        e.get<std::string>("speed", "")};

    json list = json::array();
    for (const auto& [tag, e] : *ifnet)
    {
        if (tag != "entry")
            continue;
        json row = json::object();
        const std::string name = e.get<std::string>("name", "");
        // HA ports carry no traffic. Nor do the bare "loopback", "tunnel" and "vlan" the box always
        // lists, unless someone configured one: PAN-OS lets the bare interface itself take an
        // address, a router and a zone, and a firewall whose only loopback is "loopback" (in zone
        // Trust, say) would otherwise lose it, and everything on it would be drawn in no zone.
        static const std::set<std::string> kBare = {"loopback", "tunnel", "vlan", "hsci"};
        const auto given = [&e](const char* key)
        {
            const std::string v = e.get<std::string>(key, "");
            return !v.empty() && v != "N/A";
        };
        const bool used = given("zone") || given("ip") || given("fwd");
        if (name.empty() || name == "hsci" || (kBare.count(name) && !used) || e.get<std::string>("fwd", "") == "ha")
            continue;
        row["name"] = name;
        put(row, "zone", e.get<std::string>("zone", ""));
        put(row, "ip", e.get<std::string>("ip", ""));
        put(row, "vsys", e.get<std::string>("vsys", ""));

        // "vr:default", "lr:default" — the router it forwards through.
        const std::string fwd = e.get<std::string>("fwd", "");
        if (fwd.rfind("vr:", 0) == 0 || fwd.rfind("lr:", 0) == 0)
            put(row, "router", fwd.substr(3));

        // A subinterface is up when its port is.
        auto hw = link.find(name);
        if (hw == link.end())
            hw = link.find(name.substr(0, name.find('.')));
        if (hw != link.end())
        {
            if (hw->second.first == "up" || hw->second.first == "down")
                row["link"] = hw->second.first;
            if (number(hw->second.second))
                row["speed"] = hw->second.second;
        }
        list.push_back(std::move(row));
    }
    return json{{"list", std::move(list)}};
}

json readHa(const ptree& result)
{
    json out = json::object();
    const std::string enabled = text(result, "enabled");
    if (enabled.empty())
        return out;
    out["enabled"] = (enabled == "yes");
    if (enabled != "yes")
        return out;

    put(out, "mode", text(result, "mode"));
    put(out, "sync", text(result, "running-sync"));
    if (const ptree* local = find(result, "local-info"))
    {
        put(out, "state", local->get<std::string>("state", ""));
        put(out, "mgmt_ip", local->get<std::string>("mgmt-ip", ""));
    }
    if (const ptree* peer = find(result, "peer-info"))
    {
        put(out, "peer_state", peer->get<std::string>("state", ""));
        put(out, "peer_ip", peer->get<std::string>("mgmt-ip", ""));
        put(out, "peer_link", peer->get<std::string>("conn-status", ""));
    }
    return out;
}

json readLicense(const ptree& result)
{
    const ptree* licenses = find(result, "licenses");
    if (!licenses)
        return json::object();
    json list = json::array();
    for (const auto& [tag, e] : *licenses)
        if (tag == "entry")
            list.push_back({{"feature", e.get<std::string>("feature", "")},
                            {"expires", e.get<std::string>("expires", "")},
                            {"expired", e.get<std::string>("expired", "") == "yes"}});
    return json{{"list", std::move(list)}};
}

json readGpStats(const ptree& result)
{
    json out = json::object();
    putNumber(out, "gp_users", text(result, "TotalCurrentUsers"));

    json byGateway = json::object();
    long long users = 0;
    std::vector<const ptree*> gateways;
    eachNamed(result, "Gateway", gateways);
    bool any = false;
    for (const ptree* g : gateways)
        if (const auto n = number(g->get<std::string>("CurrentUsers", "")))
        {
            users += *n;
            any = true;
            if (const std::string name = g->get<std::string>("name", ""); !name.empty())
                byGateway[name] = *n;
        }
    if (!byGateway.empty())
        out["gp_gateway_users"] = std::move(byGateway);
    // Without a total, the gateways' own figures add up to it.
    if (any && !out.contains("gp_users"))
        out["gp_users"] = users;
    return out;
}

json readGpGatewayStatus(const ptree& result)
{
    json list = json::array();
    for (const auto& [tag, e] : result)
    {
        const std::string name = e.get<std::string>("gateway-name", "");
        if (tag != "entry" || name.empty())
            continue;
        json row = {{"name", name}, {"pools", json::array()}};
        put(row, "interface", e.get<std::string>("encap-interface", ""));
        put(row, "local_ip", e.get<std::string>("local-address-ip", ""));
        put(row, "tunnel_interface", e.get<std::string>("tunnel-interface", ""));
        std::vector<const ptree*> pools;
        eachNamed(e, "ip-pool", pools);
        for (const ptree* p : pools)
            for (const auto& [memberTag, member] : *p)
                if (memberTag == "member" && !member.data().empty())
                    row["pools"].push_back(member.data());
        list.push_back(std::move(row));
    }
    return json{{"list", std::move(list)}};
}

json readVpnFlow(const ptree& result)
{
    std::vector<const ptree*> entries;
    eachNamed(result, "entry", entries);

    json list = json::array();
    for (const ptree* e : entries)
    {
        const std::string state = e->get<std::string>("state", "");
        const std::string name = e->get<std::string>("name", "");
        if (state.empty() || name.empty())
            continue;   // the SSL tunnels of GlobalProtect are listed here too, without a state
        json row = {{"name", name}, {"up", state == "active"}, {"state", state}};
        put(row, "peer", e->get<std::string>("peerip", ""));
        put(row, "local", e->get<std::string>("localip", ""));
        put(row, "outer", e->get<std::string>("outer-if", ""));
        put(row, "inner", e->get<std::string>("inner-if", ""));
        list.push_back(std::move(row));
    }
    return json{{"list", std::move(list)}};
}

// "103.0.113.5(ipaddr:172.31.13.5)": the address spoken to, and the identity it proves. Behind a NAT
// the two differ, and a peer with a dynamic address has only the second.
void putIdentity(json& row, const std::string& side, const std::string& value)
{
    const auto open = value.find('(');
    put(row, side.c_str(), value.substr(0, open));
    if (open == std::string::npos)
        return;
    const auto colon = value.find(':', open);
    const auto close = value.rfind(')');
    if (colon != std::string::npos && close != std::string::npos && close > colon)
        put(row, (side + "_id").c_str(), value.substr(colon + 1, close - colon - 1));
}

struct RouteTable
{
    json defaults = json::array();
    json networks = json::object();

    void behind(const std::string& interfaceName, const std::string& destination)
    {
        json& at = networks[interfaceName];
        if (at.is_null())
            at = {{"total", 0}, {"list", json::array()}};
        at["total"] = at["total"].get<int>() + 1;
        if (at["list"].size() < 500)
            at["list"].push_back(destination);
    }
};

// `show advanced-routing route`, the same table from a firewall on the advanced routing engine, which
// answers `show routing route` with an empty one. JSON inside the XML:
//   {logical router: {prefix: [{protocol, selected, metric, nexthops: [{ip, interfaceName, active}]}]}}
// A route handed to another router has that router's name for its interface.
json readAdvancedRoutes(const std::string& body)
{
    const json doc = json::parse(body, nullptr, false);
    if (!doc.is_object())
        return json::object();

    RouteTable table;
    bool any = false;
    for (const auto& [router, prefixes] : doc.items())
    {
        if (!prefixes.is_object())
            continue;
        for (const auto& [destination, routes] : prefixes.items())
        {
            if (!routes.is_array() || destination.find(':') != std::string::npos)
                continue;
            for (const auto& r : routes)
            {
                const auto hops = r.is_object() ? r.find("nexthops") : r.end();
                if (!r.is_object() || hops == r.end() || !hops->is_array())
                    continue;
                any = true;
                const bool selected = r.contains("selected") && r["selected"] == json(true);
                const std::string protocol = str(r, "protocol");
                for (const auto& hop : *hops)
                {
                    const std::string interfaceName = str(hop, "interfaceName");
                    const bool active = selected && !(hop.contains("active") && hop["active"] == json(false));
                    if (destination == "0.0.0.0/0")
                    {
                        json row = {{"router", router}, {"active", active}};
                        if (doc.contains(interfaceName))
                            row["next_router"] = interfaceName;
                        else
                        {
                            put(row, "nexthop", str(hop, "ip"));
                            put(row, "interface", interfaceName);
                        }
                        putNumber(row, "metric", str(r, "metric"));
                        table.defaults.push_back(std::move(row));
                    }
                    else if (active && !interfaceName.empty() && !doc.contains(interfaceName) &&
                             protocol != "connected" && protocol != "local")
                        table.behind(interfaceName, destination);
                }
            }
        }
    }
    if (!any)
        return json::object();
    return json{{"defaults", std::move(table.defaults)}, {"networks", std::move(table.networks)}, {"advanced", true}};
}

// `show routing route`. A default route says which port a router's traffic leaves by, and whether it
// is the one in use. One whose next hop is another router ("vr backup") is continued there. The rest
// of the table says what lies behind each interface.
//
// An empty table is no answer rather than a firewall without routes: every port with an address has one.
json readRoutes(const ptree& result)
{
    const std::string advanced = result.get<std::string>("json", result.data());
    if (advanced.find('{') != std::string::npos)
        return readAdvancedRoutes(advanced);

    RouteTable table;
    bool any = false;
    for (const auto& [tag, e] : result)
    {
        if (tag != "entry" || e.get<std::string>("route-table", "unicast") != "unicast")
            continue;
        any = true;
        const std::string destination = e.get<std::string>("destination", "");
        const std::string interfaceName = e.get<std::string>("interface", "");
        if (destination.empty() || destination.find(':') != std::string::npos)
            continue;   // IPv6, which nothing here draws

        std::set<std::string> flags;
        std::istringstream words(e.get<std::string>("flags", ""));
        for (std::string w; words >> w;)
            flags.insert(w);
        const bool active = flags.count("A") > 0;

        if (destination == "0.0.0.0/0")
        {
            const std::string nexthop = e.get<std::string>("nexthop", "");
            json row = {{"router", e.get<std::string>("virtual-router", "")}, {"active", active}};
            if (nexthop.rfind("vr ", 0) == 0)
                row["next_router"] = nexthop.substr(3);
            else
            {
                put(row, "nexthop", nexthop);
                put(row, "interface", interfaceName);
            }
            putNumber(row, "metric", e.get<std::string>("metric", ""));
            table.defaults.push_back(std::move(row));
        }
        // Its own address and its own subnet are on the interface already.
        else if (active && !flags.count("H") && !flags.count("C") && !interfaceName.empty() &&
                 e.get<std::string>("nexthop", "").rfind("vr ", 0) != 0)
            table.behind(interfaceName, destination);
    }
    if (!any)
        return json::object();
    return json{{"defaults", std::move(table.defaults)}, {"networks", std::move(table.networks)}};
}

json readVpnGateways(const ptree& result)
{
    std::vector<const ptree*> entries;
    eachNamed(result, "entry", entries);

    json list = json::array();
    for (const ptree* e : entries)
    {
        const std::string name = e->get<std::string>("name", "");
        if (name.empty())
            continue;
        json row = {{"name", name}};
        putIdentity(row, "peer", text(*e, "peer-id"));
        putIdentity(row, "local", text(*e, "local-id"));
        list.push_back(std::move(row));
    }
    return json{{"list", std::move(list)}};
}

}

json tunnelRuns(const json& flowList)
{
    json out = json::object();
    for (const auto& f : flowList)
    {
        const std::string entry = str(f, "name");
        json& run = out[entry.substr(0, entry.find(':'))];
        if (run.is_null())
        {
            run = {{"up", 0}, {"total", 0}, {"state", "idle"}};
            for (const char* key : {"peer", "local", "outer", "inner"})
                if (f.contains(key))
                    run[key] = f[key];
        }
        run["total"] = run["total"].get<int>() + 1;
        if (f["up"].get<bool>())
            run["up"] = run["up"].get<int>() + 1;
        else if (str(f, "state") != "init")
            run["state"] = "down";
    }
    for (auto& run : out)
        if (const int up = run["up"].get<int>(); up > 0)
            run["state"] = up == run["total"].get<int>() ? "up" : "partial";
    return out;
}

Op opOf(const json& endpoint)
{
    const auto params = endpoint.find("params");
    if (str(endpoint, "path").rfind("/api", 0) != 0 || params == endpoint.end() || !params->is_array())
        return Op::None;

    std::string cmd;
    for (const auto& p : *params)
        if (str(p, "name") == "cmd")
            for (const char c : str(p, "value"))
                if (!std::isspace(static_cast<unsigned char>(c)) && c != '/')
                    cmd += c;

    // Slashes are dropped above, so <info/> and <info></info> start the same way.
    static constexpr std::pair<const char*, Op> kOps[] = {
        {"<show><system><info>", Op::System},
        {"<show><system><resources>", Op::Resources},
        {"<show><running><resource-monitor>", Op::Dataplane},
        {"<show><session><info>", Op::Session},
        {"<show><interface>all<", Op::Interfaces},
        {"<show><high-availability><state>", Op::Ha},
        {"<request><license><info>", Op::License},
        {"<show><global-protect-gateway><statistics>", Op::GpStats},
        {"<show><global-protect-gateway><gateway>", Op::GpGateways},
        {"<show><vpn><flow>", Op::VpnFlow},
        {"<show><vpn><gateway>", Op::VpnGateways},
        {"<show><routing><route>", Op::Routes},
        {"<show><advanced-routing><route>", Op::Routes},
    };
    for (const auto& [prefix, op] : kOps)
        if (cmd.rfind(prefix, 0) == 0)
            return op;
    return Op::None;
}

json readOp(Op op, const std::string& body)
{
    ptree doc;
    try
    {
        std::istringstream in(body);
        boost::property_tree::read_xml(in, doc, boost::property_tree::xml_parser::trim_whitespace);
    }
    catch (const boost::property_tree::xml_parser_error&)
    {
        return json::object();
    }
    const auto result = doc.get_child_optional("response.result");
    if (!result || doc.get<std::string>("response.<xmlattr>.status", "") != "success")
        return json::object();

    switch (op)
    {
    case Op::System:
        return readSystem(*result);
    case Op::Resources:
        return readResources(*result);
    case Op::Dataplane:
        return readDataplane(*result);
    case Op::Session:
        return readSession(*result);
    case Op::Interfaces:
        return readInterfaces(*result);
    case Op::Ha:
        return readHa(*result);
    case Op::License:
        return readLicense(*result);
    case Op::GpStats:
        return readGpStats(*result);
    case Op::GpGateways:
        return readGpGatewayStatus(*result);
    case Op::VpnFlow:
        return readVpnFlow(*result);
    case Op::VpnGateways:
        return readVpnGateways(*result);
    case Op::Routes:
        return readRoutes(*result);
    case Op::None:
        break;
    }
    return json::object();
}

}
