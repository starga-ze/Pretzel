#pragma once

#include <nlohmann/json.hpp>

#include <string>

namespace pz::topologyd::ngfw
{
enum class Op
{
    None,
    System,
    Resources,
    Dataplane,
    Session,
    Interfaces,
    Ha,
    License,
    GpStats,
    GpGateways,
    VpnFlow,
    VpnGateways,
    Routes,
};

Op opOf(const nlohmann::json& endpoint);

nlohmann::json readOp(Op op, const std::string& body);

nlohmann::json tunnelRuns(const nlohmann::json& flowList);

}
