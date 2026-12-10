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

// Composes one site's infrastructure picture and answers mgmtd with it.
//
// Why this is a daemon and not a function in mgmtd: composition is the whole job. Three unrelated
// vendor documents arrive through the collector — a Prisma egress-IP inventory, a ZTNA connector
// list, a firewall's interfaces and tunnels — and none of them is a topology on its own. Turning
// them into one picture is where the domain knowledge lives, and it is the part that will keep
// growing as more APIs land. mgmtd stays a web server: it asks, it serves what came back.
//
// Nothing here talks to a device. Acquisition belongs to collectord, which holds the credentials and
// the pinned client; this reads what collectord already collected. That means the picture is only as
// fresh as the last collection cycle, which the answer states rather than hides.
//
// The site is the unit. Every device belongs to one, so a site scopes the devices, which scope the
// connectors, which scope the samples — that chain is how `site` becomes a key over a table that has
// no site column of its own.

// One endpoint a connector polls on one device.
struct Stream
{
    std::string connectorOid;
    std::string endpointOid;
    nlohmann::json endpoint;
    long intervalSec{0};
};

// What a stream last gave: its newest good answer, and how its newest attempt went.
struct CollectedSample
{
    std::string body;
    std::string at;
    long ageSec{-1};
    bool ok{false};          // there is a good answer to read
    bool lastOk{false};      // the newest attempt was one
    bool truncated{false};
    std::string error;       // of the newest attempt
};

// The raw material of a composition: the streams of each device in scope, and their samples keyed
// by (connector, endpoint).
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
    // Build the answer for one site ('' = every site).
    nlohmann::json compose(const std::string& siteOid);

    // The two halves of the picture. Separate because they are separate estates that happen to
    // belong to the same customer: the SASE fabric is a service someone else runs, the firewalls are
    // boxes in the customer's own racks. They are not two views of one graph.
    // `collected` is read once per composition and passed to both halves. It carries the response
    // bodies, so scanning it twice would double the only expensive part of this job.
    nlohmann::json composeSase(const std::string& siteOid, const Collected& collected, nlohmann::json& sources);
    nlohmann::json composeNgfw(const std::string& siteOid, const Collected& collected, nlohmann::json& sources);

    // The one place the two estates are joined, and it runs after both are composed because it needs
    // both: a Service Connection's peer address, read off the Prisma side, matched against the
    // addresses configured on the customer's firewalls. When they match, the two ends have named
    // each other and the tunnel is built end to end — see the note on the definition for what that
    // does and does not mean.
    void linkServiceConnections(nlohmann::json& out, nlohmann::json& sources);

    void reply(TopologydServiceManager& sm, std::uint32_t seqNo, const nlohmann::json& model);
};

}
