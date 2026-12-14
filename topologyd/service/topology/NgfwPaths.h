#pragma once

#include <nlohmann/json.hpp>

#include <string>
#include <unordered_map>
#include <vector>

namespace pz::topologyd::ngfw
{
using Addresses = std::unordered_map<std::string, std::string>;
void readAddresses(const nlohmann::json& doc, Addresses& out);

nlohmann::json readNatRules(const nlohmann::json& doc, const Addresses& objects = {});

nlohmann::json readPbfRules(const nlohmann::json& doc, const Addresses& objects = {});

nlohmann::json readSecurityRules(const nlohmann::json& doc, const Addresses& objects = {});

nlohmann::json publishedAs(const nlohmann::json& nat, const std::string& address,
                           const std::vector<std::string>& outsideZones);

int unresolvedTargets(const nlohmann::json& nat);

struct PathInputs
{
    const nlohmann::json& interfaces;
    const nlohmann::json& routes;
    const nlohmann::json& nat;
    const nlohmann::json& pbf;
    std::unordered_map<std::string, std::string> outerOf;
    std::vector<std::string> gpTunnels;
};

nlohmann::json pathsOut(const PathInputs& in);

nlohmann::json reachOf(const PathInputs& in, const std::string& tunnel, bool everything,
                       const std::vector<std::string>& access);

}
