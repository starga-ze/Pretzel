#pragma once

#include <nlohmann/json.hpp>

#include <cstddef>
#include <string>
#include <unordered_map>

namespace pz::topologyd::ngfw
{

// What can only be said about the firewalls together, once each has been read on its own. Pure
// functions over the composed model ({"sase":…,"ngfw":{"devices","links"}}).

struct AddressOwner
{
    std::string oid;
    std::string name;
    std::string iface;
};

// Every interface address in scope, without its prefix length, and the firewall it sits on.
std::unordered_map<std::string, AddressOwner> addressOwners(const nlohmann::json& devices);

// Say what the far end of each link is, beyond the address the firewall gives for it: another
// firewall in scope ("managed"), or an address a Prisma tenant in scope publishes. And add the
// Service Connections that only the Prisma side reports, so a firewall whose IKE gateways are not
// collected still shows its attachment.
void resolvePeers(nlohmann::json& model);

// Point each member of an HA pair at the other when both are in scope (ha.peer_device).
void pairHa(nlohmann::json& devices);

// The tunnels that run between two firewalls in scope, each once with both of its ends:
// ngfw.pairs = [{"a": end, "b": end}], an end being {device, device_name, interface, local_ip,
// tunnel, tunnel_interface, state, up, total}. The far end's `tunnel` is empty when that firewall
// does not report one. A link whose far end is found this way becomes "managed" like the ones
// resolvePeers finds by address.
void pairTunnels(nlohmann::json& ngfw);

// Which end is the hub; see the definition.
nlohmann::json shapeOf(const nlohmann::json& ngfw);

// Shorten the longest lists until the serialised model fits. The IPC frame has a hard ceiling, and
// past it the page would get nothing at all; the totals beside each list stay right.
void fitWithin(nlohmann::json& model, std::size_t maxBytes);

}
