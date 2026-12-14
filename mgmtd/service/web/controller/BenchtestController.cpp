#include "service/web/controller/BenchtestController.h"

#include "service/MgmtdServiceManager.h"
#include "service/web/WebEvent.h"
#include "service/web/WebUtil.h"

#include "router/MgmtdTxRouter.h"
#include "grpc/GrpcMessage.h"

#include "http/HttpMessage.h"
#include "util/Logger.h"

#include <nlohmann/json.hpp>

#include <cstdlib>
#include <string>

namespace pz::mgmtd
{

using json = nlohmann::json;

namespace
{
constexpr std::size_t kMaxFilterChars = 64;
constexpr std::size_t kMaxSearchChars = 200;
constexpr std::size_t kMaxFilenameChars = 200;

constexpr std::size_t kMaxUploadBytes = 32ull * 1024 * 1024;

bool validFilter(const std::string& value)
{
    if (value.size() > kMaxFilterChars)
        return false;
    for (char c : value)
    {
        const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
                        || (c >= '0' && c <= '9') || c == '-' || c == '_';
        if (!ok)
            return false;
    }
    return true;
}

std::int64_t datasetIdOf(const pz::http::HttpRequest& req)
{
    const std::string raw = queryParam(req.target, "id");
    if (raw.empty())
        return 0;
    char* end = nullptr;
    const long long value = std::strtoll(raw.c_str(), &end, 10);
    if (end == raw.c_str() || (end && *end != '\0') || value <= 0)
        return 0;
    return static_cast<std::int64_t>(value);
}

std::int32_t intParam(const pz::http::HttpRequest& req, const char* key, std::int32_t fallback)
{
    const std::string raw = queryParam(req.target, key);
    if (raw.empty())
        return fallback;
    char* end = nullptr;
    const long value = std::strtol(raw.c_str(), &end, 10);
    if (end == raw.c_str() || value < 0)
        return fallback;
    return static_cast<std::int32_t>(value);
}

void accepted(pz::http::HttpResponse& resp, std::uint32_t ticket)
{
    fill(resp, 202, json{{"ticket", ticket}, {"status", "pending"}}.dump());
}

}

void BenchtestController::datasets(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                   pz::http::HttpResponse& resp)
{
    const std::string search = queryParam(req.target, "q");
    if (search.size() > kMaxSearchChars)
        return fill(resp, 400, R"({"error":"search too long"})");

    const std::uint32_t ticket = sm.nextChatTicket();
    sm.txRouter().handleGrpcMessage(
        GrpcMessage::benchtest(GrpcCmd::BenchtestDatasets, ticket, 0, search));
    accepted(resp, ticket);
}

void BenchtestController::upload(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                 pz::http::HttpResponse& resp)
{
    if (req.body.empty())
        return fill(resp, 400, R"({"error":"the upload is empty"})");
    if (req.body.size() > kMaxUploadBytes)
        return fill(resp, 413, R"({"error":"the file is larger than 32 MB"})");

    std::string filename = queryParam(req.target, "filename");
    if (filename.size() > kMaxFilenameChars)
        filename.resize(kMaxFilenameChars);

    std::string note = queryParam(req.target, "note");
    if (note.size() > 2000)
        note.resize(2000);

    const std::uint32_t ticket = sm.nextChatTicket();
    LOG_INFO("Benchtest dataset upload accepted (ticket={}, bytes={}, file={})", ticket, req.body.size(),
             filename.empty() ? "(unnamed)" : filename.c_str());
    sm.txRouter().handleGrpcMessage(
        GrpcMessage::benchtestUpload(ticket, req.body, filename, std::string{}, note,
                                     std::string{}));
    accepted(resp, ticket);
}

void BenchtestController::remove(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                 pz::http::HttpResponse& resp)
{
    const std::int64_t datasetId = datasetIdOf(req);
    if (datasetId == 0)
        return fill(resp, 400, R"({"error":"bad dataset id"})");

    const std::uint32_t ticket = sm.nextChatTicket();
    LOG_INFO("Benchtest dataset delete requested (ticket={}, dataset={})", ticket, datasetId);
    sm.txRouter().handleGrpcMessage(
        GrpcMessage::benchtest(GrpcCmd::BenchtestDelete, ticket, datasetId));
    accepted(resp, ticket);
}

void BenchtestController::summary(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                  pz::http::HttpResponse& resp)
{
    const std::int64_t datasetId = datasetIdOf(req);
    if (datasetId == 0)
        return fill(resp, 400, R"({"error":"bad dataset id"})");

    const std::uint32_t ticket = sm.nextChatTicket();
    sm.txRouter().handleGrpcMessage(
        GrpcMessage::benchtest(GrpcCmd::BenchtestSummary, ticket, datasetId));
    accepted(resp, ticket);
}

void BenchtestController::rows(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                               pz::http::HttpResponse& resp)
{
    const std::int64_t datasetId = datasetIdOf(req);
    if (datasetId == 0)
        return fill(resp, 400, R"({"error":"bad dataset id"})");

    const std::string category = queryParam(req.target, "category");
    const std::string verdict = queryParam(req.target, "verdict");
    const std::string language = queryParam(req.target, "language");
    const std::string technique = queryParam(req.target, "technique");
    const std::string checkpoint = queryParam(req.target, "checkpoint");
    if (!validFilter(category) || !validFilter(verdict) || !validFilter(language)
        || !validFilter(technique))
        return fill(resp, 400, R"({"error":"invalid filter"})");
    if (checkpoint.size() > kMaxSearchChars)
        return fill(resp, 400, R"({"error":"invalid filter"})");

    const std::string search = queryParam(req.target, "q");
    if (search.size() > kMaxSearchChars)
        return fill(resp, 400, R"({"error":"search too long"})");

    const std::string orderBy = validFilter(queryParam(req.target, "sort"))
                                    ? queryParam(req.target, "sort") : std::string();

    const std::uint32_t ticket = sm.nextChatTicket();
    sm.txRouter().handleGrpcMessage(
        GrpcMessage::benchtestRows(ticket, datasetId, category, verdict, language, technique,
                                   checkpoint,
                                   search, intParam(req, "offset", 0), intParam(req, "limit", 50),
                                   orderBy, queryParam(req.target, "desc") == "1"));
    accepted(resp, ticket);
}

void BenchtestController::exportSet(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                    pz::http::HttpResponse& resp)
{
    const std::int64_t datasetId = datasetIdOf(req);
    if (datasetId == 0)
        return fill(resp, 400, R"({"error":"bad dataset id"})");

    const std::uint32_t ticket = sm.nextChatTicket();
    sm.txRouter().handleGrpcMessage(
        GrpcMessage::benchtest(GrpcCmd::BenchtestExport, ticket, datasetId));
    accepted(resp, ticket);
}

namespace
{

std::int64_t idParam(const pz::http::HttpRequest& req, const char* key)
{
    const std::string raw = queryParam(req.target, key);
    if (raw.empty())
        return 0;
    char* end = nullptr;
    const long long value = std::strtoll(raw.c_str(), &end, 10);
    if (end == raw.c_str() || (end && *end != '\0') || value <= 0)
        return 0;
    return static_cast<std::int64_t>(value);
}

}

void BenchtestController::runStart(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                   pz::http::HttpResponse& resp)
{
    const std::int64_t datasetId = datasetIdOf(req);
    if (datasetId == 0)
        return fill(resp, 400, R"({"error":"bad dataset id"})");

    const std::string category = queryParam(req.target, "category");
    const std::string verdict = queryParam(req.target, "verdict");
    const std::string language = queryParam(req.target, "language");
    const std::string technique = queryParam(req.target, "technique");
    if (!validFilter(category) || !validFilter(verdict) || !validFilter(language)
        || !validFilter(technique))
        return fill(resp, 400, R"({"error":"invalid filter"})");

    const std::string search = queryParam(req.target, "q");
    if (search.size() > kMaxSearchChars)
        return fill(resp, 400, R"({"error":"search too long"})");

    if (!sm.beginBenchtestRun())
        return fill(resp, 409, R"({"error":"a benchtest run is already in flight"})");

    LOG_INFO("Benchtest run started (dataset={}, filter={}/{}/{}/{})", datasetId, category, verdict, language,
             technique);
    sm.txRouter().handleGrpcMessage(
        GrpcMessage::benchtestRun(0, datasetId, category, verdict, language, technique,
                                  search, intParam(req, "workers", 0),
                                  queryParam(req.target, "name").substr(0, 200),
                                  queryParam(req.target, "note").substr(0, 2000)));
    fill(resp, 202, json{{"started", true}}.dump());
}

void BenchtestController::runProgress(MgmtdServiceManager& sm, const pz::http::HttpRequest&,
                                      pz::http::HttpResponse& resp)
{
    const std::string& latest = sm.benchtestProgress();
    json body = latest.empty() ? json::object() : json::parse(latest, nullptr, false);
    if (body.is_discarded())
        body = json::object();
    body["running"] = sm.benchtestRunning();

    json cases = json::array();
    for (auto& one : sm.takeBenchtestCases())
    {
        json parsed = json::parse(one, nullptr, false);
        if (!parsed.is_discarded() && parsed.contains("last_case"))
            cases.push_back(parsed["last_case"]);
    }
    body["cases"] = std::move(cases);
    fill(resp, 200, body.dump());
}

void BenchtestController::runCancel(MgmtdServiceManager& sm, const pz::http::HttpRequest&,
                                    pz::http::HttpResponse& resp)
{
    LOG_DEBUG("Benchtest run cancel requested");
    sm.txRouter().handleGrpcMessage(GrpcMessage::benchtest(GrpcCmd::BenchtestCancel, 0));
    fill(resp, 202, R"({"cancelling":true})");
}

void BenchtestController::runs(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                               pz::http::HttpResponse& resp)
{
    const std::uint32_t ticket = sm.nextChatTicket();
    sm.txRouter().handleGrpcMessage(
        GrpcMessage::benchtestRunRead(GrpcCmd::BenchtestRunList, ticket, 0, datasetIdOf(req),
                                      std::string{}, 0, 0, intParam(req, "limit", 50)));
    accepted(resp, ticket);
}

void BenchtestController::runInfo(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                  pz::http::HttpResponse& resp)
{
    const std::int64_t runId = idParam(req, "run");
    if (runId == 0)
        return fill(resp, 400, R"({"error":"bad run id"})");

    GrpcMessage message = GrpcMessage::benchtestRunRead(
        GrpcCmd::BenchtestRunInfo, sm.nextChatTicket(), runId);
    message.category = queryParam(req.target, "category");
    message.verdict = queryParam(req.target, "verdict");
    message.language = queryParam(req.target, "language");
    message.technique = queryParam(req.target, "technique");
    message.checkpoint = queryParam(req.target, "checkpoint");
    message.search = queryParam(req.target, "q");
    if (!validFilter(message.category) || !validFilter(message.verdict)
        || !validFilter(message.language) || !validFilter(message.technique)
        || message.search.size() > kMaxSearchChars
        || message.checkpoint.size() > kMaxSearchChars)
        return fill(resp, 400, R"({"error":"invalid filter"})");

    const std::uint32_t ticket = message.ticket;
    sm.txRouter().handleGrpcMessage(std::move(message));
    accepted(resp, ticket);
}

void BenchtestController::cases(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                pz::http::HttpResponse& resp)
{
    const std::int64_t runId = idParam(req, "run");
    if (runId == 0)
        return fill(resp, 400, R"({"error":"bad run id"})");

    const std::string cause = queryParam(req.target, "cause");
    if (cause.size() > kMaxSearchChars)
        return fill(resp, 400, R"({"error":"cause too long"})");

    const std::string category = queryParam(req.target, "category");
    const std::string verdict = queryParam(req.target, "verdict");
    const std::string language = queryParam(req.target, "language");
    const std::string technique = queryParam(req.target, "technique");
    const std::string checkpoint = queryParam(req.target, "checkpoint");
    if (!validFilter(category) || !validFilter(verdict) || !validFilter(language)
        || !validFilter(technique))
        return fill(resp, 400, R"({"error":"invalid filter"})");
    if (checkpoint.size() > kMaxSearchChars)
        return fill(resp, 400, R"({"error":"invalid filter"})");

    const std::string search = queryParam(req.target, "q");
    if (search.size() > kMaxSearchChars)
        return fill(resp, 400, R"({"error":"search too long"})");

    GrpcMessage message = GrpcMessage::benchtestRunRead(
        GrpcCmd::BenchtestCases, sm.nextChatTicket(), runId, 0, cause, 0,
        intParam(req, "offset", 0), intParam(req, "limit", 50));
    message.category = category;
    message.verdict = verdict;
    message.language = language;
    message.technique = technique;
    message.checkpoint = checkpoint;
    message.search = search;
    message.orderBy = validFilter(queryParam(req.target, "sort"))
                          ? queryParam(req.target, "sort") : std::string();
    message.descending = queryParam(req.target, "desc") == "1";

    const std::uint32_t ticket = message.ticket;
    sm.txRouter().handleGrpcMessage(std::move(message));
    accepted(resp, ticket);
}

void BenchtestController::caseDetail(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                     pz::http::HttpResponse& resp)
{
    const std::int64_t runId = idParam(req, "run");
    const std::int32_t seq = intParam(req, "seq", 0);
    if (runId == 0 || seq <= 0)
        return fill(resp, 400, R"({"error":"bad run or case"})");

    const std::uint32_t ticket = sm.nextChatTicket();
    sm.txRouter().handleGrpcMessage(
        GrpcMessage::benchtestRunRead(GrpcCmd::BenchtestCase, ticket, runId, 0, std::string{},
                                      seq));
    accepted(resp, ticket);
}

void BenchtestController::result(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                 pz::http::HttpResponse& resp)
{
    const std::string raw = queryParam(req.target, "ticket");
    const auto ticket = static_cast<std::uint32_t>(std::strtoul(raw.c_str(), nullptr, 10));
    if (ticket == 0)
        return fill(resp, 400, R"({"error":"bad ticket"})");

    auto answer = sm.takeChatResult(ticket);
    if (!answer)
        return fill(resp, 200, json{{"status", "pending"}}.dump());

    json body = json::parse(*answer, nullptr, false);
    if (body.is_discarded())
        return fill(resp, 500, R"({"status":"done","error":"malformed answer from pretzel-ai"})");

    if (body.contains("content") && body.contains("filename"))
    {
        const std::string error = body.value("error", std::string());
        if (!error.empty())
            return fill(resp, 502, json{{"status", "done"}, {"error", error}}.dump());

        std::string filename = body.value("filename", std::string("benchtest.jsonl"));
        for (char& c : filename)
            if (c == '"' || c == '\\' || static_cast<unsigned char>(c) < 0x20)
                c = '_';

        resp.status = 200;
        resp.contentType = "application/x-ndjson; charset=utf-8";
        resp.body = body.value("content", std::string());
        resp.contentDisposition = "attachment; filename=\"" + filename + "\"";
        return;
    }

    body["status"] = "done";
    fill(resp, 200, body.dump());
}


void BenchtestController::onGrpcResponse(MgmtdServiceManager& sm, WebEvent& event)
{
    if (event.grpcType() != WebGrpcEventType::BenchtestRunProgress)
    {
        sm.setChatResult(event.ticket(), event.takeJson());
        return;
    }

    std::string json = event.takeJson();
    const nlohmann::json body = nlohmann::json::parse(json, nullptr, false);
    const bool finished = body.is_discarded() || body.value("final", false);
    if (body.is_discarded())
    {
        LOG_WARN("Benchtest progress from pretzel-ai is not valid JSON; run ended as failed");
    }

    if (!body.is_discarded() && body.value("stage", std::string()) == "case")
    {
        sm.queueBenchtestCase(json);
    }
    sm.setBenchtestProgress(std::move(json), finished);
}

}
