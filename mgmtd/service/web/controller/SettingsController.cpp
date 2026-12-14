#include "service/web/controller/SettingsController.h"

#include "service/MgmtdServiceManager.h"

#include "service/web/WebUtil.h"
#include "service/web/controller/SettingsValidation.h"

#include "router/MgmtdTxRouter.h"

#include "config/ApiRefs.h"
#include "config/Config.h"
#include "db/Database.h"
#include "http/HttpMessage.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <nlohmann/json.hpp>

#include <sys/stat.h>

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace pz::mgmtd
{

using json = nlohmann::json;

namespace
{
void badRequestJson(pz::http::HttpResponse& resp, const char* error)
{
    fill(resp, 400, json{{"error", error}}.dump());
}

bool isHiddenDomain(const std::string& domain)
{
    for (const char* hidden : settings::kHiddenDomains)
    {
        if (domain == hidden)
            return true;
    }
    return false;
}

bool isKnownScope(const std::string& scopeName)
{
    for (const char* known : settings::kSettingsScopes)
    {
        if (scopeName == known)
            return true;
    }
    return false;
}

bool newestSavedFirst(const json& lhs, const json& rhs)
{
    return lhs.value("saved_at", 0ull) > rhs.value("saved_at", 0ull);
}

void recordRejection(json& results, int& failed, const std::string& scopeName, const std::string& domain,
                     const std::string& why)
{
    LOG_DEBUG("Config change rejected by validation (scope={}, domain={}, reason={})", scopeName, domain, why);
    results.push_back({{"scope", scopeName}, {"domain", domain}, {"ok", false}, {"error", why}});
    ++failed;
}

}


void SettingsController::get(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    (void)sm;
    (void)req;
    json scopes = json::object();

    for (const auto* scopeName : settings::kSettingsScopes)
    {
        const auto& stored = pz::config::Config::scopeConfig(scopeName);

        json projected = json::object();
        for (const auto& [domain, values] : stored.items())
        {
            if (domain.rfind("//", 0) == 0)
                continue;

            if (isHiddenDomain(domain))
                continue;

            json v = values;
            if (domain == "console" && v.is_object())
                v.erase("admin");

            projected[domain] = std::move(v);
        }

        scopes[scopeName] = std::move(projected);
    }

    json body;
    body["scopes"] = std::move(scopes);

    body["version"] = 0;
    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            "SELECT version FROM running_config WHERE state = 'active' ORDER BY version DESC LIMIT 1");
        if (!rows.empty() && !rows.front().empty())
            body["version"] = std::stoll(rows.front()[0]);
    }
    catch (const std::exception&)
    {
    }

    fill(resp, 200, body.dump());
}

void SettingsController::runningConfig(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    (void)sm;
    (void)req;

    json body;
    try
    {
        auto& db = pz::db::Database::instance();
        const auto rows = db.queryRows("SELECT version, committed_at, config_json FROM running_config "
                                       "WHERE state = 'active' ORDER BY version DESC LIMIT 1");
        if (rows.empty() || rows.front().size() < 3)
            return fill(resp, 404, R"({"error":"no active running-config"})");

        const auto& row = rows.front();
        auto parsed = json::parse(row[2], nullptr, false);
        if (parsed.is_discarded())
            return fill(resp, 500, R"({"error":"stored running-config is not valid JSON"})");

        body["version"] = row[0];
        body["committed_at"] = row[1];
        body["config"] = std::move(parsed);
    }
    catch (const std::exception& e)
    {
        static pz::util::LogThrottle s_queryThrottle{std::chrono::seconds(60)};
        if (s_queryThrottle.allow())
            LOG_ERROR("Running config query failed; request answered with an error (error={}, suppressed={})", e.what(),
                      s_queryThrottle.suppressed());
        return fill(resp, 500, R"({"error":"query failed"})");
    }

    fill(resp, 200, body.dump());
}

