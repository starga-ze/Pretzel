#include "service/chat/ChatService.h"

#include "service/EnginedServiceManager.h"
#include "service/chat/ChatEvent.h"

#include "db/Database.h"
#include "ipc/IpcMessage.h"
#include "util/Logger.h"

#include <nlohmann/json.hpp>

#include <cstdint>
#include <string>

namespace pz::engined
{

namespace
{
constexpr int kRetentionDays = 30;

constexpr auto kPruneInterval = std::chrono::hours(6);

std::string str(const nlohmann::json& j, const char* key)
{
    return j.contains(key) && j[key].is_string() ? j[key].get<std::string>() : std::string();
}

}

void ChatService::handleEvent(EnginedServiceManager& serviceManager, const ChatEvent& event)
{
    (void)serviceManager;

    switch (event.type())
    {
    case ChatEventType::ReceiveTurn:
        onTurn(event);
        break;

    default:
        LOG_WARN("Chat event dropped: unhandled type (type={})", static_cast<std::uint32_t>(event.type()));
        break;
    }
}

void ChatService::onTurn(const ChatEvent& event)
{
    const auto* in = event.message();
    if (!in || in->getPayload().empty())
    {
        LOG_WARN("Chat turn dropped: message carries no payload");
        return;
    }

    const auto& pl = in->getPayload();
    const std::string payload(reinterpret_cast<const char*>(pl.data()), pl.size());

    nlohmann::json root;
    try
    {
        root = nlohmann::json::parse(payload);
    }
    catch (const std::exception& e)
    {
        LOG_WARN("Chat turn dropped: payload is not valid JSON (error={})", e.what());
        return;
    }

    if (root.value("delete", false))
        removeSession(payload);
    else if (root.value("patch", false))
        patchSession(payload);
    else
        storeTurn(payload);

    pruneIfDue();
}

void ChatService::storeTurn(const std::string& payloadJson)
{
    const auto root = nlohmann::json::parse(payloadJson, nullptr, false);
    if (root.is_discarded())
        return;

    const std::string session = str(root, "session");
    const std::string owner = str(root, "owner");
    if (session.empty() || owner.empty())
    {
        LOG_WARN("Chat turn dropped: no session or owner");
        return;
    }

    auto& db = pz::db::Database::instance();

    const bool sessionOk = db.exec(
        "INSERT INTO chat_session (oid, owner, service, title, model, draft, updated_at) "
        "VALUES ($1, $2, $3, $4, $5, $6, now()) "
        "ON CONFLICT (oid) DO UPDATE SET "
        "  title = EXCLUDED.title, model = EXCLUDED.model, draft = EXCLUDED.draft, "
        "  updated_at = now()",
        {session, owner, str(root, "service"), str(root, "title"), str(root, "model"),
         str(root, "draft")});

    if (!sessionOk)
    {
        LOG_ERROR("Chat turn not stored: chat_session write failed — check the database (session={})", session);
        return;
    }

    int stored = 0;
    for (const auto& m : root.value("messages", nlohmann::json::array()))
    {
        if (!m.is_object())
            continue;

        const std::string oid = str(m, "oid");
        if (oid.empty())
            continue;

        const auto written = db.queryRows(
            "INSERT INTO chat_message "
            "  (oid, session, seq, role, content, model, ok, code, latency_ms, scan) "
            "VALUES ($1, $2, "
            "        (SELECT COALESCE(MAX(seq), -1) + 1 FROM chat_message WHERE session = $2), "
            "        $3, $4, NULLIF($5,''), "
            "        CASE WHEN $6 = '' THEN NULL ELSE $6::boolean END, "
            "        NULLIF($7,''), CASE WHEN $8 = '' THEN NULL ELSE $8::int END, "
            "        CASE WHEN $9 = '' THEN NULL ELSE $9::jsonb END) "
            "ON CONFLICT (oid) DO NOTHING "
            "RETURNING seq",
            {oid, session, str(m, "role"), str(m, "content"),
             str(m, "model"),
             m.contains("ok") && m["ok"].is_boolean() ? (m["ok"].get<bool>() ? "true" : "false") : "",
             str(m, "code"),
             m.contains("latency_ms") && m["latency_ms"].is_number()
                 ? std::to_string(m["latency_ms"].get<int>()) : "",
             m.contains("scan") && !m["scan"].is_null() ? m["scan"].dump() : ""});

        if (!written.empty())
            ++stored;
        else
            LOG_DEBUG("Chat message not written: already stored or insert refused (session={}, oid={})", session, oid);
    }

    LOG_DEBUG("Chat turn stored (session={}, messages={})", session, stored);
}

void ChatService::removeSession(const std::string& payloadJson)
{
    const auto root = nlohmann::json::parse(payloadJson, nullptr, false);
    if (root.is_discarded())
        return;

    const std::string session = str(root, "session");
    const std::string owner = str(root, "owner");
    if (session.empty() || owner.empty())
    {
        LOG_WARN("Chat session delete dropped: no session or owner");
        return;
    }

    if (pz::db::Database::instance().exec(
            "DELETE FROM chat_session WHERE oid = $1 AND owner = $2", {session, owner}))
        LOG_DEBUG("Chat session deleted (session={})", session);
    else
        LOG_WARN("Chat session delete failed: no matching session for this owner, or the database refused (session={})",
                 session);
}

void ChatService::patchSession(const std::string& payloadJson)
{
    const auto root = nlohmann::json::parse(payloadJson, nullptr, false);
    if (root.is_discarded())
        return;

    const std::string session = str(root, "session");
    const std::string owner = str(root, "owner");
    if (session.empty() || owner.empty())
        return;

    pz::db::Database::instance().exec(
        "UPDATE chat_session SET title = $3, draft = $4 WHERE oid = $1 AND owner = $2",
        {session, owner, str(root, "title"), str(root, "draft")});
}

void ChatService::pruneIfDue()
{
    const auto now = std::chrono::steady_clock::now();
    if (m_lastPrune.time_since_epoch().count() != 0 && now - m_lastPrune < kPruneInterval)
        return;

    m_lastPrune = now;
    prune();
}

void ChatService::prune()
{
    pz::db::Database::instance().exec(
        "DELETE FROM chat_session WHERE updated_at < now() - ($1 || ' days')::interval",
        {std::to_string(kRetentionDays)});

    LOG_DEBUG("Chat sessions pruned (retention={}d)", kRetentionDays);
}

}
