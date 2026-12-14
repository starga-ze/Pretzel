#pragma once

#include <nlohmann/json.hpp>

#include <cstddef>
#include <string>
#include <unordered_map>

namespace pz::topologyd::ngfw
{
struct AddressOwner
{
    std::string oid;
    std::string name;
    std::string iface;
};

std::unordered_map<std::string, AddressOwner> addressOwners(const nlohmann::json& devices);

void resolvePeers(nlohmann::json& model);

void pairHa(nlohmann::json& devices);

void pairTunnels(nlohmann::json& ngfw);

nlohmann::json shapeOf(const nlohmann::json& ngfw);

void fitWithin(nlohmann::json& model, std::size_t maxBytes);

}
