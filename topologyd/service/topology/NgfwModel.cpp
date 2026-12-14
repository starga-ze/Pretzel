#include "service/topology/NgfwModel.h"

#include <boost/property_tree/ptree.hpp>
#include <boost/property_tree/xml_parser.hpp>

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <sstream>
#include <utility>

namespace pz::topologyd::ngfw
{

using json = nlohmann::json;

namespace
{

std::string lower(std::string s)
{
    for (char& c : s)
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}

std::vector<std::string> split(const std::string& s, char sep)
{
    std::vector<std::string> out;
    std::string cur;
    for (char c : s)
    {
        if (c == sep)
        {
            out.push_back(cur);
            cur.clear();
            continue;
        }
        cur += c;
    }
    out.push_back(cur);
    return out;
}

// The address without its prefix length or port — "1.214.192.59/28" and "1.214.192.59:12929" both
// reduce to the host, which is the only part any comparison here cares about.
std::string bareHost(const std::string& s)
{
    std::string out = s;
    const auto slash = out.find('/');
    if (slash != std::string::npos)
        out = out.substr(0, slash);
    const auto colon = out.find(':');
    // Only strip a port from something that is otherwise dotted-quad; an IPv6 literal is all colons.
    if (colon != std::string::npos && out.find('.') != std::string::npos && out.find(':') == out.rfind(':'))
        out = out.substr(0, colon);
    return out;
}

bool parseV4(const std::string& s, unsigned octets[4])
{
    const auto parts = split(bareHost(s), '.');
    if (parts.size() != 4)
        return false;
    for (std::size_t i = 0; i < 4; ++i)
    {
        if (parts[i].empty() || parts[i].size() > 3)
            return false;
        for (char c : parts[i])
            if (!std::isdigit(static_cast<unsigned char>(c)))
                return false;
        const long v = std::strtol(parts[i].c_str(), nullptr, 10);
        if (v < 0 || v > 255)
            return false;
        octets[i] = static_cast<unsigned>(v);
    }
    return true;
}

}

const char* ifRoleName(IfRole r)
{
    switch (r)
    {
    case IfRole::Wan:
        return "wan";
    case IfRole::Edge:
        return "edge";
    case IfRole::Lan:
        return "lan";
    case IfRole::Loopback:
        return "loopback";
    case IfRole::Tunnel:
        return "tunnel";
    case IfRole::Unknown:
        return "unknown";
    }
    return "unknown";
}

IfRole interfaceRole(const std::string& name, const std::vector<std::string>& addresses, const PortUse& use)
{
    if (name.rfind("loopback", 0) == 0)
        return IfRole::Loopback;
    if (name.rfind("tunnel", 0) == 0)
        return IfRole::Tunnel;
    if (addresses.empty())
        return IfRole::Unknown;
    if (hasPublicAddress(addresses))
        return IfRole::Wan;
    return use.defaultRoute || use.vpn || (use.globalProtect && !use.anotherWayOut) ? IfRole::Edge : IfRole::Lan;
}

bool hasPublicAddress(const std::vector<std::string>& addresses)
{
    return std::any_of(addresses.begin(), addresses.end(), [](const std::string& a) { return !isPrivateV4(a); });
}

const char* peerKindName(PeerKind k)
{
    switch (k)
    {
    case PeerKind::ServiceConnection:
        return "service_connection";
    case PeerKind::RemoteNetwork:
        return "remote_network";
    case PeerKind::External:
        return "external";
    case PeerKind::Unknown:
        return "unknown";
    }
    return "unknown";
}

bool isPrivateV4(const std::string& cidrOrIp)
{
    unsigned o[4] = {0, 0, 0, 0};
    if (!parseV4(cidrOrIp, o))
        return false;

    if (o[0] == 10)
        return true;                                   // 10/8
    if (o[0] == 172 && o[1] >= 16 && o[1] <= 31)
        return true;                                   // 172.16/12
    if (o[0] == 192 && o[1] == 168)
        return true;                                   // 192.168/16
    if (o[0] == 100 && o[1] >= 64 && o[1] <= 127)
        return true;                                   // 100.64/10 CGNAT
    if (o[0] == 169 && o[1] == 254)
        return true;                                   // link-local
    if (o[0] == 127)
        return true;                                   // loopback
    return false;
}

// Prisma Access publishes every tunnel endpoint under gpcloudservice.com, and the labels in between
// are structured rather than decorative:
//
//   sherpain-hq . south-korea . sc . osy5synss5 . gpcloudservice . com
//   south-korea-aspen . rn . nnjy2ycyn . gpcloudservice . com
//
// Reading right to left from the `sc`/`rn` marker is what makes both shapes work with one rule: the
// label after the marker is always the tenant, everything before it is location, however many labels
// the location happens to use.
Peer classifyPeer(const std::string& addr)
{
    Peer p;
    p.addr = addr;
    if (addr.empty())
        return p;

    const std::string host = lower(bareHost(addr));

    unsigned o[4] = {0, 0, 0, 0};
    if (parseV4(host, o))
    {
        p.kind = PeerKind::External;
        p.label = bareHost(addr);
        return p;
    }

    if (host.find("gpcloudservice.com") == std::string::npos)
    {
        // A hostname we cannot place. It is still a real peer and belongs in the picture — it just
        // is not Prisma, and saying so is better than filing it under a fabric it has nothing to do
        // with. `sc-fqdn-eval` and other half-finished entries land here too, correctly.
        p.kind = PeerKind::External;
        p.label = host;
        return p;
    }

    const auto labels = split(host, '.');
    for (std::size_t i = 0; i + 1 < labels.size(); ++i)
    {
        const bool sc = (labels[i] == "sc");
        const bool rn = (labels[i] == "rn");
        if (!sc && !rn)
            continue;

        p.kind = sc ? PeerKind::ServiceConnection : PeerKind::RemoteNetwork;
        p.tenant = labels[i + 1];

        // Everything left of the marker is where it lives. The last of those labels is the region
        // for a Service Connection ("sherpain-hq.south-korea.sc.…"); a Remote Network folds region
        // and SPN into one ("south-korea-aspen.rn.…"), so the whole label is the readable name and
        // the region is only recoverable when a separate label carries it.
        if (i >= 2)
        {
            p.region = labels[i - 1];
            for (std::size_t j = 0; j + 1 < i; ++j)
                p.label += (p.label.empty() ? "" : ".") + labels[j];
        }
        else if (i == 1)
        {
            p.label = labels[0];
        }

        if (p.label.empty())
            p.label = host;
        return p;
    }

    // Under gpcloudservice.com but not an sc/rn endpoint — a portal or gateway hostname, say.
    p.kind = PeerKind::External;
    p.label = host;
    return p;
}

namespace
{

using boost::property_tree::ptree;

json elementToJson(const ptree& node)
{
    json out = json::object();
    for (const auto& [tag, child] : node)
    {
        if (tag == "<xmlattr>")
        {
            // `name` is the identity REST carries as "@name". The others an XML read can add (who
            // changed a candidate value, and when) have no counterpart there.
            if (const auto name = child.get_optional<std::string>("name"))
                out["@name"] = *name;
            continue;
        }
        if (tag == "<xmlcomment>")
            continue;

        json value = elementToJson(child);
        // REST lists these two even when there is only one.
        if (tag == "entry" || tag == "member")
            out[tag].push_back(std::move(value));
        else if (!out.contains(tag))
            out[tag] = std::move(value);
        else
        {
            if (!out[tag].is_array())
                out[tag] = json::array({out[tag]});
            out[tag].push_back(std::move(value));
        }
    }
    return out.empty() ? json(node.data()) : out;
}

}

std::string resourcePath(const json& endpoint)
{
    const std::string path = str(endpoint, "path");
    const auto params = endpoint.find("params");
    if (path.rfind("/api", 0) != 0 || params == endpoint.end() || !params->is_array())
        return path;

    std::string xpath;
    for (const auto& p : *params)
        if (str(p, "name") == "xpath")
            xpath = str(p, "value");

    static constexpr std::pair<const char*, const char*> kResources[] = {
        {"/network/interface/ethernet", "/Network/EthernetInterfaces"},
        {"/network/interface/tunnel/units", "/Network/TunnelInterfaces"},
        {"/network/tunnel/ipsec", "/Network/IPSecTunnels"},
        {"/network/ike/gateway", "/Network/IKEGatewayNetworkProfiles"},
        {"/vsys/entry/address", "/Objects/Addresses"},
        {"/shared/address", "/Objects/Addresses"},
        {"/rulebase/nat/rules", "/Policies/NatRules"},
        {"/rulebase/pbf/rules", "/Policies/PolicyBasedForwardingRules"},
        {"/rulebase/security/rules", "/Policies/SecurityRules"},
        {"/global-protect/global-protect-portal", "/Network/GlobalProtectPortals"},
        {"/global-protect/global-protect-gateway", "/Network/GlobalProtectGateways"},
    };
    for (const auto& [suffix, resource] : kResources)
    {
        const std::string tail = suffix;
        // The container itself, or every entry in it.
        for (const std::string& end : {tail, tail + "/entry"})
            if (xpath.size() >= end.size() && xpath.compare(xpath.size() - end.size(), end.size(), end) == 0)
                return resource;
    }
    return {};
}

json fromConfigXml(const std::string& body)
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

