#include "service/topology/NgfwOps.h"

#include "service/topology/NgfwModel.h"

#include <boost/property_tree/ptree.hpp>
#include <boost/property_tree/xml_parser.hpp>

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <map>
#include <optional>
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
        if (name.empty())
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
    if (out.contains("gp_users"))
        return out;

    // Without a total, the gateways' own figures add up to it.
    std::vector<const ptree*> counts;
    eachNamed(result, "CurrentUsers", counts);
    long long users = 0;
    bool any = false;
    for (const ptree* c : counts)
        if (const auto n = number(c->data()))
        {
            users += *n;
            any = true;
        }
    if (any)
        out["gp_users"] = users;
    return out;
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
        list.push_back(std::move(row));
    }
    return json{{"list", std::move(list)}};
}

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
        {"<show><vpn><flow>", Op::VpnFlow},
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
    case Op::VpnFlow:
        return readVpnFlow(*result);
    case Op::None:
        break;
    }
    return json::object();
}

}
