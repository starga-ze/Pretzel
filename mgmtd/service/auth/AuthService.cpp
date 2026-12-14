#include "service/auth/AuthService.h"

#include "algorithm/Hex.h"

#include "service/MgmtdServiceManager.h"
#include "service/auth/AuthEvent.h"

#include "config/Config.h"
#include "db/Database.h"
#include "util/LogThrottle.h"
#include "util/Logger.h"
#include "util/PasswordHash.h"

#include <nlohmann/json.hpp>


#include <algorithm>
#include <chrono>

namespace pz::mgmtd
{
AuthService::Stored AuthService::readAccount(const std::string& username)
{
    Stored out;
    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            "SELECT username, password_hash, salt, must_change FROM local_users "
            "WHERE username = $1 LIMIT 1",
            {username});
        if (rows.empty() || rows.front().size() < 4)
            return out;

        out.username = rows.front()[0];
        out.passwordHash = rows.front()[1];
        out.salt = rows.front()[2];
        out.mustChange = (rows.front()[3] == "t");
        out.found = true;
    }
    catch (const std::exception& ex)
    {
        LOG_ERROR("Local account lookup failed: local_users query error; login refused (error={})", ex.what());
    }
    return out;
}

std::string AuthService::declaredRole(const std::string& username)
{
    const auto& users = pz::config::Config::section(pz::config::scope::kPretzel, "user");
    for (const auto& u : users.value("list", nlohmann::json::array()))
    {
        if (u.is_object() && u.value("username", std::string()) == username)
        {
            const std::string role = u.value("role", std::string());
            return role == kRoleAdmin ? kRoleAdmin : kRoleUser;
        }
    }
    return kRoleUser;
}

bool AuthService::loadCredential()
{
    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            "SELECT count(*) FROM local_users WHERE password_hash <> ''");
        m_loaded = !rows.empty() && !rows.front().empty() && rows.front()[0] != "0";
    }
    catch (const std::exception& ex)
    {
        LOG_DEBUG("Local account count query failed (error={})", ex.what());
        m_loaded = false;
    }

    static pz::util::FailureLatch s_loadLatch;
    if (!m_loaded)
    {
        if (s_loadLatch.fail())
            LOG_WARN("No usable local account in local_users; console logins refused, retrying every 1s — is the "
                     "database up and seeded?");
    }
    else if (s_loadLatch.ok())
    {
        s_loadLatch.reset();
    }
    return m_loaded;
}

bool AuthService::adminSetupPending() const
{
    try
    {
        const auto rows = pz::db::Database::instance().queryRows(
            "SELECT count(*) FROM local_users WHERE must_change");
        return !rows.empty() && !rows.front().empty() && rows.front()[0] != "0";
    }
    catch (const std::exception& ex)
    {
        LOG_ERROR("Admin setup check failed: local_users query error (error={})", ex.what());
    }
    return false;
}

AuthService::LoginResult AuthService::login(const std::string& username, const std::string& password)
{
    if (throttled(username))
    {
        LoginResult blocked;
        blocked.throttled = true;
        return blocked;
    }

    const Stored account = readAccount(username);
    if (!account.found || account.passwordHash.empty())
    {
        return {};
    }

    if (!pz::util::verifyPassword(password, account.salt, account.passwordHash))
    {
        noteLoginFailure(username);
        return {};
    }

    m_throttles.erase(username);

    const auto sessionId = generateSessionId();
    if (sessionId.empty())
    {
        LOG_ERROR("Login refused: session id generation failed (no entropy?) (username={})", account.username);
        return {};
    }

    Session session;
    session.expiresAt = now() + m_sessionTtlSec;
    session.username = account.username;
    session.role = declaredRole(account.username);
    session.mustChange = account.mustChange;
    m_sessions[sessionId] = session;

    LOG_INFO("Console login (username={}, role={})", account.username, session.role);

    LoginResult result;
    result.success = true;
    result.sessionId = sessionId;
    result.mustChange = account.mustChange;
    result.rehashNeeded = pz::util::needsRehash(account.passwordHash);
    return result;
}

bool AuthService::throttled(const std::string& username)
{
    const auto it = m_throttles.find(username);
    return it != m_throttles.end() && now() < it->second.nextAllowedAt;
}