    if (doc.get<std::string>("response.<xmlattr>.status", "") != "success")
        return json::object();

    // An xpath that ends at the container answers <result><ethernet><entry/>…, one that ends at the
    // entries answers <result><entry/>…. A container repeats when the xpath spans several vsys.
    json entries = json::array();
    if (const auto result = doc.get_child_optional("response.result"))
        for (const auto& [tag, child] : *result)
        {
            if (tag == "entry")
                entries.push_back(elementToJson(child));
            else if (tag != "<xmlattr>")
                for (const auto& [innerTag, inner] : child)
                    if (innerTag == "entry")
                        entries.push_back(elementToJson(inner));
        }
    return json{{"result", {{"entry", std::move(entries)}}}};
}

std::string wholeEntries(const std::string& cutBody)
{
    static const std::string kEnd = "</entry>";
    const auto last = cutBody.rfind(kEnd);
    if (last == std::string::npos)
        return {};
    std::string out = cutBody.substr(0, last + kEnd.size());

    std::vector<std::string> open;
    for (std::size_t at = out.find('<'); at != std::string::npos; at = out.find('<', at))
    {
        if (out.compare(at, 9, "<![CDATA[") == 0)
        {
            const auto end = out.find("]]>", at);
            if (end == std::string::npos)
                return {};
            at = end;
            continue;
        }
        const auto end = out.find('>', at);
        if (end == std::string::npos)
            return {};
        if (out[at + 1] == '/')
        {
            if (open.empty())
                return {};
            open.pop_back();
        }
        else if (out[at + 1] != '?' && out[at + 1] != '!' && out[end - 1] != '/')
            open.push_back(out.substr(at + 1, out.find_first_of(" \t\r\n>", at) - at - 1));
        at = end;
    }
    for (auto tag = open.rbegin(); tag != open.rend(); ++tag)
        out += "</" + *tag + ">";
    return out;
}

