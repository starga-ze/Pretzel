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

// Which end is the hub; see the definition.
nlohmann::json shapeOf(const nlohmann::json& ngfw);

// Shorten the longest lists until the serialised model fits. The IPC frame has a hard ceiling, and
// past it the page would get nothing at all; the totals beside each list stay right.
void fitWithin(nlohmann::json& model, std::size_t maxBytes);

}