void AuthService::noteLoginFailure(const std::string& username)
{
    if (m_throttles.size() >= kMaxThrottled && m_throttles.find(username) == m_throttles.end())
        m_throttles.erase(m_throttles.begin());

    Throttle& t = m_throttles[username];
    ++t.failures;

    if (t.failures <= kFreeAttempts)
        return;

    std::uint64_t delay = 1;
    for (int i = kFreeAttempts + 1; i < t.failures && delay < kMaxBackoffSec; ++i)
        delay *= 2;
    delay = std::min(delay, kMaxBackoffSec);

    t.nextAllowedAt = now() + delay;

    LOG_WARN("Login throttled after repeated failures; next attempt allowed in {}s (username={}, failures={})", delay,
             username, t.failures);
}

std::string AuthService::createSsoSession(const std::string& username)
{
    const auto sessionId = generateSessionId();
    Session session;
    session.expiresAt = now() + m_sessionTtlSec;
    session.username = username;
    session.role = declaredRole(username);
    m_sessions[sessionId] = session;
    return sessionId;
}

std::string AuthService::sessionUser(const std::string& sessionId) const
{
    auto it = m_sessions.find(sessionId);
    if (it == m_sessions.end() || now() > it->second.expiresAt)
        return {};
    return it->second.username;
}

std::string AuthService::sessionRole(const std::string& sessionId) const
{
    const auto it = m_sessions.find(sessionId);
    if (it == m_sessions.end() || now() > it->second.expiresAt)
        return {};
    return it->second.role;
}

bool AuthService::mustChangePassword(const std::string& sessionId) const
{
    const auto it = m_sessions.find(sessionId);
    if (it == m_sessions.end() || now() > it->second.expiresAt)
        return false;
    return it->second.mustChange;
}

bool AuthService::checkPassword(const std::string& username, const std::string& password) const
{
    const Stored account = readAccount(username);
    if (!account.found || account.passwordHash.empty())
        return false;
    return pz::util::verifyPassword(password, account.salt, account.passwordHash);
}

AuthService::Credential AuthService::makeCredential(const std::string& newPassword) const
{
    Credential cred;
    cred.salt = pz::util::generateSalt();
    if (cred.salt.empty())
    {
        LOG_ERROR("Credential not created: salt generation failed (no entropy?)");
        return {};
    }

    cred.passwordHash = pz::util::hashPassword(newPassword, cred.salt);
    if (cred.passwordHash.empty())
    {
        LOG_ERROR("Credential not created: password hashing failed");
        return {};
    }

    return cred;
}

bool AuthService::validateSession(const std::string& sessionId)
{
    if (sessionId.empty())
    {
        return false;
    }

    auto it = m_sessions.find(sessionId);
    if (it == m_sessions.end())
    {
        return false;
    }

    if (now() > it->second.expiresAt)
    {
        m_sessions.erase(it);
        return false;
    }

    return true;
}

bool AuthService::renewSession(const std::string& sessionId)
{
    if (!validateSession(sessionId))
    {
        return false;
    }

    m_sessions[sessionId].expiresAt = now() + m_sessionTtlSec;
    return true;
}

void AuthService::logout(const std::string& sessionId)
{
    m_sessions.erase(sessionId);
}

std::uint64_t AuthService::now()
{
    return std::chrono::duration_cast<std::chrono::seconds>(std::chrono::system_clock::now().time_since_epoch())
        .count();
}

std::string AuthService::generateSessionId()
{
    return pz::algorithm::randomHex(32);
}

void AuthService::handleEvent(MgmtdServiceManager& serviceManager, const AuthEvent& event)
{
    if (event.type() != AuthEventType::ReceiveSamlAcsResponse)
    {
        LOG_WARN("Auth event dropped: unhandled type (type={})", static_cast<std::uint32_t>(event.type()));
        return;
    }

    const auto* msg = event.message();
    if (!msg)
    {
        LOG_WARN("SAML ACS response dropped: event carries no message");
        return;
    }

    const auto& pl = msg->getPayload();
    if (pl.empty())
    {
        LOG_WARN("SAML ACS response from authd is empty; login ticket failed (seq={})", msg->getSeqNo());
        serviceManager.setSsoResult(msg->getSeqNo(), R"({"ok":false,"error":"authd returned an empty result"})");
        return;
    }

    serviceManager.setSsoResult(msg->getSeqNo(), std::string(pl.begin(), pl.end()));
}

}
