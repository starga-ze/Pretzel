#include "service/web/controller/ChatController.h"

#include "service/MgmtdServiceManager.h"
#include "service/web/WebEvent.h"

#include "algorithm/Hex.h"
#include "service/web/WebUtil.h"

#include "router/MgmtdTxRouter.h"
#include "grpc/GrpcMessage.h"

#include "db/Database.h"
#include "http/HttpMessage.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <nlohmann/json.hpp>


#include <cstdlib>
#include <string>
#include <utility>
#include <vector>

namespace pz::mgmtd
{

using json = nlohmann::json;

namespace
{
constexpr std::size_t kMaxMessageChars = 32 * 1024;

constexpr std::size_t kMaxHistoryTurns = 20;
constexpr std::size_t kMaxHistoryChars = 64 * 1024;

std::string newTransactionId()
{
    const std::string id = pz::algorithm::randomHex(16);
    if (id.empty())
    {
        LOG_WARN("Chat transaction id generation failed; turn proceeds without one");
        return {};
    }
    return "txn_" + id;
}

std::vector<GrpcMessage::Turn> parseHistory(const json& input)
{
    std::vector<GrpcMessage::Turn> out;
    const auto it = input.find("history");
    if (it == input.end() || !it->is_array())
        return out;

    std::size_t chars = 0;
    for (const auto& entry : *it)
    {
        if (!entry.is_object())
            continue;

        GrpcMessage::Turn turn;
        turn.role = entry.value("role", std::string());
        turn.content = entry.value("content", std::string());

        if (turn.content.empty() || (turn.role != "user" && turn.role != "assistant"))
            continue;
        if (turn.content.size() > kMaxMessageChars)
            continue;

        chars += turn.content.size();
        out.push_back(std::move(turn));
    }

    while (out.size() > kMaxHistoryTurns)
        out.erase(out.begin());
    while (chars > kMaxHistoryChars && !out.empty())
    {
        chars -= out.front().content.size();
        out.erase(out.begin());
    }

    return out;
}

std::string ownerOf(MgmtdServiceManager& sm, const pz::http::HttpRequest& req)
{
    const std::string user = sm.authService().sessionUser(sessionCookie(req));
    if (user.empty())
        return {};
    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            "SELECT oid FROM local_users WHERE username = $1 LIMIT 1", {user});
        if (!rows.empty() && !rows.front().empty())
            return rows.front()[0];
    }
    catch (const std::exception& ex)
    {
        LOG_ERROR("Chat owner lookup failed: local_users query error (username={}, error={})", user, ex.what());
    }
    return {};
}

void storeTurn(MgmtdServiceManager& sm, const MgmtdServiceManager::ChatContext& ctx,
               const json& answer)
{
    if (ctx.sessionOid.empty() || ctx.ownerOid.empty() || ctx.questionOid.empty())
        return;

    json question = {{"oid", ctx.questionOid},
                     {"role", "user"},
                     {"content", ctx.question}};

    const bool answered = answer.value("ok", false);
    json reply = {{"oid", ctx.answerOid},
                  {"role", "assistant"},
                  {"content", answered ? answer.value("reply", std::string())
                                       : answer.value("error", std::string())},
                  {"model", answer.value("model", ctx.model)},
                  {"ok", answered},
                  {"code", answer.value("code", std::string())},
                  {"latency_ms", answer.value("latency_ms", 0)}};
    if (answer.contains("scan"))
        reply["scan"] = answer["scan"];

    json payload = {{"session", ctx.sessionOid},
                    {"owner", ctx.ownerOid},
                    {"service", ctx.service},
                    {"title", ctx.title},
                    {"model", ctx.model},
                    {"draft", ctx.draft},
                    {"messages", json::array({std::move(question), std::move(reply)})}};

    const std::string body = payload.dump();
    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Mgmtd);
    msg->setDst(pz::ipc::IpcDaemon::Engined);
    msg->setCmd(pz::ipc::IpcCmd::ChatTurnStore);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(body.begin(), body.end()));
    sm.txRouter().handleIpcMessage(std::move(msg));
}

}

void ChatController::models(MgmtdServiceManager& sm, const pz::http::HttpRequest&, pz::http::HttpResponse& resp)
{
    const std::uint32_t ticket = sm.nextChatTicket();
    sm.txRouter().handleGrpcMessage(GrpcMessage::models(ticket));
    fill(resp, 202, json{{"ticket", ticket}, {"status", "pending"}}.dump());
}

