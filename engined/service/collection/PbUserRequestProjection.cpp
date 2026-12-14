#include "service/collection/PbUserRequestProjection.h"

#include "config/Config.h"
#include "db/Database.h"
#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <nlohmann/json.hpp>

#include <string>

namespace pz::engined::pbuserrequest
{

using json = nlohmann::json;

namespace
{
constexpr const char* kSubtype = "pab";

const json& connectorSection()
{
    return pz::config::Config::section(pz::config::scope::kPretzel, "connector");
}

json findByOid(const json& arr, const std::string& oid)
{
    for (const auto& x : arr)
        if (x.is_object() && x.value("oid", std::string()) == oid)
            return x;
    return json::object();
}

std::string siteOfDevice(const std::string& deviceOid)
{
    const auto& site = pz::config::Config::section(pz::config::scope::kPretzel, "site");
    for (const char* key : {"ngfw_devices", "sase_devices"})
        for (const auto& d : site.value(key, json::array()))
            if (d.is_object() && d.value("oid", std::string()) == deviceOid)
                return d.value("site", std::string());
    return {};
}

std::string textOf(const json& o, const char* key)
{
    if (!o.is_object() || !o.contains(key) || o[key].is_null())
        return {};
    const auto& v = o[key];
    return v.is_string() ? v.get<std::string>() : v.dump();
}

}

void projectSample(const std::string& connectorOid, const std::string& endpointOid, const std::string& body)
{
    if (body.empty())
        return;

    const auto& conn = connectorSection();
    const json endpoint = findByOid(conn.value("endpoints", json::array()), endpointOid);
    if (endpoint.value("subtype", std::string()) != kSubtype)
        return;

    const json doc = json::parse(body, nullptr, false);
    if (doc.is_discarded() || !doc.is_object() || !doc.contains("data") || !doc["data"].is_array())
    {
        static pz::util::LogThrottle s_shapeThrottle{std::chrono::seconds(60)};
        if (s_shapeThrottle.allow())
            LOG_WARN("Prisma Browser user-request sample not projected: body is not the expected list document "
                     "(connector={}, suppressed={})",
                     connectorOid, s_shapeThrottle.suppressed());
        return;
    }

    const json connector = findByOid(conn.value("connectors", json::array()), connectorOid);
    const std::string siteOid = siteOfDevice(connector.value("object", std::string()));

    std::size_t stored = 0;

    for (const auto& row : doc["data"])
    {
        if (!row.is_object())
            continue;
        const std::string id = row.value("id", std::string());
        if (id.empty())
            continue;

        const bool wrote = pz::db::Database::instance().exec(
            "INSERT INTO pb_user_request "
            "(id, site_oid, connector_oid, endpoint_oid, type, status, created_at, response_time, list_json) "
            "VALUES ($1,$2,$3,$4,NULLIF($5,''),NULLIF($6,''),NULLIF($7,'')::timestamptz,"
            "        NULLIF($8,'')::timestamptz,$9::jsonb) "
            "ON CONFLICT (id) DO UPDATE SET "
            "  site_oid=EXCLUDED.site_oid, connector_oid=EXCLUDED.connector_oid, "
            "  endpoint_oid=EXCLUDED.endpoint_oid, type=EXCLUDED.type, status=EXCLUDED.status, "
            "  created_at=EXCLUDED.created_at, response_time=EXCLUDED.response_time, "
            "  list_json=EXCLUDED.list_json, updated_at=now()",
            {id, siteOid, connectorOid, endpointOid, textOf(row, "type"), textOf(row, "status"),
             textOf(row, "createdAt"), textOf(row, "responseTime"), row.dump()});

        if (!wrote)
        {
            static pz::util::LogThrottle s_writeThrottle{std::chrono::seconds(60)};
            if (s_writeThrottle.allow())
                LOG_ERROR(
                    "Prisma Browser user-request row not stored: pb_user_request write failed (id={}, suppressed={})",
                    id, s_writeThrottle.suppressed());
            continue;
        }
        ++stored;
    }

    LOG_DEBUG("Prisma Browser user-requests projected (connector={}, rows={})", connectorOid, stored);
}

}