void SettingsController::commit(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    if (input.contains("changes") && input["changes"].is_array()
        && !sm.authService().sessionIsAdmin(sessionCookie(req)))
    {
        for (const auto& c : input["changes"])
        {
            if (c.is_object() && c.value("scope", std::string()) == pz::config::scope::kPretzel
                && c.value("domain", std::string()) == "user")
            {
                LOG_WARN("Config commit refused: account changes require an admin (username={})",
                         sm.authService().sessionUser(sessionCookie(req)));
                return fill(resp, 403,
                            R"({"error":"only an admin may change accounts","code":"FORBIDDEN"})");
            }
        }
    }

    if (!input.contains("changes") || !input["changes"].is_array())
        return badRequestJson(resp, "expected {changes: [{scope, domain, values}]}");

    const json& changes = input["changes"];

    json validChanges = json::array();
    json results = json::array();
    std::vector<std::size_t> resultOf;
    int failed = 0;

    for (const auto& change : changes)
    {
        if (!change.contains("scope") || !change.contains("domain") || !change.contains("values"))
        {
            recordRejection(results, failed, change.value("scope", ""), change.value("domain", ""),
                            "entry is missing scope/domain/values");
            continue;
        }

        const std::string scopeName = change.value("scope", "");
        const std::string domain = change.value("domain", "");
        const json& values = change["values"];

        if (!values.is_object())
        {
            recordRejection(results, failed, scopeName, domain, "values is not an object");
            continue;
        }

        if (!isKnownScope(scopeName))
        {
            recordRejection(results, failed, scopeName, domain, "unknown scope");
            continue;
        }

        std::string schemaError;
        if (!settings::validateCommitShape(scopeName, domain, values, schemaError))
        {
            recordRejection(results, failed, scopeName, domain, schemaError.empty() ? "schema validation failed" : schemaError);
            continue;
        }

        results.push_back({{"scope", scopeName}, {"domain", domain}, {"ok", true}});
        resultOf.push_back(results.size() - 1);
        validChanges.push_back(change);
    }

    if (failed == 0)
    {
        std::map<std::pair<std::string, std::string>, json> mergedByDomain;
        for (const auto& c : validChanges)
        {
            json& dst = mergedByDomain[{c.value("scope", std::string()), c.value("domain", std::string())}];
            if (!dst.is_object())
                dst = json::object();
            for (const auto& [key, value] : c["values"].items())
                dst[key] = value;
        }

        for (const auto& [target, values] : mergedByDomain)
        {
            std::string refError;
            if (settings::validateCommitRefs(target.first, target.second, values, refError))
                continue;

            if (refError.empty())
                refError = "reference check failed";

            LOG_DEBUG("Config change rejected: reference check failed (scope={}, domain={}, reason={})", target.first,
                      target.second, refError);

            for (std::size_t i = 0; i < validChanges.size(); ++i)
            {
                if (validChanges[i].value("scope", std::string()) != target.first ||
                    validChanges[i].value("domain", std::string()) != target.second)
                    continue;

                results[resultOf[i]]["ok"] = false;
                results[resultOf[i]]["error"] = refError;
                failed++;
            }
        }
    }

    const int applied = static_cast<int>(validChanges.size());

    const bool accepted = (failed == 0 && applied > 0);

    if (failed > 0)
        LOG_INFO("Config commit rejected: batch not published (rejected={}, total={})", failed,
                 static_cast<int>(changes.size()));

    if (accepted)
    {
        const std::string payload = validChanges.dump();
        auto msg = std::make_unique<pz::ipc::IpcMessage>();
        msg->setSrc(pz::ipc::IpcDaemon::Mgmtd);
        msg->setDst(pz::ipc::IpcDaemon::Engined);
        msg->setCmd(pz::ipc::IpcCmd::SettingsCommitRequest);
        msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
        msg->setPayload(std::vector<uint8_t>(payload.begin(), payload.end()));

        sm.txRouter().handleIpcMessage(std::move(msg));
        sm.startReload();
        LOG_INFO("Config commit submitted to engined (changes={}, username={})", applied,
                 sm.authService().sessionUser(sessionCookie(req)));
    }

    const int status = accepted ? 200 : 409;

    json body;
    body["applied"] = accepted ? applied : 0;
    body["failed"] = failed;
    body["results"] = std::move(results);
    body["reloading"] = accepted;
    if (!accepted)
        body["error"] = (failed > 0) ? "no change was published — the batch is applied whole or not at all"
                                     : "nothing to commit";

    fill(resp, status, body.dump());
}

void SettingsController::reloadStatus(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    (void)req;
    json body;

    const auto s = sm.reloadStatus();

    if (s == MgmtdServiceManager::ReloadStatus::Reloading)
        body["status"] = "reloading";
    else if (s == MgmtdServiceManager::ReloadStatus::Complete)
        body["status"] = "complete";
    else if (s == MgmtdServiceManager::ReloadStatus::Failed)
        body["status"] = "failed";
    else
        body["status"] = "idle";

    body["elapsed_ms"] = sm.reloadElapsedMs();

    fill(resp, 200, body.dump());
}

