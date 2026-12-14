#pragma once

#include "service/topology/TopologyEvent.h"

#include <nlohmann/json.hpp>

#include <cstdint>
#include <string>
#include <unordered_map>
#include <vector>

namespace pz::topologyd
{

class TopologydServiceManager;

struct Stream
{
    std::string connectorOid;
    std::string endpointOid;
    nlohmann::json endpoint;
    long intervalSec{0};
};

struct CollectedSample
{
    std::string body;
    std::string at;
    long ageSec{-1};
    bool ok{false};
    bool lastOk{false};
    bool truncated{false};
    std::string error;
};

struct Collected
{
    std::unordered_map<std::string, std::vector<Stream>> streams;
    std::unordered_map<std::string, CollectedSample> samples;
};

class TopologyService
{
public:
    TopologyService() = default;
    ~TopologyService() = default;

    void handleEvent(TopologydServiceManager& serviceManager, const TopologyEvent& event);

private:
    nlohmann::json compose(const std::string& siteOid);

    nlohmann::json composeSase(const std::string& siteOid, const Collected& collected, nlohmann::json& sources);
    nlohmann::json composeNgfw(const std::string& siteOid, const Collected& collected, nlohmann::json& sources);

    void linkServiceConnections(nlohmann::json& out, nlohmann::json& sources);

    void reply(TopologydServiceManager& sm, std::uint32_t seqNo, const nlohmann::json& model);
};

}
