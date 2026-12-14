#include "db/Database.h"

#include <iostream>
#include <libpq-fe.h>

namespace pz::db
{

namespace
{

// libpq's notice processor, installed to throw the notices away. Its signature is libpq's, which
// is why both parameters are unnamed — there is nothing to do with either.
void discardNotice(void*, const char*)
{
}

constexpr const char* kSchemaDDL = R"SQL(
CREATE TABLE IF NOT EXISTS startup_config (
    oid         INT PRIMARY KEY DEFAULT 1 CHECK (oid = 1),
    config_json JSONB NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS running_config (
    oid          BIGSERIAL   PRIMARY KEY,
    version      BIGINT      NOT NULL UNIQUE,
    config_json  JSONB       NOT NULL,
    committed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    state        TEXT        NOT NULL DEFAULT 'active'
        CONSTRAINT running_config_state_check CHECK (state IN ('pending','active','superseded'))
);
-- The local accounts' secrets. Which accounts exist is declared in running_config
-- (pretzel.user.list) and this holds only what proves one, keyed by the same oid.
--
--   username  the login handle. Primary key because it is what someone types and what every read
--             here is by. It is NOT an identity: a name can be given up and taken by someone else.
--   oid       the identity. Issued once at creation, never updated, and what durable ownership —
--             a person's assistant conversations — is keyed on.
CREATE TABLE IF NOT EXISTS local_users (
    username      TEXT PRIMARY KEY,
    oid           TEXT NOT NULL UNIQUE DEFAULT gen_random_uuid()::text,
    password_hash TEXT NOT NULL,
    salt          TEXT NOT NULL,
    -- True only for the account the seeder creates, and only until someone signs in as it and
    -- replaces the factory password. An account made from the console is never in this state:
    -- a forced change is what "this appliance has not been set up" looks like, and it would mean
    -- nothing if a routine account creation raised it too.
    must_change   BOOLEAN NOT NULL DEFAULT false,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- ── Config vs state ─────────────────────────────────────────────────────────────
-- running_config holds what the OPERATOR declared: sites, devices, API keys, endpoints,
-- connectors. It is append-versioned, diffed before publish and revertable, so only things a
-- human authored belong in it.
--
-- Everything the SYSTEM produces lives in the tables below instead — issued API keys, expiry,
-- probe status, test outcomes. Writing those into running_config would mint a new configuration
-- version every time a key was re-issued or a probe answered, and would show machine noise in
-- the operator's review diff. engined is the single writer for all of them.

-- Devices projected from running_config, plus live reachability. A pure projection (rebuilt
-- from config on every reload). NGFW and SASE are separate tables (the table IS the type, no
-- device_type discriminator); each row mixes projected config fields with runtime state.
CREATE TABLE IF NOT EXISTS api_credential_state (
    oid            TEXT PRIMARY KEY,
    id_enc         TEXT,
    pw_enc         TEXT,
    key_enc     TEXT,
    issued_at      TIMESTAMPTZ,
    expires_at     TIMESTAMPTZ,
    last_test_at   TIMESTAMPTZ,
    last_test_ok   BOOLEAN,
    last_test_note TEXT,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ai_provider_credential_state (
    id             TEXT PRIMARY KEY CHECK (id IN ('openai', 'google', 'anthropic')),
    key_enc        TEXT,            -- AES-256-GCM, base64(nonce ‖ tag ‖ ciphertext)
    last_test_at   TIMESTAMPTZ,
    last_test_ok   BOOLEAN,
    last_test_note TEXT,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Upgrade path for the CHECK above, and for two constraint names left behind by earlier renames.
--
-- The vendor list is closed the same way the route's pair is: a provider whose endpoint is not
-- compiled into pretzel-ai cannot serve a turn, so a row for one is key material nothing can spend.
-- One such row was found on 2026-09-07 — 'claude', left over from before the provider was renamed
-- to 'anthropic' — and it was invisible to the console, which filters the credential endpoint by
-- the same list. engined now prunes these on every commit; the constraint is what stops one being
-- written in the first place, and it is the asymmetry with the table below that let it happen.
--
-- Violating rows are DELETEd rather than left for the ALTER to trip over. A constraint that cannot
-- be added fails ensureSchema, which fails engined's preflight, which stops the appliance booting —
-- and the rows it would trip over are, by the definition the constraint states, meaningless.
DO $ai_provider_cred_upgrade$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_gateway_credential_state_pkey') THEN
        ALTER TABLE ai_provider_credential_state
            RENAME CONSTRAINT ai_gateway_credential_state_pkey TO ai_provider_credential_state_pkey;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conname = 'ai_provider_credential_state_id_check') THEN
        DELETE FROM ai_provider_credential_state WHERE id NOT IN ('openai', 'google', 'anthropic');
        ALTER TABLE ai_provider_credential_state
            ADD CONSTRAINT ai_provider_credential_state_id_check
            CHECK (id IN ('openai', 'google', 'anthropic'));
    END IF;
END
$ai_provider_cred_upgrade$;

-- Renamed from ai_guardrail_credential_state on 2026-09-07, when the console page it belongs to
-- became AI Route. RENAME rather than a new table plus a copy: the rows hold sealed key material,
-- and a migration that re-inserts them is a migration that can half-succeed and leave an appliance
-- with a key it can no longer open. Guarded both ways so it is a no-op on a fresh database (no old
-- table) and on one already migrated (new table present), and it must stay AHEAD of the CREATE
-- below — running that first would make an empty table for the rename to refuse.
DO $ai_route_cred_rename$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables
                WHERE table_schema = current_schema() AND table_name = 'ai_guardrail_credential_state')
       AND NOT EXISTS (SELECT 1 FROM information_schema.tables
                        WHERE table_schema = current_schema() AND table_name = 'ai_route_credential_state')
    THEN
        ALTER TABLE ai_guardrail_credential_state RENAME TO ai_route_credential_state;
        -- RENAME TO does not carry the constraint names with it, and a table whose primary key
        -- still says ai_guardrail_ reads in \\d as though the rename half happened.
        ALTER TABLE ai_route_credential_state
            RENAME CONSTRAINT ai_guardrail_credential_state_pkey TO ai_route_credential_state_pkey;
        ALTER TABLE ai_route_credential_state
            RENAME CONSTRAINT ai_guardrail_credential_state_id_check TO ai_route_credential_state_id_check;
    END IF;
END
$ai_route_cred_rename$;

-- The route's API keys, sealed the same way and for the same reasons as the providers' above.
--
-- Its own table rather than a reserved id in that one. The two are the same shape and could have
-- shared, but they are not the same kind of thing: a provider row is one of a set an operator adds
-- to and removes from, and these are single facts about this appliance — there is one scan service
-- and one gateway account, and a second row for either would not mean anything. Sharing would also
-- have made every query that means "the vendors" carry a filter to exclude the rows that are not
-- vendors, which is the shape of bug that gets written once and found much later.
--
-- Two rows at most, and the check says which: 'airs' is the scan service's subscription, 'portkey'
-- the AI gateway's. Both are configured on the same console page and both are a single fact about
-- this appliance rather than one of a set, which is what separates them from the vendors next door.
-- Enumerated rather than left open so a caller that thought it was writing a keyed store cannot
-- invent a third id nothing downstream reads.
CREATE TABLE IF NOT EXISTS ai_route_credential_state (
    id             TEXT PRIMARY KEY CHECK (id IN ('airs', 'portkey')),
    key_enc        TEXT,            -- AES-256-GCM, base64(nonce ‖ tag ‖ ciphertext)
    last_test_at   TIMESTAMPTZ,
    last_test_ok   BOOLEAN,
    last_test_note TEXT,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The models each vendor's account actually serves, as the vendor's own list endpoint last
-- answered. Pure state, and the config-vs-state line runs exactly where it does for the tables
-- above: the operator declares WHICH models this appliance may ask for — that is providers.list in
-- running_config — and these rows are the menu they choose from. Writing the menu into
-- running_config would mint a configuration version every time a vendor shipped a model, and would
-- put a fact nobody authored into the operator's review diff.
--
-- Filled by collectord, which owns every outbound vendor call, and written by engined, which owns
-- every table. mgmtd only reads it: the console's model picker is a SELECT against these rows
-- rather than a list shipped inside its JavaScript, which is the thing that went stale between
-- releases and could only be corrected by a release.
--
-- Keyed on (provider, model_id) and carrying no oid. Every configuration object has one, because
-- an operator created it and may rename it; a row here is the vendor's own name for something the
-- vendor owns, so there is no identity for an oid to preserve. Re-fetching a vendor replaces its
-- rows, and a model that came back under the same name is the same row rather than a new one.
--
--   label        the vendor's display name where they give one (Anthropic display_name, Gemini
--                displayName). OpenAI gives none, so it falls back to model_id.
--   token_param  which name the output cap goes out under when pretzel-ai calls this model. NOT
--                from the vendor — none of the three report it — so collectord derives it while
--                refining the list. A column rather than a compiled-in map because a derivation
--                that guesses wrong fails the turn, and an operator must be able to correct it
--                without waiting for a release.
--   fetched_at   when the vendor last answered for this row. A vendor whose fetch fails keeps the
--                rows it had, so this is also how the console says how stale a menu is.
CREATE TABLE IF NOT EXISTS ai_provider_model (
    provider     TEXT        NOT NULL CHECK (provider IN ('openai', 'google', 'anthropic')),
    model_id     TEXT        NOT NULL,
    label        TEXT,
    token_param  TEXT,
    fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, model_id)
);

-- API collection samples: what each connector's scheduled endpoint poll returned. Pure state
-- (system-produced, never operator-declared), written only by engined from collectord's IPC — the same
-- config-vs-state split that keeps issued keys out of running_config. Raw response + call metadata
-- now; structured metric extraction is a later analytics layer that reads these rows back.
--   connector_oid/endpoint_oid : which connector schedule, and which of its endpoints, this is from
--   ok        : the poll produced a usable response (HTTP 200)
--   body      : the response, capped; oversized replies are cut and `truncated` is set
--   body_aged : the row is past the body-retention window and its payload has been released. Says
--               "there WAS a body, it is gone" — which a bare NULL cannot, since a failed poll
--               legitimately has no body at all. See CollectionService::prune.
CREATE TABLE IF NOT EXISTS api_collection (
    oid           BIGSERIAL   PRIMARY KEY,
    connector_oid TEXT        NOT NULL,
    endpoint_oid  TEXT        NOT NULL,
    collected_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    ok            BOOLEAN     NOT NULL,
    http_status   INT,
    latency_ms    INT,
    bytes         INT,
    truncated     BOOLEAN     NOT NULL DEFAULT false,
    body          TEXT,
    error         TEXT,
    body_aged     BOOLEAN     NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS api_collection_conn_time ON api_collection (connector_oid, collected_at DESC);
CREATE INDEX IF NOT EXISTS api_collection_endpoint_time ON api_collection (endpoint_oid, collected_at DESC);
-- The Insight ▸ API Collection read path and the body-retention sweep both address ONE stream
-- (connector + endpoint) newest-first; neither single-column index above serves that without a
-- filter-and-sort over the whole connector's history.
CREATE INDEX IF NOT EXISTS api_collection_stream_time
    ON api_collection (connector_oid, endpoint_oid, collected_at DESC);

-- Prisma Browser user requests, projected out of the collected list document.
--
-- Why a table rather than reading api_collection's body on demand: that body is a SAMPLE. It is
-- capped at 512 KB, its payload is released once past the body-retention window (body_aged), and it
-- holds whatever the last poll happened to return. None of that can answer "which approvals are
-- more than 24 hours old", which has to look at requests that may have left the list entirely. So
-- api_collection keeps the vendor's list response exactly as it arrived — it is the record of what
-- the endpoint said — and this holds the requests themselves, which outlive any one sample.
--
-- Keyed on the vendor's request id, so a request seen in ten consecutive polls is one row that
-- changes rather than ten rows that nearly agree.
--
-- Columns are promoted only where something queries or orders by them; everything else stays in the
-- two JSONB documents. The vendor's `type` is a free string on their side — it answered
-- "FileDownload" on 2026-10-01, a value absent from their own filter enum — so a schema that named
-- the fields it expected would have to be migrated the next time they add one.
--
--   list_json    the row exactly as the list endpoint returned it, every field of it. There was a
--                second document here — GET /user-requests/{id}, fetched once per row per poll —
--                until it was measured on 2026-10-01 against the same request in both Pending and
--                Approved states and found identical field for field, including the four that only
--                exist after an admin responds. It was buying a copy of this column at one vendor
--                call per row per cycle, so it was removed.
CREATE TABLE IF NOT EXISTS pb_user_request (
    id            TEXT        PRIMARY KEY,
    site_oid      TEXT        NOT NULL,
    connector_oid TEXT        NOT NULL,
    endpoint_oid  TEXT        NOT NULL,
    type          TEXT,
    status        TEXT,
    created_at    TIMESTAMPTZ,
    -- The admin's response instant, and the anchor every "older than 24h" decision is measured
    -- from. Absent while the request is Pending; the vendor omits the field rather than nulling it.
    response_time TIMESTAMPTZ,
    list_json     JSONB       NOT NULL,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The columns the removed single-record read filled. Dropped rather than left in place: they would
-- read as "not fetched yet" for ever, and a nullable column nothing writes is a question every
-- later reader has to answer for themselves.
ALTER TABLE pb_user_request DROP COLUMN IF EXISTS detail_json;
ALTER TABLE pb_user_request DROP COLUMN IF EXISTS detail_at;
ALTER TABLE pb_user_request DROP COLUMN IF EXISTS detail_error;

-- The console's read: one site's queue, newest first.
CREATE INDEX IF NOT EXISTS pb_user_request_site_created
    ON pb_user_request (site_oid, created_at DESC);
-- The 24-hour sweep's read: approvals old enough to withdraw. Partial, because every other status
-- is history and the sweep must never pay to skip it.
CREATE INDEX IF NOT EXISTS pb_user_request_sweep
    ON pb_user_request (response_time) WHERE status = 'Approved';

-- ── Security advisories ─────────────────────────────────────────────────────────
-- The vendor's published vulnerability feed, collected by collectord and written here.
--
-- Keyed on the vendor's advisory id, so an advisory seen in a hundred consecutive polls is one row
-- that changes rather than a hundred rows that nearly agree. That is not a space optimisation: an
-- advisory is a LIVING document. Measured against the upstream feed on 2026-11-02, 149 of 587
-- published advisories had been revised after publication — median 22 days later, with a tail out
-- past four years — as a score is re-scored, a fixed release ships, or the affected range widens.
-- A row per observation would make "has this changed since the operator read it" a question you
-- answer by diffing two samples; one row with a revision mark answers it by reading a column.
--
-- Not in api_collection, for the same reason pb_user_request is not: that table holds a SAMPLE of
-- what an endpoint said, capped and aged out. These outlive any one sample and are read by id.
--
--   severity        normalised to critical|high|medium|low|none at collection, because the console
--                   filters and sorts on it and the feed's own casing is not a contract.
--   products        promoted out of record_json into an array so the product filter is an index
--                   lookup rather than a JSON scan over every row.
--   record_json     the feed entry exactly as it arrived, every field of it. Columns are promoted
--                   only where something queries or orders by them; the vendor adds fields without
--                   notice and a schema that named them all would need migrating each time.
--   content_sha     what the revision mark is decided by. The feed's own `updated` moves for
--                   reasons that are not content (it is also the RSS sort key), so "did this
--                   change" is answered by hashing what we store, not by trusting a timestamp.
--   revised_at      when WE first saw the content differ, which is the honest basis for "revised
--                   in the last 30 days" — the vendor's timestamp says when they changed it, not
--                   when this appliance could have known.
--   notified_at     the alert mail's watermark. Null means nobody has been told about this row in
--                   its current form; a revision clears it so the next sweep picks the row up.
CREATE TABLE IF NOT EXISTS security_advisory (
    id             TEXT        PRIMARY KEY,
    title          TEXT        NOT NULL DEFAULT '',
    severity       TEXT        NOT NULL DEFAULT 'none'
        CONSTRAINT security_advisory_severity_check
        CHECK (severity IN ('critical','high','medium','low','none')),
    base_score     NUMERIC(3,1),
    threat_score   NUMERIC(3,1),
    published_at   TIMESTAMPTZ,
    source_updated TIMESTAMPTZ,
    products       TEXT[]      NOT NULL DEFAULT '{}',
    has_fix        BOOLEAN     NOT NULL DEFAULT false,
    record_json    JSONB       NOT NULL,
    content_sha    TEXT        NOT NULL DEFAULT '',
    first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    revised_at     TIMESTAMPTZ,
    notified_at    TIMESTAMPTZ,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The console's default read: newest activity first, whether that activity was publication or a
-- revision. coalesce rather than two indexes, because the list never orders by one without the
-- other as its fallback.
CREATE INDEX IF NOT EXISTS security_advisory_activity
    ON security_advisory ((coalesce(source_updated, published_at)) DESC);
CREATE INDEX IF NOT EXISTS security_advisory_severity
    ON security_advisory (severity, published_at DESC);
-- The product filter is a containment test on an array, which only a GIN index serves.
CREATE INDEX IF NOT EXISTS security_advisory_products
    ON security_advisory USING GIN (products);
-- The alert sweep's read: rows nobody has been told about. Partial, because once an advisory has
-- been notified it is history to this query and the sweep must never pay to skip it.
CREATE INDEX IF NOT EXISTS security_advisory_unnotified
    ON security_advisory (severity, revised_at) WHERE notified_at IS NULL;

-- No alias table yet, deliberately. The vendor's sitemap lists 122 retired PAN-SA ids that now
-- redirect to a CVE, and mapping them would let an operator look up a number from a 2018 runbook —
-- but the redirect target is only in a Location header, and the shared HTTP client reports a
-- status and a body, not headers. A table nothing can populate is worse than no table (see the
-- DROP COLUMN note on pb_user_request above), so this waits for the client to grow redirects.

-- One row, holding the last collection run. Single-row like startup_config: the console shows
-- "synced 2h ago", not a history of syncs, and a run table nobody paginates is a table that only
-- grows. A failed run leaves the previous advisories standing and says so here.
CREATE TABLE IF NOT EXISTS security_advisory_sync (
    oid         INT         PRIMARY KEY DEFAULT 1 CHECK (oid = 1),
    started_at  TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    status      TEXT        NOT NULL DEFAULT '',
    listed      INT         NOT NULL DEFAULT 0,
    stored      INT         NOT NULL DEFAULT 0,
    revised     INT         NOT NULL DEFAULT 0,
    error       TEXT        NOT NULL DEFAULT ''
);

-- The assistant's conversations.
--
-- They lived in the operator's browser until now (localStorage), which meant they were lost on
-- logout, invisible from a second machine, and capped by a browser quota. None of those are
-- properties anyone chose; they were what "we have not built this yet" looked like.
--
-- State, not configuration: system-produced, never operator-declared, so it lives here rather than
-- in running_config — the same split that keeps issued API keys out of the versioned document.
--
-- Owned by `local_users.oid` and NOT by the username. A name can be given up and taken by someone
-- else, and anything owned by "kim" would then belong to whoever is called kim next. The oid is
-- issued once at account creation and never updated, which is what makes it safe to own things by.
--
-- What deletes a conversation: the person deletes it, or it passes the retention window. Signing
-- out does not, and that is the whole point of it being here.
CREATE TABLE IF NOT EXISTS chat_session (
    oid        TEXT        PRIMARY KEY,   -- minted by the browser, like every other object here
    owner      TEXT        NOT NULL REFERENCES local_users(oid) ON DELETE CASCADE,
    service    TEXT        NOT NULL,      -- 'chat' | 'agent'
    title      TEXT        NOT NULL DEFAULT '',
    model      TEXT        NOT NULL DEFAULT '',
    draft      TEXT        NOT NULL DEFAULT '',  -- what is typed and not yet sent
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The rail lists a person's conversations newest-first and reads no messages to do it.
CREATE INDEX IF NOT EXISTS chat_session_owner ON chat_session (owner, updated_at DESC);

-- One row per half-turn: what was asked, and what came back.
--
-- `scan` is the AIRS verdict, whole. It is most of the reason this table exists — a blocked turn's
-- findings used to disappear with the browser that held them, which made the one turn worth going
-- back to the one that could not be.
CREATE TABLE IF NOT EXISTS chat_message (
    oid        TEXT        PRIMARY KEY,
    session    TEXT        NOT NULL REFERENCES chat_session(oid) ON DELETE CASCADE,
    seq        INTEGER     NOT NULL,
    role       TEXT        NOT NULL,      -- 'user' | 'assistant'
    content    TEXT        NOT NULL,
    model      TEXT,                      -- which model answered THIS turn
    ok         BOOLEAN,                   -- assistant rows only
    code       TEXT,                      -- BLOCKED, UNREACHABLE, …
    latency_ms INTEGER,
    scan       JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (session, seq)
);
CREATE INDEX IF NOT EXISTS chat_message_session ON chat_message (session, seq);

-- System logs: a structured, queryable copy of each daemon's spdlog file. engined tails the rotating
-- log files from a checkpoint (system_log_offset) and batch-inserts parsed rows here — the files stay
-- as local durability, this table is the index the web UI reads. All parsing, ANSI stripping and
-- multi-line folding happens once at ingest, so the frontend renders clean rows without parsing logs.
--   level : spdlog severity — 0=trace 1=debug 2=info 3=warn 4=error 5=critical
CREATE TABLE IF NOT EXISTS system_log (
    oid     BIGSERIAL   PRIMARY KEY,
    ts      TIMESTAMPTZ NOT NULL,
    daemon  TEXT        NOT NULL,
    level   SMALLINT    NOT NULL,
    loc     TEXT,
    message TEXT        NOT NULL
);
-- Reads are always "newest first, filtered": keyset-paginate on oid DESC, optionally narrowed by
-- daemon or severity. oid order matches insert (hence time) order, so it doubles as the paging cursor.
CREATE INDEX IF NOT EXISTS system_log_oid        ON system_log (oid DESC);
CREATE INDEX IF NOT EXISTS system_log_daemon_oid ON system_log (daemon, oid DESC);
CREATE INDEX IF NOT EXISTS system_log_level_oid  ON system_log (level, oid DESC);

-- Tailer checkpoint: how far into each daemon's current log file engined has already ingested.
-- inode detects rotation (spdlog renames the base file, so a new inode appears) — on mismatch the
-- offset resets to 0 instead of skipping the fresh file; a size < offset (truncation) resets too.
CREATE TABLE IF NOT EXISTS system_log_offset (
    daemon     TEXT        PRIMARY KEY,
    inode      BIGINT      NOT NULL,
    offset_b   BIGINT      NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The declaration of a seeded account, which the seeder cannot write itself.
--
-- Not a migration. seedStore() writes running_config from startup-config.json and only then seeds
-- the default admin into local_users — so at the moment the document is written there is no account
-- to declare, and a fresh appliance would come up with an admin nobody can see or edit. This runs
-- afterwards, on every preflight, and is a no-op once the domain exists.
DO $migrate$
BEGIN
    -- Which accounts exist is declared in running_config (pretzel.user.list) and local_users holds
    -- only what proves one. Seeded from the table, so the declaration names whatever the seeder
    -- created, and guarded on the domain's absence so an operator's later edits are never touched.
    --
    -- The seeded account is an admin: it is the only way in on a fresh appliance, and an appliance
    -- whose first account could not manage accounts would have no way to make a second one.
    UPDATE running_config SET config_json =
        jsonb_set(config_json, '{pretzel,user}',
                  jsonb_build_object('list', COALESCE(
                      (SELECT jsonb_agg(jsonb_build_object('oid', u.oid, 'username', u.username,
                                                           'role', 'admin')
                              ORDER BY u.username)
                         FROM local_users u), '[]'::jsonb)), true)
        WHERE NOT (config_json #> '{pretzel}' ? 'user');

    -- A declared account with no role. Roles arrived after the declaration did, and before them
    -- every account had full access — so the honest reading of an absent role is the one that takes
    -- nothing away, and an operator demotes from the console. The alternative, defaulting to the
    -- lesser role, would sign the appliance's only admin out of account management on upgrade.
    UPDATE running_config SET config_json =
        jsonb_set(config_json, '{pretzel,user,list}',
                  (SELECT COALESCE(jsonb_agg(
                              CASE WHEN u ? 'role' THEN u
                                   ELSE u || jsonb_build_object('role', 'admin') END), '[]'::jsonb)
                     FROM jsonb_array_elements(config_json #> '{pretzel,user,list}') AS u), true)
        WHERE jsonb_path_exists(config_json, '$.pretzel.user.list[*] ? (!exists(@.role))');
END $migrate$;
)SQL";

std::vector<const char*> toParamPtrs(const std::vector<std::string>& params)
{
    std::vector<const char*> ptrs;
    ptrs.reserve(params.size());
    for (const auto& p : params)
        ptrs.push_back(p.c_str());
    return ptrs;
}

}

Database& Database::instance()
{
    static Database s_instance;
    return s_instance;
}

Database::~Database()
{
    if (m_conn)
    {
        PQfinish(m_conn);
        m_conn = nullptr;
    }
}

bool Database::connect(const ConnParams& params)
{
    m_params = params;
    m_haveParams = true;

    return ensureLive();
}

bool Database::isConnected()
{
    return m_conn && PQstatus(m_conn) == CONNECTION_OK;
}

bool Database::ensureLive()
{
    if (!m_haveParams)
        return false;

    if (m_conn)
    {
        if (PQstatus(m_conn) == CONNECTION_OK)
            return true;

        PQreset(m_conn);
        if (PQstatus(m_conn) == CONNECTION_OK)
            return true;

        PQfinish(m_conn);
        m_conn = nullptr;
    }

    const char* keywords[] = {"host", "port", "dbname", "user", "password", nullptr};
    const char* values[] = {m_params.host.c_str(), m_params.port.c_str(),     m_params.name.c_str(),
                            m_params.user.c_str(), m_params.password.c_str(), nullptr};

    m_conn = PQconnectdbParams(keywords, values, 0);

    if (PQstatus(m_conn) != CONNECTION_OK)
    {
        std::cerr << "db: connection failed: " << PQerrorMessage(m_conn);
        PQfinish(m_conn);
        m_conn = nullptr;
        return false;
    }

    // libpq prints every NOTICE to stderr unless a processor is installed. ensureSchema raises
    // a crowd of "relation already exists, skipping" on every boot, which is normal and is not
    // worth a line of output; discardNotice is what silences them.
    PQsetNoticeProcessor(m_conn, discardNotice, nullptr);

    return true;
}

bool Database::ensureSchema()
{
    if (!ensureLive())
        return false;

    PGresult* res = PQexec(m_conn, kSchemaDDL);
    const bool ok = res && PQresultStatus(res) == PGRES_COMMAND_OK;
    if (!ok)
        std::cerr << "db: ensureSchema failed: " << PQerrorMessage(m_conn);
    PQclear(res);
    return ok;
}

bool Database::exec(const std::string& sql, const std::vector<std::string>& params)
{
    if (!ensureLive())
        return false;

    const auto ptrs = toParamPtrs(params);

    PGresult* res = PQexecParams(m_conn, sql.c_str(), static_cast<int>(params.size()), nullptr,
                                 ptrs.empty() ? nullptr : ptrs.data(), nullptr, nullptr, 0);

    const ExecStatusType st = res ? PQresultStatus(res) : PGRES_FATAL_ERROR;
    const bool ok = (st == PGRES_COMMAND_OK || st == PGRES_TUPLES_OK);
    if (!ok)
        std::cerr << "db: exec failed: " << PQerrorMessage(m_conn);
    PQclear(res);
    return ok;
}

std::optional<std::string> Database::queryScalar(const std::string& sql, const std::vector<std::string>& params)
{
    if (!ensureLive())
        return std::nullopt;

    const auto ptrs = toParamPtrs(params);

    PGresult* res = PQexecParams(m_conn, sql.c_str(), static_cast<int>(params.size()), nullptr,
                                 ptrs.empty() ? nullptr : ptrs.data(), nullptr, nullptr, 0);

    std::optional<std::string> out;
    if (res && PQresultStatus(res) == PGRES_TUPLES_OK && PQntuples(res) > 0 && PQnfields(res) > 0 &&
        !PQgetisnull(res, 0, 0))
    {
        out = std::string(PQgetvalue(res, 0, 0));
    }
    else if (!res || PQresultStatus(res) != PGRES_TUPLES_OK)
    {
        std::cerr << "db: queryScalar failed: " << PQerrorMessage(m_conn);
    }
    PQclear(res);
    return out;
}

std::vector<std::vector<std::string>> Database::queryRows(const std::string& sql,
                                                          const std::vector<std::string>& params)
{
    std::vector<std::vector<std::string>> rows;

    if (!ensureLive())
        return rows;

    const auto ptrs = toParamPtrs(params);

    PGresult* res = PQexecParams(m_conn, sql.c_str(), static_cast<int>(params.size()), nullptr,
                                 ptrs.empty() ? nullptr : ptrs.data(), nullptr, nullptr, 0);

    if (res && PQresultStatus(res) == PGRES_TUPLES_OK)
    {
        const int nRows = PQntuples(res);
        const int nCols = PQnfields(res);
        rows.reserve(nRows);
        for (int r = 0; r < nRows; ++r)
        {
            std::vector<std::string> row;
            row.reserve(nCols);
            for (int c = 0; c < nCols; ++c)
                row.emplace_back(PQgetisnull(res, r, c) ? "" : PQgetvalue(res, r, c));
            rows.push_back(std::move(row));
        }
    }
    else
    {
        std::cerr << "db: queryRows failed: " << PQerrorMessage(m_conn);
    }
    PQclear(res);
    return rows;
}

}