json entriesOf(const json& doc)
{
    if (!doc.is_object())
        return json::array();

    const json* node = &doc;
    if (doc.contains("result") && doc["result"].is_object())
        node = &doc["result"];

    if (!node->contains("entry"))
        return json::array();

    const json& e = (*node)["entry"];
    if (e.is_array())
        return e;
    if (e.is_object())
        return json::array({e});
    return json::array();
}

std::string str(const json& o, const char* key)
{
    if (!o.is_object() || !o.contains(key) || o[key].is_null())
        return {};
    const auto& v = o[key];
    return v.is_string() ? v.get<std::string>() : v.dump();
}

namespace
{

// The address out of a {"ip":{"ipv4":"…"}} or {"ip":"…"} node — PAN-OS uses both.
std::string ipOf(const json& node)
{
    if (!node.is_object())
        return node.is_string() ? node.get<std::string>() : std::string();
    if (node.contains("ipv4"))
        return str(node, "ipv4");
    if (node.contains("ip"))
        return ipOf(node["ip"]);
    return {};
}

// The {interface, ip} pair that PAN-OS hangs off local-address, portal-config and gateways alike.
void readLocalAddress(const json& node, std::string& iface, std::string& ip)
{
    if (!node.is_object())
        return;
    iface = str(node, "interface");
    if (node.contains("ip"))
        ip = ipOf(node["ip"]);
}

}

std::vector<std::string> interfaceAddresses(const json& entry)
{
    std::vector<std::string> out;
    for (const char* mode : {"layer3", "layer2", "tap", "ha", "virtual-wire"})
    {
        if (!entry.contains(mode) || !entry[mode].is_object())
            continue;
        const json& m = entry[mode];
        if (!m.contains("ip"))
            continue;

        for (const auto& a : entriesOf(m))
        {
            const std::string addr = str(a, "@name");
            if (!addr.empty())
                out.push_back(addr);
        }
        if (!out.empty())
            return out;

        if (m["ip"].is_object())
        {
            for (const auto& a : entriesOf(m["ip"]))
            {
                const std::string addr = str(a, "@name");
                if (!addr.empty())
                    out.push_back(addr);
            }
        }
        if (!out.empty())
            return out;
    }
    return out;
}

std::string interfaceMode(const json& entry)
{
    for (const char* mode : {"layer3", "layer2", "tap", "ha", "virtual-wire", "aggregate-group"})
        if (entry.contains(mode))
            return mode;
    return {};
}

std::string adminState(const json& entry)
{
    if (entry.contains("link-state"))
    {
        const std::string ls = lower(str(entry, "link-state"));
        if (ls.find("down") != std::string::npos)
            return "down";
        if (ls.find("up") != std::string::npos)
            return "up";
    }
    const std::string disabled = str(entry, "disabled");
    if (disabled == "yes" || disabled == "true")
        return "down";
    return "up";
}

