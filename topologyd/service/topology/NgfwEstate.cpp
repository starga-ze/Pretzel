#include "service/topology/NgfwEstate.h"

#include "service/topology/NgfwModel.h"

#include <algorithm>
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

bool isFabric(const std::string& kind)
{
    return kind == "service_connection" || kind == "remote_network";
}

// Every plain IPv4 string in a tenant's egress document. Its nesting differs by service type, and
// all of it is address space that tenant publishes.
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
    for (const auto& d : devices)
    {
        if (!d.is_object() || !d.contains("interfaces") || !d["interfaces"].is_object())
            continue;
        for (const auto& i : d["interfaces"].value("list", json::array()))
            for (const auto& a : i.value("addresses", json::array()))
            {
                const std::string ip = a.is_string() ? host(a.get<std::string>()) : std::string();
                // First interface to claim an address keeps it. A duplicate across two firewalls is
                // a misconfiguration in the estate, not something to resolve by picking the later one.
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

    std::unordered_map<std::string, std::string> fabric;   // published address -> tenant name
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
                continue;   // the firewall's own IKE gateway already names this attachment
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
    std::unordered_map<std::string, std::string> byMgmt;   // management address -> device oid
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

// Which end is the hub, decided from the links rather than declared by an operator. Two real
// deployments have to be told apart and they are mirror images:
//
//   sase_hub   every firewall has its own Service Connection to the same tenant. The fabric is
//              the centre and the firewalls are spokes around it — the common Prisma design.
//   ngfw_hub   one firewall holds the connections and the others reach the fabric through it.
//              That firewall is the centre; it is a classic hub-and-spoke with an on-prem core.
//
// The test is where the fan-out is. Count firewalls per tenant, and connections per firewall: a
// tenant reached by several firewalls is a hub tenant; a firewall holding several tenants'
// connections while its siblings hold none is a hub firewall. Neither, and it is flat.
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
    for (const std::size_t keep : {200u, 100u, 50u, 20u, 5u})
    {
        if (model.dump().size() <= maxBytes)
            return;
        for (auto& d : model["ngfw"]["devices"])
            for (const char* part : {"interfaces", "tunnels", "ike"})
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
