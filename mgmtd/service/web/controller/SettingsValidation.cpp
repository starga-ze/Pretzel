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

// ASCII lower-case, for the comparisons that must not care about it — a header named
// "Authorization" and one named "authorization" are the same header. Spelled as a named function
// rather than std::transform with a lambda at each site: the lambda has to cast twice to be
// correct about char signedness, and three copies of that is three chances to get it wrong.
// A name/value list — an endpoint's query parameters, a SASE request's headers. Absent is fine;
// present and malformed is not.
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

// Every entry of one array passes its own check, and the first that does not names itself in
// `error`. `values` and `error` are parameters rather than captures: this writes to `error`, and a
// `[&]` closure that writes to an out-parameter of its enclosing function is the kind of thing a
// reader only discovers by reading the body.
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



// The scopes a commit may address, and the ones GET /api/settings projects for the editors.
// `global` is deliberately absent: it is infrastructure (the IPC socket, where logs go), not
// something an operator decides, and a console that offered to edit it would be offering to break
// the fabric the console itself answers on.
//
// "pretzel-ai" is here without being on the IPC fabric at all: it is a separate service reached
// over gRPC, but its deployment is operator-declared configuration and belongs in the same
// versioned document as everything else. What differs is delivery — engined's ConfigApply
// broadcast cannot reach it, so the section is pushed over the gRPC edge instead (ApplyConfig),
// and it is therefore absent from engined's bootstrap convergence set too: the fleet does not
// wait on a peer that is not on the bus.

// Domains the settings API does not project. `bootstrap` is internal tuning that lives in compiled
// defaults rather than the document; `auth` is served by its own endpoint (SsoController), which
// knows which of its fields may be shown.

// ── Commit schema ────────────────────────────────────────────────────────────
// The commit endpoint is generic — any domain of a known scope passes through — but the
// domains the UI publishes carry a declared schema, validated here so a malformed entry never
// reaches the running_config. One schema per (scope, domain, key); everything else is opaque.
//
// Every configuration object is identified by exactly one field, `oid`: a UUID string issued at
// creation and immutable for the object's lifetime. Cross-references (site, auth_profile,
// object) carry the referent's oid.

// pretzel.site.ngfw_devices / sase_devices — Devices (www/js/config.js). The array is the type,
// so there is no device_type field. Both kinds need an oid and an access target:
//   ngfw: { oid, name, description?, site?, target, fingerprint? }   fingerprint from the API Key test
//   sase: { oid, name, description?, site?, target, health:{url,body}? }   api-key lives in the DB, not here
bool validDevice(const json& d)
{
    if (!d.is_object())
        return false;
    return !d.value("oid", std::string()).empty() && !d.value("target", std::string()).empty();
}

// pretzel.site.sites — Sites, one per customer (www/js/sites.js).
//   { oid, name, description? }
bool validSite(const json& s)
{
    if (!s.is_object())
        return false;
    return !s.value("oid", std::string()).empty() && !s.value("name", std::string()).empty();
}

// pretzel.connector.api_credentials — API Keys (www/js/api-keys.js). Bound to a device because a PAN-OS key is
// issued by one box and worthless on another. The password and the issued key are NOT here:
// running_config is append-versioned and shown verbatim in the review diff, so a secret written
// there would be permanent and visible. They stay in the operator's browser until the encrypted
// credential store exists, and a commit carrying one is refused below.
//   { oid, name, description?, device, endpoint, username? }
bool validApiKey(const json& k)
{
    if (!k.is_object())
        return false;
    if (k.value("oid", std::string()).empty() || k.value("name", std::string()).empty() ||
        k.value("device", std::string()).empty())
        return false;

    // The endpoint is operator-entered and interpreted per device type — an NGFW device path
    // ("/api/…") or a SASE auth host+path ("auth.…/oauth2/access_token"). Both shapes (and empty) are
    // accepted here; the frontend validates the shape per type and collectord parses it.

    for (const auto* secret : {"password", "secret", "api_key", "key"})
    {
        if (k.contains(secret))
            return false;
    }
    return true;
}

