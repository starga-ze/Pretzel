#include "service/web/controller/LogsController.h"

#include "service/web/WebUtil.h"

#include "db/Database.h"
#include "http/HttpMessage.h"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <array>
#include <cctype>
#include <sstream>
#include <string>
#include <vector>

namespace pz::mgmtd
{

using json = nlohmann::json;

namespace
{
bool allDigits(const std::string& s)
{
    if (s.empty())
        return false;
    for (char c : s)
    {
        if (!std::isdigit(static_cast<unsigned char>(c)))
            return false;
    }
    return true;
}

const std::array<const char*, 7> kKnownDaemons = {"ipcd", "engined", "mgmtd", "authd", "probed", "collectord", "topologyd"};

bool isKnownDaemon(const std::string& daemon)
{
    for (const char* known : kKnownDaemons)
    {
        if (daemon == known)
            return true;
    }
    return false;
}

int levelNameToNum(const std::string& s)
{
    if (s.empty())
        return -1;
    if (allDigits(s))
        return std::stoi(s);
    std::string u;
    for (char c : s)
        u += static_cast<char>(std::toupper((unsigned char)c));
    if (u == "TRACE")
        return 0;
    if (u == "DEBUG")
        return 1;
    if (u == "INFO")
        return 2;
    if (u == "WARN" || u == "WARNING")
        return 3;
    if (u == "ERROR" || u == "ERR")
        return 4;
    if (u == "CRITICAL" || u == "CRIT")
        return 5;
    return -1;
}

const char* levelNumToName(int n)
{
    switch (n)
    {
    case 0:
        return "TRACE";
    case 1:
        return "DEBUG";
    case 2:
        return "INFO";
    case 3:
        return "WARN";
    case 4:
        return "ERROR";
    case 5:
        return "CRITICAL";
    default:
        return "INFO";
    }
}

}

void LogsController::list(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    (void)sm;
    const std::string& target = req.target;

    const std::string daemon = queryParam(target, "daemon");
    if (!daemon.empty() && !isKnownDaemon(daemon))
        return fill(resp, 400, json{{"error", "unknown daemon"}}.dump());

    const int levelNum = levelNameToNum(queryParam(target, "level"));
    const std::string q = queryParam(target, "q");
    const std::string before = queryParam(target, "before");

    int limit = 100;
    {
        const auto s = queryParam(target, "limit");
        if (!s.empty())
        {
            try
            {
                limit = std::stoi(s);
            }
            catch (...)
            {
            }
        }
        limit = std::clamp(limit, 1, 500);
    }

    const auto rows = pz::db::Database::instance().queryRows(
        "SELECT oid, to_char(ts, 'YYYY-MM-DD HH24:MI:SS.MS'), daemon, level, coalesce(loc, ''), message "
        "FROM system_log "
        "WHERE ($1 = '' OR daemon = $1) "
        "AND ($2 = '' OR level >= NULLIF($2, '')::int) "
        "AND ($3 = '' OR message ILIKE '%' || $3 || '%') "
        "AND ($4 = '' OR oid < NULLIF($4, '')::bigint) "
        "ORDER BY oid DESC LIMIT $5::int",
        {daemon, levelNum < 0 ? std::string() : std::to_string(levelNum), q, before, std::to_string(limit)});

    json arr = json::array();
    for (const auto& r : rows)
    {
        if (r.size() < 6)
            continue;
        int lvl = 2;
        try
        {
            lvl = std::stoi(r[3]);
        }
        catch (...)
        {
        }
        arr.push_back({{"oid", r[0]},
                       {"ts", r[1]},
                       {"daemon", r[2]},
                       {"level", levelNumToName(lvl)},
                       {"loc", r[4]},
                       {"message", r[5]}});
    }

    json body;
    body["rows"] = std::move(arr);
    if (!rows.empty() && static_cast<int>(rows.size()) == limit)
        body["next_cursor"] = rows.back()[0];
    else
        body["next_cursor"] = nullptr;

    fill(resp, 200, body.dump());
}

}
