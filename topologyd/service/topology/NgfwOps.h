#pragma once

#include <nlohmann/json.hpp>

#include <string>

namespace pz::topologyd::ngfw
{

// The firewall's operational answers: what the box is doing, where NgfwModel reads what it is
// configured to do. Pure functions of one XML API response each, for the same reason as NgfwModel.
enum class Op
{
    None,
    System,       // model, serial, version, uptime
    Resources,    // management-plane CPU, from the `top` output PAN-OS returns as text
    Dataplane,    // per-core load
    Session,      // session count and throughput
    Interfaces,   // zone, virtual router, runtime address, link state
    Ha,
    License,
    GpStats,      // connected GlobalProtect users
    GpGateways,   // the port, address and tunnel interface each GlobalProtect gateway runs on
    VpnFlow,      // whether each IPSec tunnel is up, and the peer address it runs to
    VpnGateways,  // the addresses and identities of each IKE gateway
    Routes,       // the default routes of every router, and the networks behind each interface
};

// Which of these an endpoint asks for, read from its `cmd` parameter.
Op opOf(const nlohmann::json& endpoint);

// The facts in one response. A field the device did not answer is absent, never zero: "0 sessions"
// and "sessions unknown" are different things to draw. Empty when the body cannot be read at all.
nlohmann::json readOp(Op op, const std::string& body);

// The running list by tunnel, {name: {state, up, total, peer, local, outer, inner}}. PAN-OS lists a
// tunnel with proxy IDs once per ID, as "name:id"; here it is one tunnel, `up` of `total` IDs.
//   up       every ID is
//   partial  some are
//   idle     none, and none has ever been negotiated: a standby path, or no traffic for it yet
//   down     none, and at least one was up before
nlohmann::json tunnelRuns(const nlohmann::json& flowList);

}