std::vector<IkeGateway> readIkeGateways(const json& doc)
{
    std::vector<IkeGateway> out;
    for (const auto& e : entriesOf(doc))
    {
        if (!e.is_object())
            continue;

        IkeGateway g;
        g.name = str(e, "@name");
        if (e.contains("local-address"))
            readLocalAddress(e["local-address"], g.interfaceName, g.localIp);

        // The peer is an address or an FQDN, under its own key either way.
        if (e.contains("peer-address") && e["peer-address"].is_object())
        {
            const json& pa = e["peer-address"];
            std::string addr = str(pa, "ip");
            if (addr.empty())
                addr = str(pa, "fqdn");
            if (addr.empty())
                addr = ipOf(pa);
            g.peer = classifyPeer(addr);
        }

        if (e.contains("protocol") && e["protocol"].is_object())
            g.version = str(e["protocol"], "version");

        out.push_back(std::move(g));
    }
    return out;
}

std::vector<GpPortal> readGpPortals(const json& doc)
{
    std::vector<GpPortal> out;
    for (const auto& e : entriesOf(doc))
    {
        if (!e.is_object())
            continue;

        GpPortal p;
        p.name = str(e, "@name");

        if (e.contains("portal-config") && e["portal-config"].contains("local-address"))
            readLocalAddress(e["portal-config"]["local-address"], p.interfaceName, p.localIp);

        // The gateway list a client is handed. Nested three deep because a portal serves several
        // client configurations and each one names its own gateways; flattened to the union, since
        // the question the picture answers is "which gateways does this portal send users to".
        if (e.contains("client-config") && e["client-config"].is_object() &&
            e["client-config"].contains("configs"))
        {
            for (const auto& cfg : entriesOf(e["client-config"]["configs"]))
            {
                if (!cfg.is_object() || !cfg.contains("gateways"))
                    continue;
                const json& gws = cfg["gateways"];
                for (const char* kind : {"external", "internal"})
                {
                    if (!gws.contains(kind) || !gws[kind].is_object() || !gws[kind].contains("list"))
                        continue;
                    for (const auto& g : entriesOf(gws[kind]["list"]))
                    {
                        if (!g.is_object())
                            continue;
                        const std::string name = str(g, "@name");
                        std::string addr = g.contains("ip") ? ipOf(g["ip"]) : std::string();
                        if (addr.empty())
                            addr = str(g, "fqdn");

                        std::string label = name;
                        if (!addr.empty())
                            label += " @ " + addr;
                        if (label.empty())
                            continue;
                        // The same gateway is normally listed by every client configuration; the
                        // union is what is wanted, not one entry per mention.
                        if (std::find(p.gateways.begin(), p.gateways.end(), label) == p.gateways.end())
                            p.gateways.push_back(label);
                    }
                }
            }
        }

        out.push_back(std::move(p));
    }
    return out;
}

std::vector<GpGateway> readGpGateways(const json& doc)
{
    std::vector<GpGateway> out;
    for (const auto& e : entriesOf(doc))
    {
        if (!e.is_object())
            continue;

        GpGateway g;
        g.name = str(e, "@name");
        if (e.contains("local-address"))
            readLocalAddress(e["local-address"], g.interfaceName, g.localIp);

        const std::string tm = str(e, "tunnel-mode");
        g.tunnelMode = (tm == "yes" || tm == "true");

        // The client IP pools, which are the only part of a gateway that shows up as routing on the
        // LAN side — worth carrying because "where do VPN users appear from" is a real question.
        g.tunnelInterface = str(e, "remote-user-tunnel");
        if (e.contains("remote-user-tunnel-configs"))
        {
            const auto membersOf = [](const json& o, const char* key)
            {
                std::vector<std::string> list;
                const auto at = o.find(key);
                if (at == o.end() || !at->is_object() || !at->contains("member"))
                    return list;
                const json& m = (*at)["member"];
                for (const auto& v : m.is_array() ? m : json::array({m}))
                    if (v.is_string())
                        list.push_back(v.get<std::string>());
                return list;
            };
            std::size_t groups = 0, split = 0;
            for (const auto& c : entriesOf(e["remote-user-tunnel-configs"]))
            {
                if (!c.is_object())
                    continue;
                ++groups;
                for (auto& p : membersOf(c, "ip-pool"))
                    g.pools.push_back(std::move(p));

                const auto st = c.find("split-tunneling");
                const auto routes = st != c.end() && st->is_object() ? membersOf(*st, "access-route") : std::vector<std::string>{};
                if (!routes.empty() && std::find(routes.begin(), routes.end(), "0.0.0.0/0") == routes.end())
                    ++split;
                for (const auto& r : routes)
                    if (std::find(g.access.begin(), g.access.end(), r) == g.access.end())
                        g.access.push_back(r);
            }
            g.everything = groups == 0 || split < groups;
        }

        out.push_back(std::move(g));
    }
    return out;
}

}