// pretzel.connector.endpoints — API Endpoints (www/js/endpoints.js). Device-independent on purpose: the
// definition is reusable, and a test names an API Key, which carries the device it was issued by.
// The release sits inside the path (/restapi/v10.2/…) and pretzel does not rewrite it.
//
// Path AND parameters together: an endpoint is a complete, callable request, which is why this
// page can test one on its own. Two firewalls needing different arguments (vsys1 vs vsys2) are
// two endpoints rather than one endpoint parameterised at every use — that keeps a connector a
// pure schedule, and makes a PAN-OS upgrade a matter of publishing the new release's path as a
// second endpoint and re-pointing the collections that moved.
//   { oid, name, description?, path, api_type?, params?: [{name, value}] }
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

    // The device type an endpoint was written for. Everything below it is disjoint: an NGFW endpoint
    // is a path on the operator's own firewall, a SASE endpoint is an absolute URL on a Palo Alto
    // cloud product. Absent means ngfw — every endpoint written before SASE support was one.
    const std::string deviceType = e.value("device_type", std::string("ngfw"));
    if (deviceType != "ngfw" && deviceType != "sase")
        return false;

    // `subtype` is the one sub-choice under the device type — the PAN-OS API for ngfw, the cloud
    // product for sase. It replaced the old api_type/product pair; both are still accepted so an
    // endpoint committed before the merge stays valid.
    const std::string subtype = e.value(
        "subtype", deviceType == "sase" ? e.value("product", std::string("ztna"))
                                        : e.value("api_type", std::string()));

    if (deviceType == "sase")
    {
        // ZTNA, Strata Cloud Manager and Prisma Browser are served today. A product not on this
        // list is refused rather than accepted-and-ignored, so a commit cannot leave an endpoint
        // that looks configured and never collects.
        //
        // All three speak JSON over the same OAuth bearer with the same tsg_id scope; the subtype
        // decides only which host and path layout the operator is seeded with. So adding one here
        // is the whole server-side change — the collector treats them identically.
        if (subtype != "ztna" && subtype != "scm" && subtype != "pab")
            return false;

        // The host belongs to the endpoint, not the device: a SASE "device" is a tenant (the tsg_id
        // the token is scoped to), and one tenant is read through several product hosts.
        const std::string host = e.value("host", std::string());
        if (host.empty() || host.find('/') != std::string::npos)
            return false;

        if (!validNameValueList(e, "headers"))
            return false;

        // The bearer token is minted per call and must never be configuration.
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

// pretzel.connector.connectors — API Connectors (www/js/api-connectors.js).
//   { oid, name, description?, object, auth_profile,
//     items: [{ endpoint, poll_interval_sec, enabled }] }
//
// The collection policy for one inventory object: which credential to use against it, and which
// endpoints to poll how often. One connector per object, so a device's whole schedule is in one
// place. `object`, `auth_profile` and each item's `endpoint` are oid references; the targets are
// checked in validateApiReferences, which can see the other arrays.
bool validApiConnector(const json& c)
{
    if (!c.is_object())
        return false;

    if (c.value("oid", std::string()).empty() || c.value("object", std::string()).empty() ||
        c.value("auth_profile", std::string()).empty())
        return false;

    // Rejected explicitly rather than ignored: before connectors became schedules they carried a
    // single endpoint and its parameters inline, and silently accepting that shape would leave a
    // connector that collects nothing while looking configured.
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

// Referential integrity across the three api arrays.
//
// A commit usually carries only one of them — the endpoints page publishes just `endpoints` —
// so the rule runs against the EFFECTIVE post-commit view: what is already stored, overlaid
// with what is arriving. That catches both directions at once: deleting an endpoint a stored
// connector still points at, and adding a connector that points at nothing.
//
// The rule itself is pz::config::checkApiReferences, which takes the assembled section and
// nothing else; only the assembling belongs here.
bool validateApiReferences(const json& values, std::string& error)
{
    json effective = pz::config::Config::section(pz::config::scope::kPretzel, "connector");
    if (!effective.is_object())
        effective = json::object();

    for (auto it = values.begin(); it != values.end(); ++it)
        effective[it.key()] = it.value();

    return pz::config::checkApiReferences(effective, error);
}

// No key, token or password may be committed. running_config is append-versioned, rendered verbatim
// in the review diff and written out by Save-to-file, so a secret written here would be permanent
// and readable by every reviewer. Each vendor's API key is held sealed in
// ai_provider_credential_state under the provider's own id instead; these domains carry only the
// declaration around it.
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

// The three vendors the assistant may be pointed at. Fixed, not an open list: each one is a
// deliberate integration — an endpoint that speaks the OpenAI chat-completions shape, a sealed key
// slot under the same id, and a console row — and a fourth id arriving in a commit would name a
// provider nothing downstream knows how to serve.
//
// Named for the VENDOR, not the model family. The key belongs to Anthropic and the endpoint answers
// for Anthropic; "claude" is what they serve, and using it here made every qualified model name say
// it twice ("claude/claude-opus-5") while naming the wrong thing.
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

// pretzel-ai.providers — the vendors this appliance has an account with, and which of their models
// it may ask for.
//   { list: [{ id, models: [{ id, label? }] }] }
//
// An entry carries exactly what an operator chooses. It does NOT carry:
//   the endpoint  a fact about the vendor, not a setting. Compiled in on the pretzel-ai side, so
//                 an operator cannot point "openai" at something that is not OpenAI, and so a new
//                 vendor is a code change on the side that has to speak its dialect anyway.
//   the API key   sealed in ai_provider_credential_state under this same id. running_config is
//                 append-versioned and rendered verbatim in the review diff.
//   enabled       removing the entry is how a vendor is taken out of service, the same as every
//                 other list in this document. A second way to say "off" is a second state to keep
//                 in step with the first.
//
// The list may be empty and may hold one, two or three entries — a fresh appliance has none. What
// it may not do is name a vendor twice, or name one nothing downstream can serve.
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
            // The vendor is the entry this sits under. A qualified name here would go out to the
            // vendor with the prefix still on it, and refusing it is how that stays visible —
            // stripping it would hide that the two halves disagreed about who serves the model.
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

// pretzel-ai.route — one entry per engine pretzel-ai runs: how its turns reach a model, and who
// inspects them. Renamed from pretzel-ai.guardrail on 2026-09-07; Config::seedStore migrates the
// stored key, so nothing here reads the old spelling.
//   { list: [{ service, transport, guardrail, checkpoints{...}, airs{...}, gateway{...}, shape{...} }] }
//
// Two engines, each configurable once. Chat calls a model and returns; Agent loops through tool
// calls. They are separate entries because the question "what should be inspected here" has
// different answers — Agent has two checkpoints Chat does not.
//
// No api_key anywhere in here: both subscriptions are sealed in ai_route_credential_state and
// a commit carrying one is refused by rejectSecrets, same as a vendor's.
//
// No endpoint either, and that is not an omission the operator can correct: each is a fact about
// the service being called, compiled into pretzel-ai, which has to speak its dialect anyway.
constexpr const char* kAiServices[] = {"chat", "agent"};

// TWO axes, and two fields since 2026-09-07. Which transport carries the completion and who
// inspects the turn were one string — "ai_gateway" named a route and an inspector at once — and
// that single field could say neither "the gateway for its routing with the scanning held on the
// appliance" nor "the gateway purely for routing, nothing inspecting". Both are deployments
// customers ask for. The two now multiply out with no unreachable pair between them.
//
// One word for one concept: pretzel-ai's config, its builders and its logs all say `transport`,
// and a console that called the same axis something else would make the two impossible to read
// against each other.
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

    // The two fields with a fixed vocabulary, and the one pair of them that is not a deployment.
    // Checked here because a value that fell through would reach pretzel-ai as an unbuildable
    // configuration and refuse the whole push — which reports as "the assistant stopped working"
    // rather than as "guardrail is misspelt".
    const std::string guardrail = e.value("guardrail", std::string());
    if (!inList(guardrail, kGuardrailKinds, std::size(kGuardrailKinds)))
    {
        error = at + ".guardrail must be one of none, api_application — got '"
              + guardrail + "'";
        return false;
    }

    // Required, with no default read in for it. An absent transport is a row nobody has answered
    // the question for, and answering it here — "direct", say — would be mgmtd deciding which path
    // a customer's turns take.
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

    // The two blocks carry only what their guardrail needs. Neither is required — an entry that
    // has not been given a profile yet is a configuration in progress, and refusing to store it
    // would mean an operator cannot save half the form.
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
        // Nothing is checked beyond the type. What a reasonable token cap is depends on the model,
        // and an appliance that refused 200000 because it looked large would be wrong the week a
        // model shipped with a larger window.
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
        // One entry per engine. A second would leave which of the two is deployed to whichever the
        // assembler happened to reach first.
        if (!seen.insert(e.value("service", std::string())).second)
        {
            error = at + " repeats service '" + e.value("service", std::string()) + "'";
            return false;
        }
    }
    return true;
}

