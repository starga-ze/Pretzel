#include "service/web/controller/SettingsValidation.h"

#include "config/ApiRefs.h"
#include "config/Config.h"

#include <algorithm>
#include <cctype>
#include <cstddef>
#include <iterator>
#include <set>
#include <string>
#include <vector>

namespace pz::mgmtd::settings
{

using json = nlohmann::json;

namespace
{
bool validNameValueList(const json& owner, const char* key)
{
    if (!owner.contains(key))
        return true;
    if (!owner[key].is_array())
        return false;
    for (const auto& pair : owner[key])
    {
        if (!pair.is_object() || pair.value("name", std::string()).empty())
            return false;
    }
    return true;
}

bool validateEntries(const json& values, std::string& error, const char* key,
                     bool (*validEntry)(const json&))
{
    if (!values.contains(key))
        return true;
    if (!values[key].is_array())
    {
        error = std::string(key) + " must be an array";
        return false;
    }

    std::size_t idx = 0;
    for (const auto& entry : values[key])
    {
        if (!validEntry(entry))
        {
            const std::string name = entry.is_object() ? entry.value("name", std::string()) : std::string();
            error = "invalid " + std::string(key) + " entry #" + std::to_string(idx)
                  + (name.empty() ? "" : " (\"" + name + "\")");
            return false;
        }
        ++idx;
    }
    return true;
}

std::string lowered(std::string s)
{
    for (char& c : s)
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}


bool validDevice(const json& d)
{
    if (!d.is_object())
        return false;
    return !d.value("oid", std::string()).empty() && !d.value("target", std::string()).empty();
}

bool validSite(const json& s)
{
    if (!s.is_object())
        return false;
    return !s.value("oid", std::string()).empty() && !s.value("name", std::string()).empty();
}

bool validApiKey(const json& k)
{
    if (!k.is_object())
        return false;
    if (k.value("oid", std::string()).empty() || k.value("name", std::string()).empty() ||
        k.value("device", std::string()).empty())
        return false;

    for (const auto* secret : {"password", "secret", "api_key", "key"})
    {
        if (k.contains(secret))
            return false;
    }
    return true;
}

bool validApiEndpoint(const json& e)
{
    if (!e.is_object())
        return false;
    if (e.value("oid", std::string()).empty() || e.value("name", std::string()).empty())
        return false;

    const std::string path = e.value("path", std::string());
    if (path.empty() || path.front() != '/')
        return false;

    if (!validNameValueList(e, "params"))
        return false;

    const std::string deviceType = e.value("device_type", std::string("ngfw"));
    if (deviceType != "ngfw" && deviceType != "sase")
        return false;

    const std::string subtype = e.value(
        "subtype", deviceType == "sase" ? e.value("product", std::string("ztna"))
                                        : e.value("api_type", std::string()));

    if (deviceType == "sase")
    {
        if (subtype != "ztna" && subtype != "scm" && subtype != "pab")
            return false;

        const std::string host = e.value("host", std::string());
        if (host.empty() || host.find('/') != std::string::npos)
            return false;

        if (!validNameValueList(e, "headers"))
            return false;

        for (const auto& h : e.value("headers", json::array()))
        {
            if (lowered(h.value("name", std::string())) == "authorization")
                return false;
        }
        return true;
    }

    if (!subtype.empty() && subtype != "xml" && subtype != "rest")
        return false;
    return true;
}

bool validApiConnector(const json& c)
{
    if (!c.is_object())
        return false;

    if (c.value("oid", std::string()).empty() || c.value("object", std::string()).empty() ||
        c.value("auth_profile", std::string()).empty())
        return false;

    if (c.contains("endpoint") || c.contains("params") || c.contains("poll_interval_sec"))
        return false;

    if (!c.contains("items"))
        return false;

    if (!c["items"].is_array())
        return false;

    for (const auto& item : c["items"])
    {
        if (!item.is_object())
            return false;

        if (item.value("endpoint", std::string()).empty())
            return false;

        if (item.contains("poll_interval_sec"))
        {
            if (!item["poll_interval_sec"].is_number_integer() ||
                item["poll_interval_sec"].get<std::int64_t>() < 1)
                return false;
        }

        if (item.contains("enabled") && !item["enabled"].is_boolean())
            return false;
    }

    return true;
}

bool validateApiReferences(const json& values, std::string& error)
{
    json effective = pz::config::Config::section(pz::config::scope::kPretzel, "connector");
    if (!effective.is_object())
        effective = json::object();

    for (auto it = values.begin(); it != values.end(); ++it)
        effective[it.key()] = it.value();

    return pz::config::checkApiReferences(effective, error);
}

bool rejectSecrets(const json& values, const char* domain, std::string& error)
{
    for (const auto* secret : {"api_key", "key", "token", "password", "secret"})
    {
        if (!values.contains(secret))
            continue;
        error = std::string(domain) + "." + secret + " is a credential and cannot be committed to "
                "the running configuration";
        return false;
    }
    return true;
}

constexpr const char* kAiProviders[] = {"openai", "google", "anthropic"};

bool knownAiProvider(const std::string& id)
{
    for (const auto* known : kAiProviders)
    {
        if (id == known)
            return true;
    }
    return false;
}

bool validateAiProviders(const json& values, std::string& error)
{
    if (!rejectSecrets(values, "providers", error))
        return false;
    if (!values.contains("list"))
        return true;
    if (!values["list"].is_array())
    {
        error = "providers.list must be an array";
        return false;
    }

    std::set<std::string> seen;
    std::size_t idx = 0;
    for (const auto& p : values["list"])
    {
        const std::string at = "providers.list[" + std::to_string(idx++) + "]";
        if (!p.is_object())
        {
            error = at + " is not an object";
            return false;
        }

        const std::string id = p.value("id", std::string());
        if (!knownAiProvider(id))
        {
            error = at + " has an unknown provider id '" + id + "' — one of openai, google, anthropic";
            return false;
        }
        if (!seen.insert(id).second)
        {
            error = at + " repeats provider '" + id + "'";
            return false;
        }

        if (!p.contains("models"))
            continue;

        if (!p["models"].is_array())
        {
            error = at + " (\"" + id + "\") models must be an array";
            return false;
        }

        std::set<std::string> models;
        std::size_t midx = 0;
        for (const auto& m : p["models"])
        {
            const std::string mat = at + ".models[" + std::to_string(midx++) + "]";
            if (!m.is_object() || m.value("id", std::string()).empty())
            {
                error = mat + " has no model id";
                return false;
            }
            const std::string mid = m.value("id", std::string());
            if (mid.find('/') != std::string::npos)
            {
                error = mat + " (\"" + mid + "\") must be the bare model name — the provider is "
                        "the entry it sits under";
                return false;
            }
            if (!models.insert(mid).second)
            {
                error = mat + " repeats model '" + mid + "'";
                return false;
            }
        }

        std::string secretError;
        if (!rejectSecrets(p, at.c_str(), secretError))
        {
            error = secretError;
            return false;
        }
    }

    return true;
}

constexpr const char* kAiServices[] = {"chat", "agent"};

constexpr const char* kTransports[] = {"direct", "ai_gateway"};
constexpr const char* kGuardrailKinds[] = {"none", "api_application"};

bool inList(const std::string& v, const char* const* list, std::size_t n)
{
    for (std::size_t i = 0; i < n; ++i)
        if (v == list[i])
            return true;
    return false;
}

bool validateServiceEntry(const json& e, const std::string& at, std::string& error)
{
    if (!e.is_object())
    {
        error = at + " must be an object";
        return false;
    }
    if (!rejectSecrets(e, at.c_str(), error))
        return false;

    const std::string service = e.value("service", std::string());
    if (!inList(service, kAiServices, std::size(kAiServices)))
    {
        error = at + ".service must be one of chat, agent — got '" + service + "'";
        return false;
    }

    const std::string guardrail = e.value("guardrail", std::string());
    if (!inList(guardrail, kGuardrailKinds, std::size(kGuardrailKinds)))
    {
        error = at + ".guardrail must be one of none, api_application — got '"
              + guardrail + "'";
        return false;
    }

    const std::string transport = e.value("transport", std::string());
    if (!inList(transport, kTransports, std::size(kTransports)))
    {
        error = at + ".transport must be one of direct, ai_gateway — got '" + transport + "'";
        return false;
    }


    if (const auto cp = e.find("checkpoints"); cp != e.end())
    {
        if (!cp->is_object())
        {
            error = at + ".checkpoints must be an object";
            return false;
        }
        for (const auto* f : {"prompt", "response", "tool_call", "tool_result"})
        {
            if (const auto it = cp->find(f); it != cp->end() && !it->is_boolean())
            {
                error = at + ".checkpoints." + f + " must be a boolean";
                return false;
            }
        }
    }

    for (const auto& [key, secretName] : {std::pair{"airs", "airs"}, std::pair{"gateway", "gateway"}})
    {
        const auto blk = e.find(key);
        if (blk == e.end())
            continue;
        if (!blk->is_object())
        {
            error = at + "." + key + " must be an object";
            return false;
        }
        std::string secretError;
        if (!rejectSecrets(*blk, (at + "." + secretName).c_str(), secretError))
        {
            error = secretError;
            return false;
        }
        if (const auto t = blk->find("timeout_sec");
            t != blk->end() && (!t->is_number() || t->get<double>() <= 0))
        {
            error = at + "." + key + ".timeout_sec must be a positive number";
            return false;
        }
    }

    if (const auto sh = e.find("shape"); sh != e.end())
    {
        if (!sh->is_object())
        {
            error = at + ".shape must be an object";
            return false;
        }
        if (const auto sp = sh->find("system_prompt"); sp != sh->end() && !sp->is_string())
        {
            error = at + ".shape.system_prompt must be a string";
            return false;
        }
        if (const auto mt = sh->find("max_tokens");
            mt != sh->end() && (!mt->is_number() || mt->get<double>() < 0))
        {
            error = at + ".shape.max_tokens must be a non-negative number";
            return false;
        }
    }

    return true;
}

bool validateAiServices(const json& values, std::string& error)
{
    if (!rejectSecrets(values, "route", error))
        return false;
    if (!values.contains("list"))
        return true;
    if (!values["list"].is_array())
    {
        error = "route.list must be an array";
        return false;
    }

    std::set<std::string> seen;
    std::size_t idx = 0;
    for (const auto& e : values["list"])
    {
        const std::string at = "route.list[" + std::to_string(idx++) + "]";
        if (!validateServiceEntry(e, at, error))
            return false;
        if (!seen.insert(e.value("service", std::string())).second)
        {
            error = at + " repeats service '" + e.value("service", std::string()) + "'";
            return false;
        }
    }
    return true;
}

bool validUserEntry(const json& u, const std::string& at, std::string& error)
{
    if (!u.is_object())
    {
        error = at + " must be an object";
        return false;
    }
    if (!rejectSecrets(u, at.c_str(), error))
        return false;
    if (u.value("oid", std::string()).empty())
    {
        error = at + " has no oid";
        return false;
    }

    const std::string role = u.value("role", std::string());
    if (role != "admin" && role != "user")
    {
        error = at + ".role must be admin or user — got '" + role + "'";
        return false;
    }

    const std::string name = u.value("username", std::string());
    if (name.empty())
    {
        error = at + " has no username";
        return false;
    }
    if (name.size() > 64)
    {
        error = at + ".username is longer than 64 characters";
        return false;
    }
    for (const unsigned char c : name)
    {
        const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                     || c == '.' || c == '-' || c == '_';
        if (!ok)
        {
            error = at + ".username may use letters, digits, dot, dash and underscore only";
            return false;
        }
    }
    return true;
}

bool validateUsers(const json& values, std::string& error)
{
    if (!rejectSecrets(values, "user", error))
        return false;
    if (!values.contains("list"))
        return true;
    if (!values["list"].is_array())
    {
        error = "user.list must be an array";
        return false;
    }
    if (values["list"].empty())
    {
        error = "at least one local account must remain — the appliance would have no way in";
        return false;
    }

    bool anyAdmin = false;
    for (const auto& u : values["list"])
    {
        if (u.is_object() && u.value("role", std::string()) == "admin")
        {
            anyAdmin = true;
            break;
        }
    }
    if (!anyAdmin)
    {
        error = "at least one account must be an admin — nobody could manage accounts otherwise";
        return false;
    }

    std::set<std::string> names, oids;
    std::size_t idx = 0;
    for (const auto& u : values["list"])
    {
        const std::string at = "user.list[" + std::to_string(idx++) + "]";
        if (!validUserEntry(u, at, error))
            return false;
        if (!oids.insert(u.value("oid", std::string())).second)
        {
            error = at + " repeats an oid";
            return false;
        }
        std::string lower = u.value("username", std::string());
        for (auto& c : lower)
            c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
        if (!names.insert(lower).second)
        {
            error = at + " repeats the username '" + u.value("username", std::string()) + "'";
            return false;
        }
    }
    return true;
}

}

const char* const kSettingsScopes[2] = {
    pz::config::scope::kPretzel,
    pz::config::scope::kPretzelAi,
};

const char* const kHiddenDomains[2] = {
    "bootstrap",
    "auth",
};

bool validateCommitShape(const std::string& scopeName, const std::string& domain, const json& values,
                         std::string& error)
{
    if (scopeName == pz::config::scope::kPretzel && domain == "site")
        return validateEntries(values, error, "sites", validSite) && validateEntries(values, error, "ngfw_devices", validDevice) &&
               validateEntries(values, error, "sase_devices", validDevice);

    if (scopeName == pz::config::scope::kPretzel && domain == "connector")
        return validateEntries(values, error, "api_credentials", validApiKey) && validateEntries(values, error, "endpoints", validApiEndpoint) &&
               validateEntries(values, error, "connectors", validApiConnector);

    if (scopeName == pz::config::scope::kPretzelAi && domain == "providers")
        return validateAiProviders(values, error);

    if (scopeName == pz::config::scope::kPretzelAi && domain == "route")
        return validateAiServices(values, error);

    if (scopeName == pz::config::scope::kPretzel && domain == "user")
        return validateUsers(values, error);

    return true;
}

bool validateCommitRefs(const std::string& scopeName, const std::string& domain, const json& values,
                        std::string& error)
{
    if (scopeName == pz::config::scope::kPretzel && domain == "connector")
        return validateApiReferences(values, error);

    return true;
}

}
