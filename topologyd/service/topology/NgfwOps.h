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
    VpnFlow,      // whether each IPSec tunnel is up, and the peer address it runs to
};

// Which of these an endpoint asks for, read from its `cmd` parameter.
Op opOf(const nlohmann::json& endpoint);

// The facts in one response. A field the device did not answer is absent, never zero: "0 sessions"
// and "sessions unknown" are different things to draw. Empty when the body cannot be read at all.
nlohmann::json readOp(Op op, const std::string& body);

}
