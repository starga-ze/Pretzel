#pragma once

#include <cstdint>
#include <string>
#include <unordered_map>

namespace pz::mgmtd
{

class MgmtdServiceManager;
class AuthEvent;

class AuthService
{
public:
    void handleEvent(MgmtdServiceManager& serviceManager, const AuthEvent& event);

    struct LoginResult
    {
        bool success{false};
        std::string sessionId;
        bool mustChange{false};
        bool rehashNeeded{false};
        bool throttled{false};
    };

    AuthService() = default;

    struct Credential
    {
        std::string passwordHash;
        std::string salt;
    };

    bool loadCredential();

    LoginResult login(const std::string& username, const std::string& password);

    std::string createSsoSession(const std::string& username);

    bool checkPassword(const std::string& username, const std::string& password) const;

    Credential makeCredential(const std::string& newPassword) const;

    std::string sessionRole(const std::string& sessionId) const;

    bool sessionIsAdmin(const std::string& sessionId) const
    {
        return sessionRole(sessionId) == kRoleAdmin;
    }

    bool mustChangePassword(const std::string& sessionId) const;

    bool adminSetupPending() const;

    bool credentialLoaded() const
    {
        return m_loaded;
    }

    static constexpr const char* kRoleAdmin = "admin";
    static constexpr const char* kRoleUser = "user";

    std::uint64_t sessionTtlSec() const
    {
        return m_sessionTtlSec;
    }

    bool validateSession(const std::string& sessionId);

    bool renewSession(const std::string& sessionId);

    void logout(const std::string& sessionId);

    std::string sessionUser(const std::string& sessionId) const;

private:
    struct Session
    {
        std::uint64_t expiresAt{0};
        std::string username;
        std::string role;
        bool mustChange{false};
    };

    struct Stored
    {
        std::string username;
        std::string passwordHash;
        std::string salt;
        bool mustChange{false};
        bool found{false};
    };

    static Stored readAccount(const std::string& username);
    static std::string declaredRole(const std::string& username);

    static std::uint64_t now();
    static std::string generateSessionId();

    struct Throttle
    {
        int failures{0};
        std::uint64_t nextAllowedAt{0};
    };

    static constexpr int kFreeAttempts = 5;
    static constexpr std::uint64_t kMaxBackoffSec = 30;
    static constexpr std::size_t kMaxThrottled = 64;

    bool throttled(const std::string& username);
    void noteLoginFailure(const std::string& username);

private:
    std::unordered_map<std::string, Session> m_sessions;
    std::unordered_map<std::string, Throttle> m_throttles;

    bool m_loaded{false};
    std::uint64_t m_sessionTtlSec{1800};
};

}