void SettingsController::commitQueue(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    (void)req;
    fill(resp, 200, sm.commitQueueSnapshot());
}

namespace
{

std::string savedConfigDir()
{
    const char* env = std::getenv("PRETZEL_CONFIG_DIR");
    return std::string(env && *env ? env : "/etc/pretzel") + "/saved-configs";
}

std::string savedConfigFile(std::string name)
{
    const std::string ext = ".json";
    if (name.size() >= ext.size() && name.compare(name.size() - ext.size(), ext.size(), ext) == 0)
        name.erase(name.size() - ext.size());
    if (name.empty() || name.size() > 100 || name.front() == '.')
        return "";
    for (char c : name)
        if (!(std::isalnum(static_cast<unsigned char>(c)) || c == '.' || c == '_' || c == '-'))
            return "";
    return savedConfigDir() + "/" + name + ext;
}

std::string activeRunningConfigJson()
{
    const auto rows = pz::db::Database::instance().queryRows(
        "SELECT config_json FROM running_config WHERE state='active' ORDER BY version DESC LIMIT 1");
    if (rows.empty() || rows.front().empty())
        return "";
    return rows.front()[0];
}

}

void SettingsController::saveConfig(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    (void)sm;
    json input;
    if (!parseBody(req, resp, input))
        return;

    const std::string path = savedConfigFile(input.value("name", std::string()));
    if (path.empty())
        return fill(resp, 400, R"({"error":"invalid name — use letters, digits, dot, dash or underscore"})");

    std::string cfg;
    if (input.contains("content"))
    {
        cfg = input.value("content", std::string());
        if (json::parse(cfg, nullptr, false).is_discarded())
            return fill(resp, 400, R"({"error":"uploaded content is not valid JSON"})");
    }
    else
    {
        cfg = activeRunningConfigJson();
        if (cfg.empty())
            return fill(resp, 404, R"({"error":"no active running-config to save"})");
    }

    std::error_code ec;
    std::filesystem::create_directories(savedConfigDir(), ec);

    const std::string tmp = path + ".tmp";
    {
        std::ofstream f(tmp, std::ios::trunc);
        if (!f)
            return fill(resp, 500, R"({"error":"could not open file for writing"})");
        f << cfg;
        if (!f)
        {
            std::filesystem::remove(tmp, ec);
            return fill(resp, 500, R"({"error":"write failed"})");
        }
    }
    std::filesystem::rename(tmp, path, ec);
    if (ec)
    {
        std::filesystem::remove(tmp, ec);
        return fill(resp, 500, R"({"error":"rename failed"})");
    }

    LOG_INFO("Running config exported to file (path={})", path);
    fill(resp, 200, json{{"ok", true}}.dump());
}

void SettingsController::savedConfigs(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    (void)sm;
    (void)req;

    json out = json::array();
    std::error_code ec;
    for (const auto& entry : std::filesystem::directory_iterator(savedConfigDir(), ec))
    {
        if (ec)
            break;
        const auto& p = entry.path();
        if (!entry.is_regular_file() || p.extension() != ".json")
            continue;
        struct ::stat st{};
        std::uint64_t mtime = 0, bytes = 0;
        if (::stat(p.c_str(), &st) == 0)
        {
            mtime = static_cast<std::uint64_t>(st.st_mtime);
            bytes = static_cast<std::uint64_t>(st.st_size);
        }
        out.push_back({{"name", p.stem().string()}, {"saved_at", mtime}, {"bytes", bytes}});
    }
    std::sort(out.begin(), out.end(), newestSavedFirst);

    fill(resp, 200, out.dump());
}

void SettingsController::savedConfigContent(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    (void)sm;

    std::string name;
    if (auto pos = req.target.find("name="); pos != std::string::npos)
    {
        name = req.target.substr(pos + 5);
        if (auto amp = name.find('&'); amp != std::string::npos)
            name.erase(amp);
    }

    const std::string path = savedConfigFile(name);
    if (path.empty())
        return fill(resp, 400, R"({"error":"invalid name"})");

    std::ifstream f(path);
    if (!f)
        return fill(resp, 404, R"({"error":"not found"})");

    std::string content((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
    fill(resp, 200, content);
}


void SettingsController::onCommitStatus(MgmtdServiceManager& sm, const pz::ipc::IpcMessage& msg)
{
    const auto& pl = msg.getPayload();
    if (pl.empty())
    {
        LOG_WARN("Commit queue snapshot from engined is empty; keeping the previous one");
        return;
    }

    sm.setCommitQueue(std::string(pl.begin(), pl.end()));
}

}
