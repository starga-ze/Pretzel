#include "service/advisory/AdvisoryService.h"

#include "db/Database.h"
#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <nlohmann/json.hpp>

#include <cstdint>
#include <string>
#include <vector>

namespace pz::engined
{

using json = nlohmann::json;

namespace
{
std::string textArray(const json& values)
{
    std::string out = "{";
    bool first = true;
    for (const auto& v : values)
    {
        if (!v.is_string())
            continue;
        if (!first)
            out += ',';
        first = false;
        out += '"';
        for (const char c : v.get<std::string>())
        {
            if (c == '"' || c == '\\')
                out += '\\';
            out += c;
        }
        out += '"';
    }
    out += '}';
    return out;
}

std::string numField(const json& root, const char* key)
{
    if (!root.contains(key) || !root[key].is_number())
        return {};
    return std::to_string(root[key].get<double>());
}

std::string strField(const json& root, const char* key)
{
    return root.contains(key) && root[key].is_string() ? root[key].get<std::string>() : std::string();
}

}

void AdvisoryService::handleEvent(EnginedServiceManager& serviceManager, const AdvisoryEvent& event)
{
    (void)serviceManager;

    switch (event.type())
    {
    case AdvisoryEventType::ReceiveUpdate:
        onUpdate(event);
        break;

    default:
        LOG_WARN("Advisory event dropped: unhandled type (type={})", static_cast<std::uint32_t>(event.type()));
        break;
    }
}

void AdvisoryService::onUpdate(const AdvisoryEvent& event)
{
    const pz::ipc::IpcMessage* msg = event.message();
    if (!msg || msg->getPayload().empty())
    {
        LOG_WARN("Advisory update dropped: message carries no payload");
        return;
    }

    const auto& pl = msg->getPayload();
    storeBatch(std::string(reinterpret_cast<const char*>(pl.data()), pl.size()));
}

void AdvisoryService::storeBatch(const std::string& payloadJson)
{
    json root;
    try
    {
        root = json::parse(payloadJson);
    }
    catch (const std::exception& e)
    {
        LOG_WARN("Advisory update dropped: payload is not valid JSON (error={})", e.what());
        return;
    }

    auto& db = pz::db::Database::instance();

    int added = 0, revised = 0, unchanged = 0, rejected = 0;

    for (const auto& a : root.value("advisories", json::array()))
    {
        if (!a.is_object())
            continue;

        const std::string id = strField(a, "id");
        if (id.empty())
        {
            ++rejected;
            continue;
        }

        std::string severity = strField(a, "severity");
        if (severity != "critical" && severity != "high" && severity != "medium" && severity != "low"
            && severity != "none")
        {
            static pz::util::LogThrottle s_severityThrottle{std::chrono::seconds(60)};
            if (!severity.empty() && s_severityThrottle.allow())
                LOG_WARN("Advisory has an unrecognised severity; stored as 'none' — the feed may have added a new band "
                         "(id={}, severity={}, suppressed={})",
                         id, severity, s_severityThrottle.suppressed());
            severity = "none";
        }

        const std::string record = a.contains("record") ? a["record"].dump() : json::object().dump();

        const auto result = db.queryScalar(
            "INSERT INTO security_advisory "
            "(id, title, severity, base_score, threat_score, published_at, source_updated, "
            " products, has_fix, record_json, content_sha) "
            "VALUES ($1, $2, $3, NULLIF($4,'')::numeric, NULLIF($5,'')::numeric, "
            " NULLIF($6,'')::timestamptz, NULLIF($7,'')::timestamptz, $8::text[], $9::boolean, "
            " $10::jsonb, $11) "
            "ON CONFLICT (id) DO UPDATE SET "
            " title = EXCLUDED.title, severity = EXCLUDED.severity, "
            " base_score = EXCLUDED.base_score, threat_score = EXCLUDED.threat_score, "
            " published_at = EXCLUDED.published_at, source_updated = EXCLUDED.source_updated, "
            " products = EXCLUDED.products, has_fix = EXCLUDED.has_fix, "
            " record_json = EXCLUDED.record_json, content_sha = EXCLUDED.content_sha, "
            " updated_at = now(), revised_at = now(), notified_at = NULL "
            "WHERE security_advisory.content_sha IS DISTINCT FROM EXCLUDED.content_sha "
            "RETURNING (xmax = 0)",
            {id, strField(a, "title"), severity, numField(a, "base_score"), numField(a, "threat_score"),
             strField(a, "published_at"), strField(a, "source_updated"), textArray(a.value("products", json::array())),
             a.value("has_fix", false) ? "true" : "false", record, strField(a, "content_sha")});

        if (!result)
            ++unchanged;
        else if (*result == "t")
            ++added;
        else
            ++revised;
    }

    LOG_DEBUG("Advisory batch stored (added={}, revised={}, unchanged={}, rejected={})", added, revised, unchanged,
              rejected);

    const json run = root.value("run", json::object());
    if (!run.value("final", false))
        return;

    const std::string status = run.value("status", std::string("ok"));
    const std::string listed = std::to_string(run.value("listed", 0));
    const std::string error = run.value("error", std::string());
    const std::string startedAt = run.value("started_at", std::string());

    db.exec("INSERT INTO security_advisory_sync "
            "(oid, started_at, finished_at, status, listed, stored, revised, error) "
            "VALUES (1, NULLIF($1,'')::timestamptz, now(), $2, $3::int, "
            " (SELECT count(*) FROM security_advisory), "
            " (SELECT count(*) FROM security_advisory "
            "   WHERE $1 <> '' AND revised_at >= $1::timestamptz), $4) "
            "ON CONFLICT (oid) DO UPDATE SET "
            " started_at = EXCLUDED.started_at, finished_at = EXCLUDED.finished_at, "
            " status = EXCLUDED.status, listed = EXCLUDED.listed, stored = EXCLUDED.stored, "
            " revised = EXCLUDED.revised, error = EXCLUDED.error",
            {startedAt, status, listed, error});

    LOG_DEBUG("Advisory sync result recorded (status={}, listed={})", status, listed);
}

}
