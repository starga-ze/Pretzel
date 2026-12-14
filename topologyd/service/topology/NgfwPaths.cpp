#include "service/topology/NgfwPaths.h"

#include "service/topology/NgfwModel.h"

#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <optional>
#include <set>
#include <utility>

namespace pz::topologyd::ngfw
{

using json = nlohmann::json;

namespace
{

// A <member> list, whichever way it was written: a list, one object, or a bare value.
json members(const json& node)
{
    const json& list = node.is_object() && node.contains("member") ? node["member"] : node;
    json out = json::array();
    if (list.is_array())
    {
        for (const auto& m : list)
            if (m.is_string() && !m.get<std::string>().empty())
                out.push_back(m);
    }
    else if (list.is_string() && !list.get<std::string>().empty())
        out.push_back(list);
    return out;
}

json membersAt(const json& o, const char* key)
{
    const auto it = o.find(key);
    return it == o.end() ? json::array() : members(*it);
}

// What a rule's member stands for. One address is written without its /32.
std::string resolved(const std::string& name, const Addresses& objects)
{
    const auto it = objects.find(name);
    std::string out = it == objects.end() ? name : it->second;
    if (out.size() > 3 && out.compare(out.size() - 3, 3, "/32") == 0)
        out.resize(out.size() - 3);
    return out;
}

json addressesAt(const json& o, const char* key, const Addresses& objects)
{
    json out = membersAt(o, key);
    for (auto& m : out)
        m = resolved(m.get<std::string>(), objects);
    return out;
}

bool has(const json& list, const std::string& value)
{
    return std::find(list.begin(), list.end(), value) != list.end();
}

// An empty list means the element was not written, which PAN-OS reads as any.
bool anyOr(const json& list, const std::string& value)
{
    return list.empty() || has(list, "any") || has(list, value);
}

bool disabled(const json& rule)
{
    const std::string v = str(rule, "disabled");
    return v == "yes" || v == "true";
}

std::string withoutMask(const std::string& address)
{
    return address.substr(0, address.find('/'));
}

using Range = std::pair<std::uint32_t, std::uint32_t>;

std::optional<std::uint32_t> v4(const std::string& s)
{
    std::uint32_t out = 0;
    const char* at = s.c_str();
    for (int i = 0; i < 4; ++i)
    {
        char* end = nullptr;
        if (*at < '0' || *at > '9')
            return std::nullopt;
        const long part = std::strtol(at, &end, 10);
        if (part > 255 || *end != (i < 3 ? '.' : '\0'))
            return std::nullopt;
        out = (out << 8) | static_cast<std::uint32_t>(part);
        at = end + 1;
    }
    return out;
}

// "10.0.0.0/8", "10.0.0.1" or "10.0.0.1-10.0.0.9". Nothing when it is the name of an object.
std::optional<Range> rangeOf(const std::string& s)
{
    if (const auto dash = s.find('-'); dash != std::string::npos)
    {
        const auto a = v4(s.substr(0, dash)), b = v4(s.substr(dash + 1));
        return a && b ? std::optional<Range>({*a, *b}) : std::nullopt;
    }
    const auto slash = s.find('/');
    const auto ip = v4(s.substr(0, slash));
    if (!ip)
        return std::nullopt;
    const int bits = slash == std::string::npos ? 32 : std::atoi(s.c_str() + slash + 1);
    const std::uint32_t mask = bits <= 0 ? 0 : bits >= 32 ? ~0u : ~0u << (32 - bits);
    return Range{*ip & mask, (*ip & mask) | ~mask};
}

enum class Match { No, Some, All };

// How much of what is behind a port a rule's source covers.
Match sourceMatch(const json& source, const std::vector<Range>& networks)
{
    if (source.empty() || has(source, "any"))
        return Match::All;
    bool some = false, named = false;
    std::vector<bool> covered(networks.size(), false);
    for (const auto& member : source)
    {
        const auto r = rangeOf(member.get<std::string>());
        if (!r)
        {
            named = true;
            continue;
        }
        for (std::size_t i = 0; i < networks.size(); ++i)
        {
            some = some || (r->first <= networks[i].second && networks[i].first <= r->second);
            covered[i] = covered[i] || (r->first <= networks[i].first && networks[i].second <= r->second);
        }
    }
    if (!networks.empty() && std::all_of(covered.begin(), covered.end(), [](bool c) { return c; }))
        return Match::All;
    return some || named ? Match::Some : Match::No;
}

struct Port
{
    std::string name, zone, router, address;
    std::vector<Range> networks;
};

// The source NAT traffic from one port to another gets: the first rule that takes all of it, or
// failing that the first that takes part. Only rules for any destination, which is what the Internet
// is; one written for a named destination says nothing about the rest. With `towards` it is those
// networks that are asked about instead.
json natFor(const json& rules, const Port& from, const Port& to, const std::vector<Range>& towards = {})
{
    json partly;
    for (const auto& r : rules)
    {
        const std::string out = str(r, "interface");
        if (r.value("disabled", false) || !anyOr(r["from"], from.zone) || !anyOr(r["to"], to.zone) ||
            (towards.empty() && !anyOr(r["destination"], "any")) || (!out.empty() && out != "any" && out != to.name))
            continue;
        Match m = sourceMatch(r["source"], from.networks);
        const Match d = towards.empty() ? Match::All : sourceMatch(r["destination"], towards);
        if (m == Match::No || d == Match::No)
            continue;
        if (d == Match::Some)
            m = Match::Some;
        if (const std::string service = str(r, "service"); !service.empty() && service != "any")
            m = Match::Some;

        json hit = {{"rule", r["name"]}, {"kind", "none"}, {"addresses", json::array()}, {"some", m == Match::Some}};
        if (r.contains("snat"))
        {
            hit["kind"] = r["snat"]["kind"];
            hit["addresses"] = r["snat"]["addresses"];
            if (hit["addresses"].empty() && hit["kind"] == "interface" && !to.address.empty())
                hit["addresses"].push_back(to.address);
        }
        if (m == Match::All)
            return hit;
        if (partly.is_null())
            partly = std::move(hit);
    }
    return partly;
}

struct Way
{
    std::string to, nexthop;
    json via = json::array();
    bool active{false};
};

// Every default route of a router, followed through the routers it hands the traffic to.
void defaultsOf(const json& routes, const std::string& router, bool active, json via, std::vector<Way>& out)
{
    if (via.size() > 4 || has(via, router))
        return;
    via.push_back(router);
    for (const auto& r : routes.value("defaults", json::array()))
    {
        if (str(r, "router") != router)
            continue;
        const bool on = active && r.value("active", false);
        if (const std::string next = str(r, "next_router"); !next.empty())
        {
            defaultsOf(routes, next, on, via, out);
            continue;
        }
        const std::string to = str(r, "interface");
        if (to.empty())
            continue;
        const auto seen = std::find_if(out.begin(), out.end(), [&to](const Way& w) { return w.to == to; });
        if (seen == out.end())
            out.push_back({to, str(r, "nexthop"), via, on});
        else if (on && !seen->active)
            *seen = {to, str(r, "nexthop"), via, on};
    }
}

}

void readAddresses(const json& doc, Addresses& out)
{
    for (const auto& e : entriesOf(doc))
    {
        if (!e.is_object())
            continue;
        std::string address = str(e, "ip-netmask");
        if (address.empty())
            address = str(e, "ip-range");
        if (const std::string name = str(e, "@name"); !name.empty() && rangeOf(address))
            out.emplace(name, address);
    }
}

json publishedAs(const json& nat, const std::string& address, const std::vector<std::string>& outsideZones)
{
    const std::string target = withoutMask(address);
    if (!v4(target))
        return nullptr;

    json best;
    json rules = json::array();
    int rank = 4;
    for (const auto& r : nat)
    {
        if (r.value("disabled", false) || !r.contains("dnat") || withoutMask(str(r["dnat"], "address")) != target)
            continue;
        if (!outsideZones.empty() && std::none_of(outsideZones.begin(), outsideZones.end(),
                                                  [&r](const std::string& z) { return anyOr(r["from"], z); }))
            continue;
        if (r["destination"].empty() || has(r["destination"], "any"))
            continue;
        const std::string port = str(r["dnat"], "port");
        const std::string service = str(r, "service");
        const int at = port == "443" || (port.empty() && service == "service-https") ? 0
                     : port.empty() && (service.empty() || service == "any")          ? 1
                     : port == "4501"                                                 ? 2
                                                                                      : 3;
        rules.push_back({{"rule", r["name"]}, {"service", service}, {"port", port}});
        if (at < rank)
        {
            rank = at;
            best = {{"address", withoutMask(r["destination"][0].get<std::string>())}, {"rule", r["name"]}};
        }
    }
    if (!best.is_null())
        best["rules"] = std::move(rules);
    return best;
}

int unresolvedTargets(const json& nat)
{
    return static_cast<int>(std::count_if(nat.begin(), nat.end(), [](const json& r)
    {
        return !r.value("disabled", false) && r.contains("dnat") && !rangeOf(str(r["dnat"], "address"));
    }));
}

json readNatRules(const json& doc, const Addresses& objects)
{
    json out = json::array();
    for (const auto& e : entriesOf(doc))
    {
        if (!e.is_object())
            continue;
        json row = {{"name", str(e, "@name")},
                    {"from", membersAt(e, "from")},
                    {"to", membersAt(e, "to")},
                    {"source", addressesAt(e, "source", objects)},
                    {"destination", addressesAt(e, "destination", objects)},
                    {"service", str(e, "service")},
                    {"interface", str(e, "to-interface")},
                    {"disabled", disabled(e)}};

        if (const auto st = e.find("source-translation"); st != e.end() && st->is_object())
        {
            json snat = {{"kind", "pool"}, {"addresses", json::array()}};
            if (st->contains("static-ip"))
                snat["kind"] = "static";
            for (const char* way : {"dynamic-ip-and-port", "dynamic-ip", "static-ip"})
            {
                const auto w = st->find(way);
                if (w == st->end() || !w->is_object())
                    continue;
                for (const auto& a : addressesAt(*w, "translated-address", objects))
                    snat["addresses"].push_back(a);
                if (const auto i = w->find("interface-address"); i != w->end() && i->is_object())
                {
                    snat["kind"] = "interface";
                    for (const char* ip : {"ip", "floating-ip"})
                        if (const std::string a = withoutMask(resolved(str(*i, ip), objects)); !a.empty())
                            snat["addresses"].push_back(a);
                }
            }
            row["snat"] = std::move(snat);
        }
        for (const char* key : {"destination-translation", "dynamic-destination-translation"})
            if (const auto dt = e.find(key); dt != e.end() && dt->is_object())
                row["dnat"] = {{"address", resolved(str(*dt, "translated-address"), objects)}, {"port", str(*dt, "translated-port")}};
        out.push_back(std::move(row));
    }
    return out;
}

json readSecurityRules(const json& doc, const Addresses& objects)
{
    json out = json::array();
    for (const auto& e : entriesOf(doc))
    {
        if (!e.is_object())
            continue;
        out.push_back({{"name", str(e, "@name")},
                       {"from", membersAt(e, "from")},
                       {"to", membersAt(e, "to")},
                       {"source", addressesAt(e, "source", objects)},
                       {"destination", addressesAt(e, "destination", objects)},
                       {"application", membersAt(e, "application")},
                       {"service", membersAt(e, "service")},
                       {"action", str(e, "action")},
                       {"disabled", disabled(e)}});
    }
    return out;
}

json readPbfRules(const json& doc, const Addresses& objects)
{
    json out = json::array();
    for (const auto& e : entriesOf(doc))
    {
        if (!e.is_object() || !e.contains("action") || !e["action"].is_object())
            continue;
        const auto fwd = e["action"].find("forward");
        if (fwd == e["action"].end() || !fwd->is_object())
            continue;
        const std::string port = str(*fwd, "egress-interface");
        if (port.empty())
            continue;

        json from = json::array();
        if (const auto f = e.find("from"); f != e.end() && f->is_object())
            for (const char* kind : {"zone", "interface"})
                for (const auto& m : membersAt(*f, kind))
                    from.push_back(m);
        std::string next;
        if (const auto n = fwd->find("nexthop"); n != fwd->end() && n->is_object())
            next = str(*n, "ip-address");

        out.push_back({{"name", str(e, "@name")},
                       {"from", std::move(from)},
                       {"source", addressesAt(e, "source", objects)},
                       {"destination", addressesAt(e, "destination", objects)},
                       {"interface", port},
                       {"nexthop", next},
                       {"all", anyOr(membersAt(e, "application"), "any") && anyOr(membersAt(e, "service"), "any") &&
                                   anyOr(membersAt(e, "source-user"), "any")},
                       {"disabled", disabled(e)}});
    }
    return out;
}

namespace
{

std::unordered_map<std::string, Port> readPorts(const PathInputs& in)
{
    std::unordered_map<std::string, Port> ports;
    const json networks = in.routes.value("networks", json::object());
    for (const auto& i : in.interfaces)
    {
        Port p{str(i, "name"), str(i, "zone"), str(i, "router"), "", {}};
        for (const auto& a : i.value("addresses", json::array()))
        {
            if (const auto r = rangeOf(a.get<std::string>()))
                p.networks.push_back(*r);
            if (p.address.empty())
                p.address = withoutMask(a.get<std::string>());
        }
        if (const auto behind = networks.find(p.name); behind != networks.end())
            for (const auto& n : (*behind)["list"])
                if (const auto r = rangeOf(n.get<std::string>()))
                    p.networks.push_back(*r);
        ports[p.name] = std::move(p);
    }
    return ports;
}

std::string cidr(const Range& r)
{
    const std::uint32_t size = r.second - r.first;   // one less than how many there are
    int bits = 32;
    for (std::uint32_t s = size; s; s >>= 1)
        --bits;
    const auto dotted = [](std::uint32_t a)
    {
        return std::to_string(a >> 24) + '.' + std::to_string(a >> 16 & 255) + '.' + std::to_string(a >> 8 & 255) + '.' + std::to_string(a & 255);
    };
    if ((size & (size + 1)) || (r.first & size))
        return dotted(r.first) + '-' + dotted(r.second);
    return bits == 32 ? dotted(r.first) : dotted(r.first) + '/' + std::to_string(bits);
}

bool covers(const Range& outer, const Range& inner) { return outer.first <= inner.first && inner.second <= outer.second; }

// Private, shared (RFC 6598) or link-local: nothing the Internet could carry.
bool isInside(const Range& r)
{
    static const std::vector<Range> kInside = {*rangeOf("10.0.0.0/8"), *rangeOf("172.16.0.0/12"), *rangeOf("192.168.0.0/16"),
                                               *rangeOf("100.64.0.0/10"), *rangeOf("169.254.0.0/16")};
    return std::any_of(kInside.begin(), kInside.end(), [&r](const Range& k) { return covers(k, r); });
}

}

json reachOf(const PathInputs& in, const std::string& tunnel, bool everything, const std::vector<std::string>& access)
{
    json out = {{"internet", everything}, {"online", json::array()}, {"inside", json::array()}, {"unrouted", json::array()}};
    const auto ports = readPorts(in);
    const auto self = ports.find(tunnel);
    if (self == ports.end())
        return out;
    const Port& from = self->second;

    // What each port of the same router has behind it, in the order the interfaces are listed.
    struct At { std::string name; bool outside; std::vector<Range> reached; };
    std::vector<At> at;
    for (const auto& i : in.interfaces)
    {
        const std::string name = str(i, "name"), role = str(i, "role");
        const Port& p = ports.at(name);
        if (name != tunnel && p.router == from.router && !p.networks.empty() &&
            std::find(in.gpTunnels.begin(), in.gpTunnels.end(), name) == in.gpTunnels.end())
            at.push_back({name, role == "wan" || role == "edge", {}});
    }

    if (everything)
    {
        for (auto& a : at)
            if (!a.outside)
                for (const auto& n : ports.at(a.name).networks)
                    if (!covers(*rangeOf("169.254.0.0/16"), n))   // the link between two tunnel ends
                        a.reached.push_back(n);
    }
    else
    {
        for (const auto& name : access)
        {
            const auto want = rangeOf(name);
            if (!want)
                continue;
            At* best = nullptr;
            Range narrowest{};
            bool found = false;
            for (auto& a : at)
                for (const auto& n : ports.at(a.name).networks)
                {
                    if (covers(n, *want))
                    {
                        if (!best || n.second - n.first < narrowest.second - narrowest.first)
                        {
                            best = &a;
                            narrowest = n;
                        }
                    }
                    else if (covers(*want, n))   // part of what was asked for has a route of its own
                    {
                        a.reached.push_back(n);
                        found = found || !a.outside;
                    }
                }
            if (best)
                best->reached.push_back(*want);
            else if (!isInside(*want))
                out["online"].push_back(name);
            else if (!found)
                out["unrouted"].push_back(name);
        }
    }

    for (auto& a : at)
    {
        // A tunnel with no more than its own address behind it leads nowhere anyone would go.
        const bool site = a.name.rfind("tunnel", 0) == 0;
        const std::size_t own = site && everything ? in.routes.value("networks", json::object()).count(a.name) : 1;
        if (a.reached.empty() || !own)
            continue;
        std::sort(a.reached.begin(), a.reached.end());
        a.reached.erase(std::unique(a.reached.begin(), a.reached.end()), a.reached.end());
        if (a.outside)
        {
            for (const auto& n : a.reached)
                out["online"].push_back(cidr(n));
            continue;
        }

        const Port& to = ports.at(a.name);
        const auto outer = in.outerOf.find(a.name);
        json row = {{"to", !site ? a.name : outer != in.outerOf.end() ? outer->second : ""},
                    {"zone", to.zone},
                    {"total", a.reached.size()},
                    {"networks", json::array()}};
        if (site)
            row["tunnel"] = a.name;
        for (const auto& n : a.reached)
            if (row["networks"].size() < 60)
                row["networks"].push_back(cidr(n));
        if (json nat = natFor(in.nat, from, to, a.reached); !nat.is_null())
            row["nat"] = std::move(nat);
        out["inside"].push_back(std::move(row));
    }
    out["internet"] = everything || !out["online"].empty();
    // Ports before tunnels, and where most of it is first.
    std::stable_sort(out["inside"].begin(), out["inside"].end(), [](const json& a, const json& b)
    {
        return std::make_pair(a.contains("tunnel"), -a["total"].get<int>()) < std::make_pair(b.contains("tunnel"), -b["total"].get<int>());
    });
    return out;
}

json pathsOut(const PathInputs& in)
{
    auto ports = readPorts(in);
    std::vector<std::string> sources, outside;
    for (const auto& i : in.interfaces)
    {
        const std::string name = str(i, "name"), role = str(i, "role");
        if (role == "lan" && !ports[name].address.empty())
            sources.push_back(name);
        else if (role == "wan" || role == "edge")
            outside.push_back(name);
    }
    for (const auto& t : in.gpTunnels)
        if (ports.count(t) && std::find(sources.begin(), sources.end(), t) == sources.end())
            sources.push_back(t);

    json out = json::array();
    for (const auto& name : sources)
    {
        const Port& from = ports[name];
        const auto add = [&](const std::string& to, const char* by, const std::string& state) -> json&
        {
            const auto outer = in.outerOf.find(to);
            const bool tunnel = outer != in.outerOf.end() || to.rfind("tunnel", 0) == 0;
            json way = {{"from", name},
                        {"router", from.router},
                        {"to", outer != in.outerOf.end() ? outer->second : tunnel ? "" : to},
                        {"by", by},
                        {"state", state}};
            if (tunnel)
                way["tunnel"] = to;
            Port egress;
            egress.name = to;
            if (const auto p = ports.find(to); p != ports.end())
                egress = p->second;
            if (json nat = natFor(in.nat, from, egress); !nat.is_null())
                way["nat"] = std::move(nat);
            out.push_back(std::move(way));
            return out.back();
        };

        // Forwarding rules are read before the routing table, and the first that fits ends it.
        bool overruled = false;
        for (const auto& r : in.pbf)
        {
            if (r.value("disabled", false) || !(anyOr(r["from"], from.zone) || has(r["from"], name)))
                continue;
            const Match m = sourceMatch(r["source"], from.networks);
            if (m == Match::No)
                continue;
            const bool all = m == Match::All && r.value("all", false) && anyOr(r["destination"], "any");
            json& way = add(str(r, "interface"), "pbf", all ? "active" : "some");
            way["rule"] = r["name"];
            way["nexthop"] = r["nexthop"];
            if (all)
            {
                overruled = true;
                break;
            }
        }

        std::vector<Way> ways;
        defaultsOf(in.routes, from.router, true, json::array(), ways);
        std::stable_sort(ways.begin(), ways.end(), [](const Way& a, const Way& b) { return a.active > b.active; });
        for (const auto& w : ways)
        {
            json& way = add(w.to, "route", w.active && !overruled ? "active" : "standby");
            way["nexthop"] = w.nexthop;
            way["via"] = w.via;
        }

        // Without a routing table, a source NAT rule from this zone to an outside port's is the word
        // on where its traffic goes: through its own router, or failing that the one that router hands
        // the traffic to.
        if (in.routes.empty() && !overruled)
        {
            std::vector<std::string> same, other;
            for (const auto& to : outside)
                if (const json nat = natFor(in.nat, from, ports[to]); nat.is_object() && nat["kind"] != "none")
                    (ports[to].router == from.router ? same : other).push_back(to);
            for (const auto& to : same.empty() ? other : same)
                add(to, "nat", "active");
        }
    }
    return out;
}

}