void ChatController::send(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    json input;
    if (!parseBody(req, resp, input))
        return;

    const std::string message = input.value("message", std::string());
    if (message.empty())
        return fill(resp, 400, R"({"error":"message is required"})");

    if (message.size() > kMaxMessageChars)
        return fill(resp, 413, R"({"error":"message is too long"})");

    const std::string model = input.value("model", std::string());
    const std::string sessionId = input.value("session_id", std::string());
    auto history = parseHistory(input);

    const std::uint32_t ticket = sm.nextChatTicket();
    const std::string transactionId = newTransactionId();

    MgmtdServiceManager::ChatContext ctx;
    ctx.sessionOid = sessionId;
    ctx.ownerOid = ownerOf(sm, req);
    ctx.service = input.value("service", std::string("chat"));
    ctx.title = input.value("title", std::string());
    ctx.model = model;
    ctx.draft = input.value("draft", std::string());
    ctx.question = message;
    ctx.questionOid = input.value("question_oid", std::string());
    ctx.answerOid = input.value("answer_oid", std::string());
    sm.setChatContext(ticket, std::move(ctx));

    const std::size_t historyTurns = history.size();
    sm.txRouter().handleGrpcMessage(
        GrpcMessage::chat(ticket, model, message, std::string(), std::move(history), sessionId,
                          transactionId));

    LOG_DEBUG("Chat turn forwarded to pretzel-ai (ticket={}, model={}, chars={}, history={}, session={}, txn={})",
              ticket, model.empty() ? "default" : model, message.size(), historyTurns,
              sessionId.empty() ? "none" : sessionId, transactionId.empty() ? "none" : transactionId);

    fill(resp, 202, json{{"ticket", ticket}, {"status", "pending"}}.dump());
}

void ChatController::result(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    const std::string raw = queryParam(req.target, "ticket");
    const auto ticket = static_cast<std::uint32_t>(std::strtoul(raw.c_str(), nullptr, 10));

    if (ticket == 0)
        return fill(resp, 400, R"({"error":"bad ticket"})");

    auto result = sm.takeChatResult(ticket);
    if (!result)
    {
        return fill(resp, 200, json{{"status", "pending"},
                                    {"text", sm.chatPartial(ticket)}}.dump());
    }

    json body = json::parse(*result, nullptr, false);
    if (body.is_discarded())
    {
        return fill(resp, 500, R"({"status":"done","ok":false,"code":"BAD_RESPONSE",)"
                               R"("error":"malformed answer from pretzel-ai"})");
    }

    if (auto ctx = sm.takeChatContext(ticket))
        storeTurn(sm, *ctx, body);

    body["status"] = "done";
    fill(resp, 200, body.dump());
}

void ChatController::sessions(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    const std::string owner = ownerOf(sm, req);
    if (owner.empty())
        return fill(resp, 401, R"({"error":"unauthorized"})");

    json out = json::array();
    try
    {
        for (const auto& r : pz::db::Database::instance().queryRows(
                 "SELECT s.oid, s.service, s.title, s.model, s.draft, "
                 "       to_char(s.created_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF'), "
                 "       to_char(s.updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF'), "
                 "       (SELECT count(*) FROM chat_message m WHERE m.session = s.oid) "
                 "FROM chat_session s WHERE s.owner = $1 ORDER BY s.updated_at DESC",
                 {owner}))
        {
            if (r.size() < 8)
                continue;
            out.push_back({{"oid", r[0]}, {"service", r[1]}, {"title", r[2]}, {"model", r[3]},
                           {"draft", r[4]}, {"created_at", r[5]}, {"updated_at", r[6]},
                           {"messages", std::strtol(r[7].c_str(), nullptr, 10)}});
        }
    }
    catch (const std::exception& ex)
    {
        static pz::util::LogThrottle s_queryThrottle{std::chrono::seconds(60)};
        if (s_queryThrottle.allow())
            LOG_ERROR("Chat session list query failed; request answered with an error (error={}, suppressed={})",
                      ex.what(), s_queryThrottle.suppressed());
        return fill(resp, 503, R"({"error":"the conversations could not be read"})");
    }

    fill(resp, 200, json{{"sessions", std::move(out)}}.dump());
}

