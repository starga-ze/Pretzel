#include "service/collection/CollectionService.h"

#include "db/Database.h"
#include "service/collection/PbUserRequestProjection.h"
#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <nlohmann/json.hpp>

#include <chrono>
#include <cstdint>
#include <string>

namespace pz::engined
{

using json = nlohmann::json;

namespace
{
std::string intFieldAsText(const nlohmann::json& root, const char* key)
{
    if (!root.contains(key) || !root[key].is_number())
        return {};
    return std::to_string(root[key].get<std::int64_t>());
}

constexpr int kRetentionDays = 14;

constexpr int kBodiesPerStream = 50;

constexpr auto kPruneInterval = std::chrono::hours(1);

}

void CollectionService::handleEvent(EnginedServiceManager& serviceManager, const CollectionEvent& event)
{
    (void)serviceManager;

    switch (event.type())
    {
    case CollectionEventType::ReceiveSample:
        onSample(event);
        break;

    default:
        LOG_WARN("Collection event dropped: unhandled type (type={})", static_cast<std::uint32_t>(event.type()));
        break;
    }
}

void CollectionService::onSample(const CollectionEvent& event)
{
    const pz::ipc::IpcMessage* msg = event.message();
    if (!msg || msg->getPayload().empty())
    {
        LOG_WARN("Collection sample dropped: message carries no payload");
        return;
    }

    const auto& pl = msg->getPayload();
    storeSample(std::string(reinterpret_cast<const char*>(pl.data()), pl.size()));
}

void CollectionService::storeSample(const std::string& payloadJson)
{
    json root;
    try
    {
        root = json::parse(payloadJson);
    }
    catch (const std::exception& e)
    {
        LOG_WARN("Collection sample dropped: payload is not valid JSON (error={})", e.what());
        return;
    }

    const std::string connectorOid = root.value("connector_oid", std::string());
    const std::string endpointOid = root.value("endpoint_oid", std::string());
    if (connectorOid.empty() || endpointOid.empty())
    {
        LOG_WARN("Collection sample dropped: connector or endpoint oid missing");
        return;
    }

    const bool ok = root.value("ok", false);
    const bool truncated = root.value("truncated", false);
    const std::string httpStatus = intFieldAsText(root, "http_status");
    const std::string latencyMs = intFieldAsText(root, "latency_ms");
    const std::string bytes = intFieldAsText(root, "bytes");
    const std::string respBody = root.value("body", std::string());
    const std::string error = root.value("error", std::string());

    const bool wrote = pz::db::Database::instance().exec(
        "INSERT INTO api_collection "
        "(connector_oid, endpoint_oid, ok, http_status, latency_ms, bytes, truncated, body, error) "
        "VALUES ($1, $2, $3::boolean, NULLIF($4,'')::int, NULLIF($5,'')::int, NULLIF($6,'')::int, "
        "$7::boolean, NULLIF($8,''), NULLIF($9,''))",
        {connectorOid, endpointOid, ok ? "true" : "false", httpStatus, latencyMs, bytes, truncated ? "true" : "false",
         respBody, error});

    if (wrote)
        LOG_DEBUG("Collection sample stored (connector={}, endpoint={}, ok={}, http_status={}, bytes={})", connectorOid,
                  endpointOid, ok, httpStatus.empty() ? "-" : httpStatus, bytes.empty() ? "-" : bytes);
    static pz::util::LogThrottle s_writeThrottle{std::chrono::seconds(60)};
    if (!wrote && s_writeThrottle.allow())
        LOG_ERROR("Collection sample lost: api_collection write failed — check the database (connector={}, "
                  "endpoint={}, suppressed={})",
                  connectorOid, endpointOid, s_writeThrottle.suppressed());

    if (wrote && ok)
        pbuserrequest::projectSample(connectorOid, endpointOid, respBody);

    pruneIfDue();
}

void CollectionService::pruneIfDue()
{
    const auto now = std::chrono::steady_clock::now();
    if (now - m_lastPrune < kPruneInterval)
        return;

    m_lastPrune = now;
    prune();
}

void CollectionService::prune()
{
    auto& db = pz::db::Database::instance();

    db.exec("DELETE FROM api_collection WHERE collected_at < now() - ($1 || ' days')::interval",
            {std::to_string(kRetentionDays)});

    db.exec("UPDATE api_collection SET body = NULL, body_aged = true WHERE oid IN ("
            "  SELECT oid FROM ("
            "    SELECT oid, row_number() OVER (PARTITION BY connector_oid, endpoint_oid "
            "                                   ORDER BY collected_at DESC) AS rn"
            "    FROM api_collection WHERE body IS NOT NULL"
            "  ) ranked WHERE rn > $1::int)",
            {std::to_string(kBodiesPerStream)});

    LOG_DEBUG("Collection history pruned (retention={}d, bodies_per_stream={})", kRetentionDays, kBodiesPerStream);
}

}
