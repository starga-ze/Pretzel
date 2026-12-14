#pragma once

#include <nlohmann/json.hpp>

#include <string>
#include <unordered_map>
#include <vector>

namespace pz::topologyd::ngfw
{

// Which way inside traffic leaves a firewall, worked out from what decides it: the default routes of
// the router its port is in, the policy-based forwarding rules that overrule them, and the NAT rule
// that then picks the address it leaves with. Pure functions, for the same reason as NgfwModel.

// Address objects by name, with the address each stands for. Rules name objects as often as they
// write addresses. Ranges keep their dash; an FQDN or a wildcard has no address to give.
using Addresses = std::unordered_map<std::string, std::string>;
void readAddresses(const nlohmann::json& doc, Addresses& out);

// The NAT rules, in order: [{name, from, to, interface, source, destination, service, disabled,
// snat, dnat}]. `snat` is {kind, addresses} with kind "interface", "pool" or "static", and is absent
// on a rule that leaves the source alone. `dnat` is {address, port}. Objects are replaced by what they
// stand for; a name that is still a name is a group, or an object that is not collected.
nlohmann::json readNatRules(const nlohmann::json& doc, const Addresses& objects = {});

// The policy-based forwarding rules that send traffic out of a port, in order: [{name, from, source,
// destination, interface, nexthop, all, disabled}]. `from` holds zones or interfaces. `all` is
// whether every application and service counts.
nlohmann::json readPbfRules(const nlohmann::json& doc, const Addresses& objects = {});

// The security rules, in order: [{name, from, to, source, destination, application, service, action,
// disabled}]. Lists are the members as written ("any" stays "any"); objects become what they stand for.
// The two default rules PAN-OS keeps outside the rulebase are not in it.
nlohmann::json readSecurityRules(const nlohmann::json& doc, const Addresses& objects = {});

// The address the outside knows `address` by: {address, rule, rules: [{rule, service, port}]} from the
// destination NAT rules that lead to it from one of the outside zones, or null. A GlobalProtect portal
// on an inside address is reached this way, over HTTPS and then often over IPSec by a second rule; the
// one for HTTPS is the one named first.
nlohmann::json publishedAs(const nlohmann::json& nat, const std::string& address,
                           const std::vector<std::string>& outsideZones);

// Destination NAT rules whose target is a name nothing here could resolve.
int unresolvedTargets(const nlohmann::json& nat);

struct PathInputs
{
    const nlohmann::json& interfaces;   // the composed list: name, zone, router, role, addresses
    const nlohmann::json& routes;       // readOp(Op::Routes), empty when not collected
    const nlohmann::json& nat;
    const nlohmann::json& pbf;
    std::unordered_map<std::string, std::string> outerOf;   // tunnel interface -> the port it leaves by
    std::vector<std::string> gpTunnels;                     // tunnel interfaces GlobalProtect users are on
};

// The ways out to the Internet, best first for each inside port and GlobalProtect tunnel:
//   [{from, router, to, tunnel, by, state, via, nexthop, rule, nat}]
//   to     the port; empty when it is a tunnel and nothing says which port that leaves by
//   by     "route", "pbf", or "nat" when the routing table is not collected and a source NAT rule
//          between the two zones is what says the traffic goes there
//   state  "active", "standby" (a default route that is not in use now) or "some" (a rule for part
//          of the traffic)
//   nat    {rule, kind, addresses, some}; absent when no rule matches. `some` when the rule names
//          something only the firewall can resolve, or covers part of what is behind the port
nlohmann::json pathsOut(const PathInputs& in);

// Where people on a GlobalProtect tunnel get to: {internet, online, inside: [{to, tunnel, zone, networks, total,
// nat}], unrouted}. With `everything` in the tunnel that is the Internet and every network behind the
// tunnel's router; otherwise only what `access` names, each by the longest route that covers it.
//   internet  whether any of it leaves for the Internet; `online` is which addresses, when not all
//   inside    one per port, or per site tunnel, with the networks reached there
//   unrouted  inside addresses the app is told to send here that no route covers
// It is what routing and NAT say. Whether the security policy lets it through is not looked at.
nlohmann::json reachOf(const PathInputs& in, const std::string& tunnel, bool everything,
                       const std::vector<std::string>& access);

}