void ChatController::session(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    const std::string owner = ownerOf(sm, req);
    if (owner.empty())
        return fill(resp, 401, R"({"error":"unauthorized"})");

    const std::string oid = queryParam(req.target, "oid");
    if (oid.empty())
        return fill(resp, 400, R"({"error":"oid is required"})");

    json out = json::array();
    try
    {
        for (const auto& r : pz::db::Database::instance().queryRows(
                 "SELECT m.oid, m.seq, m.role, m.content, COALESCE(m.model,''), "
                 "       COALESCE(m.ok::int::text,''), COALESCE(m.code,''), "
                 "       COALESCE(m.latency_ms::text,''), COALESCE(m.scan::text,''), "
                 "       to_char(m.created_at, 'YYYY-MM-DD\"T\"HH24:MI:SSOF') "
                 "FROM chat_message m JOIN chat_session s ON s.oid = m.session "
                 "WHERE m.session = $1 AND s.owner = $2 ORDER BY m.seq",
                 {oid, owner}))
        {
            if (r.size() < 10)
                continue;
            json m = {{"oid", r[0]}, {"seq", std::strtol(r[1].c_str(), nullptr, 10)},
                      {"role", r[2]}, {"content", r[3]}, {"created_at", r[9]}};
            if (!r[4].empty()) m["model"] = r[4];
            if (!r[5].empty()) m["ok"] = (r[5] == "1");
            if (!r[6].empty()) m["code"] = r[6];
            if (!r[7].empty()) m["latency_ms"] = std::strtol(r[7].c_str(), nullptr, 10);
            if (!r[8].empty())
            {
                json scan = json::parse(r[8], nullptr, false);
                if (!scan.is_discarded())
                    m["scan"] = std::move(scan);
            }
            out.push_back(std::move(m));
        }
    }
    catch (const std::exception& ex)
    {
        static pz::util::LogThrottle s_queryThrottle{std::chrono::seconds(60)};
        if (s_queryThrottle.allow())
            LOG_ERROR("Chat message query failed; request answered with an error (error={}, suppressed={})", ex.what(),
                      s_queryThrottle.suppressed());
        return fill(resp, 503, R"({"error":"the conversation could not be read"})");
    }

    fill(resp, 200, json{{"oid", oid}, {"messages", std::move(out)}}.dump());
}

void ChatController::sessionDelete(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    const std::string owner = ownerOf(sm, req);
    if (owner.empty())
        return fill(resp, 401, R"({"error":"unauthorized"})");

    json input;
    if (!parseBody(req, resp, input))
        return;

    const std::string oid = input.value("oid", std::string());
    if (oid.empty())
        return fill(resp, 400, R"({"error":"oid is required"})");

    const json payload = {{"delete", true}, {"session", oid}, {"owner", owner}};
    const std::string body = payload.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Mgmtd);
    msg->setDst(pz::ipc::IpcDaemon::Engined);
    msg->setCmd(pz::ipc::IpcCmd::ChatTurnStore);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(body.begin(), body.end()));
    sm.txRouter().handleIpcMessage(std::move(msg));

    LOG_DEBUG("Chat session delete forwarded to engined (session={})", oid);
    fill(resp, 202, json{{"oid", oid}, {"status", "pending"}}.dump());
}

void ChatController::sessionPatch(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp)
{
    const std::string owner = ownerOf(sm, req);
    if (owner.empty())
        return fill(resp, 401, R"({"error":"unauthorized"})");

    json input;
    if (!parseBody(req, resp, input))
        return;

    const std::string oid = input.value("oid", std::string());
    if (oid.empty())
        return fill(resp, 400, R"({"error":"oid is required"})");

    MgmtdServiceManager::ChatContext ctx;
    ctx.sessionOid = oid;
    ctx.ownerOid = owner;
    ctx.title = input.value("title", std::string());
    ctx.draft = input.value("draft", std::string());

    const json payload = {{"patch", true},
                          {"session", oid},
                          {"owner", owner},
                          {"title", ctx.title},
                          {"draft", ctx.draft}};
    const std::string body = payload.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Mgmtd);
    msg->setDst(pz::ipc::IpcDaemon::Engined);
    msg->setCmd(pz::ipc::IpcCmd::ChatTurnStore);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
    msg->setPayload(std::vector<std::uint8_t>(body.begin(), body.end()));
    sm.txRouter().handleIpcMessage(std::move(msg));

    fill(resp, 202, json{{"oid", oid}, {"status", "pending"}}.dump());
}


void ChatController::onGrpcResponse(MgmtdServiceManager& sm, WebEvent& event)
{
    if (event.grpcType() == WebGrpcEventType::ChatResponse)
    {
        const nlohmann::json body = nlohmann::json::parse(event.json(), nullptr, false);
        if (!body.is_discarded() && body.value("partial", false))
        {
            sm.appendChatPartial(event.ticket(), body.value("text", std::string()));
            return;
        }
    }

    sm.setChatResult(event.ticket(), event.takeJson());
}

}
