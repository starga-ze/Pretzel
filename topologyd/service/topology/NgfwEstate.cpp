#include "service/topology/NgfwEstate.h"

#include "service/topology/NgfwModel.h"

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <set>
#include <utility>
#include <vector>

namespace pz::topologyd::ngfw
{

using json = nlohmann::json;

namespace
{

std::string host(const std::string& address)
{
    return address.substr(0, address.find('/'));
}

bool isStandby(const json& device)
{
    return device.is_object() && device.contains("ha") && device["ha"].value("enabled", false) &&
           str(device["ha"], "state") == "passive";
}

std::uint64_t networkOf(const std::string& address)
{
    unsigned a = 0, b = 0, c = 0, d = 0, prefix = 0;
    if (std::sscanf(address.c_str(), "%u.%u.%u.%u/%u", &a, &b, &c, &d, &prefix) != 5 || a > 255 || b > 255 ||
        c > 255 || d > 255 || prefix == 0 || prefix > 31)
        return 0;
    const std::uint32_t ip = a << 24 | b << 16 | c << 8 | d;
    return static_cast<std::uint64_t>(prefix) << 32 | (ip & (~std::uint32_t{0} << (32 - prefix)));
}

bool isFabric(const std::string& kind)
{
    return kind == "service_connection" || kind == "remote_network";
}

void collectAddresses(const json& node, const std::string& tenant, std::unordered_map<std::string, std::string>& out)
{
    if (node.is_string())
    {
        const auto& s = node.get_ref<const std::string&>();
        if (s.size() >= 7 && s.size() <= 15 && std::count(s.begin(), s.end(), '.') == 3 &&
            s.find_first_not_of("0123456789.") == std::string::npos)
            out.emplace(s, tenant);
        return;
    }
    if (node.is_structured())
        for (const auto& child : node)
            collectAddresses(child, tenant, out);
}

}

std::unordered_map<std::string, AddressOwner> addressOwners(const json& devices)
{
    std::unordered_map<std::string, AddressOwner> owners;
    for (const bool standby : {false, true})
        for (const auto& d : devices)
        {
            if (!d.is_object() || isStandby(d) != standby || !d.contains("interfaces") || !d["interfaces"].is_object())
                continue;
            for (const auto& i : d["interfaces"].value("list", json::array()))
                for (const auto& a : i.value("addresses", json::array()))
                {
                    const std::string ip = a.is_string() ? host(a.get<std::string>()) : std::string();
                    if (!ip.empty())
                        owners.emplace(ip, AddressOwner{str(d, "oid"), str(d, "name"), str(i, "name")});
                }
        }
    return owners;
}

void resolvePeers(json& model)
{
    json& links = model["ngfw"]["links"];
    const auto owners = addressOwners(model["ngfw"]["devices"]);

    std::unordered_map<std::string, std::string> fabric;
    for (const auto& t : model["sase"]["tenants"])
        if (t.contains("egress"))
            collectAddresses(t["egress"], str(t, "name"), fabric);

    std::set<std::string> onServiceConnection;
    for (auto& l : links)
    {
        if (str(l, "kind") == "service_connection")
            onServiceConnection.insert(str(l, "device"));
        if (str(l, "kind") != "external")
            continue;

        const std::string peer = host(str(l, "peer"));
        const auto owner = owners.find(peer);
        if (owner != owners.end() && owner->second.oid != str(l, "device"))
        {
            l["kind"] = "managed";
            l["label"] = owner->second.name;
            l["peer_device"] = owner->second.oid;
            continue;
        }
        const auto tenant = fabric.find(peer);
        if (tenant != fabric.end())
        {
            l["kind"] = "remote_network";
            l["tenant"] = tenant->second;
        }
    }

    for (const auto& t : model["sase"]["tenants"])
    {
        if (!t.contains("sc") || !t["sc"].is_object())
            continue;
        for (const auto& c : t["sc"].value("connections", json::array()))
        {
            const std::string device = str(c, "linked_device");
            if (device.empty() || onServiceConnection.count(device))
                continue;
            links.push_back({{"device", device},
                             {"device_name", str(c, "linked_device_name")},
                             {"site", str(t, "site")},
                             {"interface", str(c, "linked_interface")},
                             {"local_ip", str(c, "peer_ip")},
                             {"gateway", str(c, "ike_gateway")},
                             {"tunnel", ""},
                             {"state", ""},
                             {"kind", "service_connection"},
                             {"peer", str(c, "name")},
                             {"label", str(c, "name")},
                             {"region", str(c, "region")},
                             {"tenant", str(t, "name")}});
        }
    }
}

void pairHa(json& devices)
{
    std::unordered_map<std::string, std::string> byMgmt;
    for (const auto& d : devices)
    {
        byMgmt.emplace(host(str(d, "target")), str(d, "oid"));
        if (d.contains("system"))
            byMgmt.emplace(host(str(d["system"], "mgmt_ip")), str(d, "oid"));
        if (d.contains("ha"))
            byMgmt.emplace(host(str(d["ha"], "mgmt_ip")), str(d, "oid"));
    }
    byMgmt.erase("");

    for (auto& d : devices)
    {
        if (!d.contains("ha") || !d["ha"].value("enabled", false))
            continue;
        const auto peer = byMgmt.find(host(str(d["ha"], "peer_ip")));
        if (peer != byMgmt.end() && peer->second != str(d, "oid"))
            d["ha"]["peer_device"] = peer->second;
    }
}

void pairTunnels(json& ngfw)
{
    json& links = ngfw["links"];
    ngfw["pairs"] = json::array();

    std::set<std::string> standby;
    std::unordered_map<std::string, std::string> nameOf;
    std::unordered_map<std::string, std::uint64_t> network;
    for (const auto& d : ngfw["devices"])
    {
        const std::string oid = str(d, "oid");
        nameOf[oid] = str(d, "name");
        if (isStandby(d))
            standby.insert(oid);
        if (d.contains("interfaces") && d["interfaces"].is_object())
            for (const auto& i : d["interfaces"].value("list", json::array()))
                for (const auto& a : i.value("addresses", json::array()))
                    if (const auto net = a.is_string() ? networkOf(a.get<std::string>()) : 0)
                        network.emplace(oid + '\x1f' + str(i, "name"), net);
    }

    struct End
    {
        std::size_t link;
        std::string device, local, peer, localId, peerId;
        std::uint64_t net{0};
        bool taken{false};
    };
    std::vector<End> ends;
    std::unordered_map<std::string, std::vector<std::size_t>> byLocal;
    for (std::size_t i = 0; i < links.size(); ++i)
    {
        const json& l = links[i];
        const std::string kind = str(l, "kind"), device = str(l, "device");
        if (str(l, "tunnel").empty() || isFabric(kind) || standby.count(device))
            continue;
        End e{i, device, host(str(l, "local_ip")), host(str(l, "peer")), str(l, "local_id"), str(l, "peer_id")};
        const auto net = network.find(device + '\x1f' + str(l, "tunnel_interface"));
        e.net = net == network.end() ? 0 : net->second;
        byLocal[e.local].push_back(ends.size());
        ends.push_back(std::move(e));
    }

    struct Match
    {
        int strength;
        std::size_t a, b;
    };
    std::vector<Match> matches;
    for (std::size_t a = 0; a < ends.size(); ++a)
    {
        const auto hit = byLocal.find(ends[a].peer);
        if (ends[a].peer.empty() || hit == byLocal.end())
            continue;
        for (const std::size_t b : hit->second)
        {
            if (ends[a].device == ends[b].device)
                continue;
            const bool mutual = ends[b].peer == ends[a].local;
            const bool subnet = ends[a].net != 0 && ends[a].net == ends[b].net;
            const bool identity = !ends[b].peerId.empty() &&
                                  (ends[b].peerId == ends[a].localId || ends[b].peerId == ends[a].local);
            if (mutual || subnet || identity)
                matches.push_back({(mutual ? 4 : 0) + (identity ? 2 : 0) + (subnet ? 1 : 0), a, b});
        }
    }
    std::stable_sort(matches.begin(), matches.end(),
                     [](const Match& x, const Match& y) { return x.strength > y.strength; });

    const auto endJson = [&links](const End& e)
    {
        const json& l = links[e.link];
        json out = json::object();
        for (const char* key :
             {"device", "device_name", "interface", "local_ip", "tunnel", "tunnel_interface", "state", "up", "total"})
            if (l.contains(key))
                out[key] = l[key];
        return out;
    };
    const auto claim = [&](End& mine, const End& other)
    {
        json& l = links[mine.link];
        mine.taken = true;
        l["kind"] = "managed";
        l["peer_device"] = other.device;
        l["label"] = nameOf[other.device];
    };
    for (const Match& m : matches)
    {
        End &a = ends[m.a], &b = ends[m.b];
        if (a.taken || b.taken)
            continue;
        claim(a, b);
        claim(b, a);
        ngfw["pairs"].push_back({{"a", endJson(a)}, {"b", endJson(b)}});
    }

    const auto owners = addressOwners(ngfw["devices"]);
    for (const End& e : ends)
    {
        const auto owner = owners.find(e.peer);
        if (e.taken || str(links[e.link], "kind") != "managed" || owner == owners.end())
            continue;
        ngfw["pairs"].push_back({{"a", endJson(e)},
                                 {"b", {{"device", owner->second.oid},
                                        {"device_name", owner->second.name},
                                        {"interface", owner->second.iface},
                                        {"local_ip", e.peer},
                                        {"tunnel", ""},
                                        {"tunnel_interface", ""},
                                        {"state", ""}}}});
    }
}

json shapeOf(const json& ngfw)
{
    std::unordered_map<std::string, std::set<std::string>> devicesPerTenant;
    std::unordered_map<std::string, int> linksPerDevice;
    for (const auto& l : ngfw["links"])
    {
        if (!isFabric(str(l, "kind")))
            continue;
        ++linksPerDevice[str(l, "device")];
        devicesPerTenant[str(l, "tenant")].insert(str(l, "device"));
    }

    std::size_t widest = 0;
    json tenants = json::object();
    for (const auto& [tenant, devices] : devicesPerTenant)
    {
        widest = std::max(widest, devices.size());
        tenants[tenant.empty() ? "unknown" : tenant] = devices;
    }
    int busiest = 0;
    for (const auto& entry : linksPerDevice)
        busiest = std::max(busiest, entry.second);

    std::string kind = "flat";
    if (widest >= 2)
        kind = "sase_hub";
    else if (linksPerDevice.size() == 1 && busiest >= 2 && ngfw["devices"].size() > 1)
        kind = "ngfw_hub";
    else if (!linksPerDevice.empty())
        kind = "edge";

    return {{"kind", kind},
            {"tenants", std::move(tenants)},
            {"fabric_devices", linksPerDevice.size()},
            {"max_links_per_device", busiest}};
}

void fitWithin(json& model, std::size_t maxBytes)
{
    const auto cut = [](json& block, std::size_t keep)
    {
        if (!block.is_object() || !block.contains("list") || block["list"].size() <= keep)
            return;
        json& list = block["list"];
        list.erase(list.begin() + static_cast<json::difference_type>(keep), list.end());
        block["cut"] = true;
    };
    for (const std::size_t keep : {800u, 400u, 150u, 0u})
    {
        if (model.dump().size() <= maxBytes)
            return;
        for (auto& d : model["ngfw"]["devices"])
        {
            if (d.contains("security"))
                cut(d["security"], keep);
            if (d.contains("routing") && d["routing"].contains("routes"))
                for (auto& r : d["routing"]["routes"])
                    cut(r, keep / 4);
        }
    }
    for (const std::size_t keep : {200u, 100u, 50u, 20u, 5u})
    {
        if (model.dump().size() <= maxBytes)
            return;
        for (auto& d : model["ngfw"]["devices"])
            for (const char* part : {"interfaces", "tunnels", "ike", "nat"})
            {
                if (!d.contains(part) || !d[part].contains("list") || d[part]["list"].size() <= keep)
                    continue;
                json& list = d[part]["list"];
                list.erase(list.begin() + static_cast<json::difference_type>(keep), list.end());
                d[part]["cut"] = true;
            }
    }
}

}