// pretzel.user — the local accounts, declared. Passwords are NOT here.
//   { list: [{ oid, username, role, description? }] }
//
// Two roles, and the difference is account management: an admin may add, remove and set passwords
// for other accounts, and a user may not. Everything else on this appliance is open to both — the
// role says what it says and no more, which is why it is not called "viewer".
//
// At least one admin must remain, for the same reason at least one account must: an appliance whose
// accounts nobody can manage is one that cannot be recovered from the console.
//
// Same split as connector.api_credentials: this document says which accounts exist, and
// local_users holds what proves one. A commit carrying a password is refused by rejectSecrets
// below, which is what keeps a hash out of a document that is append-versioned, rendered verbatim
// in the review diff and written out by Save-to-file.
//
// The username is the login handle and has to be unique. It is also immutable once published —
// enforced in the console rather than here, because this endpoint sees one commit and not the
// history that would make a rename visible.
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
    // What a login form and a database key can both carry without surprises. Refused rather than
    // trimmed: an account whose name is not what the operator typed is one they cannot sign in as.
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
        // The appliance would have no way in. Refused at the commit rather than left to the
        // console's disabled button: the button is a courtesy and this is the rule.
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
        // Case-insensitively: two accounts an operator cannot tell apart are two accounts one of
        // them will sign in to by mistake.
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

// Shape only: every entry in every array this domain owns is well-formed on its own. Deliberately
// says nothing about references — those cannot be judged one change at a time, see below.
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

// Referential integrity, run once per (scope, domain) over the MERGED values of every change in
// the batch that targets it — never per change. The three API editors each publish their own slice
// of pretzel.connector (endpoints.js sends `endpoints`, api-connectors.js sends `connectors`,
// api-keys.js sends `api_credentials`), so one operator action routinely arrives as several sibling
// entries. Checking a connector entry against the stored config alone would reject the commonest
// edit there is — add an endpoint and attach it — because the endpoint it points at is sitting in
// the sibling entry, not yet in the database.
bool validateCommitRefs(const std::string& scopeName, const std::string& domain, const json& values,
                        std::string& error)
{
    if (scopeName == pz::config::scope::kPretzel && domain == "connector")
        return validateApiReferences(values, error);

    return true;
}

}
