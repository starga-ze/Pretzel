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
ALTER TABLE running_config ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'active';
DO $rc_state$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'running_config_state_check') THEN
        ALTER TABLE running_config
            ADD CONSTRAINT running_config_state_check CHECK (state IN ('pending','active','superseded'));
    END IF;
END $rc_state$;

DO $rename_oid$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'startup_config' AND column_name = 'id') THEN
        ALTER TABLE startup_config RENAME COLUMN id TO oid;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'running_config' AND column_name = 'id') THEN
        ALTER TABLE running_config RENAME COLUMN id TO oid;
    END IF;
END $rename_oid$;

DO $merge_oid$
DECLARE
    tbl  TEXT;
    spec TEXT;
    path TEXT[];
BEGIN
    FOREACH tbl IN ARRAY ARRAY['running_config', 'startup_config'] LOOP
        FOREACH spec IN ARRAY ARRAY['probed.service.probe.probe_targets',
                                    'collectord.service.api.auth_profiles',
                                    'collectord.service.api.connectors',
                                    'engined.service.site.sites'] LOOP
            path := string_to_array(spec, '.');
            EXECUTE format($fmt$
                UPDATE %I SET config_json = jsonb_set(config_json, %L, (
                    SELECT COALESCE(jsonb_agg(
                        CASE WHEN elem ? 'uuid'
                             THEN (elem - 'uuid') || jsonb_build_object('oid', elem->'uuid')
                             ELSE elem END), '[]'::jsonb)
                    FROM jsonb_array_elements(config_json #> %L) AS elem))
                WHERE jsonb_typeof(config_json #> %L) = 'array'
                  AND EXISTS (SELECT 1 FROM jsonb_array_elements(config_json #> %L) AS e
                              WHERE e ? 'uuid')
            $fmt$, tbl, path, path, path, path);
        END LOOP;
    END LOOP;
END $merge_oid$;

DROP TABLE IF EXISTS admin_user;
CREATE TABLE IF NOT EXISTS local_users (
    username      TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    salt          TEXT NOT NULL,
    must_change   BOOLEAN NOT NULL DEFAULT true,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

DROP TABLE IF EXISTS probe_devices;
DROP TABLE IF EXISTS state_snapshot;
DROP TABLE IF EXISTS device_credentials;
DROP TABLE IF EXISTS api_endpoint_state;

DROP TABLE IF EXISTS inventory;
DROP TABLE IF EXISTS devices;
CREATE TABLE IF NOT EXISTS ngfw_device (
    oid         TEXT PRIMARY KEY,
    site        TEXT,
    target      TEXT,
    name        TEXT,
    description TEXT,
    fingerprint TEXT,
    status      TEXT,
    last_seen   TIMESTAMPTZ,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ngfw_device_target_uniq ON ngfw_device (target)
    WHERE target IS NOT NULL AND target <> '';
CREATE TABLE IF NOT EXISTS sase_device (
    oid           TEXT PRIMARY KEY,
    site          TEXT,
    target        TEXT,
    name          TEXT,
    description   TEXT,
    health_url    TEXT,
    health_body   TEXT,
    api_key_enc   TEXT,
    status        TEXT,
    last_seen     TIMESTAMPTZ,
    egress_result JSONB,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS sase_device_target_uniq ON sase_device (target)
    WHERE target IS NOT NULL AND target <> '';

DO $split_devices$
DECLARE tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['running_config', 'startup_config'] LOOP
        EXECUTE format($fmt$
            UPDATE %I SET config_json = jsonb_set(
                jsonb_set(
                    config_json #- '{engined,service,site,devices}',
                    '{engined,service,site,ngfw_devices}',
                    COALESCE((SELECT jsonb_agg(e - 'device_type')
                              FROM jsonb_array_elements(config_json #> '{engined,service,site,devices}') e
                              WHERE e->>'device_type' IS DISTINCT FROM 'sase'), '[]'::jsonb)),
                '{engined,service,site,sase_devices}',
                COALESCE((SELECT jsonb_agg((e - 'device_type') - 'api_key')
                          FROM jsonb_array_elements(config_json #> '{engined,service,site,devices}') e
                          WHERE e->>'device_type' = 'sase'), '[]'::jsonb))
            WHERE config_json #> '{engined,service,site}' ? 'devices'
        $fmt$, tbl);
    END LOOP;
END $split_devices$;

DO $rename_credstate$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'api_key_state')
       AND NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'api_credential_state') THEN
        ALTER TABLE api_key_state RENAME TO api_credential_state;
    END IF;
END $rename_credstate$;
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
ALTER TABLE api_credential_state ADD COLUMN IF NOT EXISTS id_enc TEXT;
ALTER TABLE api_credential_state ADD COLUMN IF NOT EXISTS pw_enc TEXT;
DO $rename_keyenc$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'api_credential_state' AND column_name = 'secret_enc')
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'api_credential_state' AND column_name = 'key_enc') THEN
        ALTER TABLE api_credential_state RENAME COLUMN secret_enc TO key_enc;
    END IF;
END $rename_keyenc$;

CREATE TABLE IF NOT EXISTS ai_provider_credential_state (
    id             TEXT PRIMARY KEY CHECK (id IN ('openai', 'google', 'anthropic')),
    key_enc        TEXT,
    last_test_at   TIMESTAMPTZ,
    last_test_ok   BOOLEAN,
    last_test_note TEXT,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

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

DO $ai_route_cred_rename$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables
                WHERE table_schema = current_schema() AND table_name = 'ai_guardrail_credential_state')
       AND NOT EXISTS (SELECT 1 FROM information_schema.tables
                        WHERE table_schema = current_schema() AND table_name = 'ai_route_credential_state')
    THEN
        ALTER TABLE ai_guardrail_credential_state RENAME TO ai_route_credential_state;
        ALTER TABLE ai_route_credential_state
            RENAME CONSTRAINT ai_guardrail_credential_state_pkey TO ai_route_credential_state_pkey;
        ALTER TABLE ai_route_credential_state
            RENAME CONSTRAINT ai_guardrail_credential_state_id_check TO ai_route_credential_state_id_check;
    END IF;
END
$ai_route_cred_rename$;

CREATE TABLE IF NOT EXISTS ai_route_credential_state (
    id             TEXT PRIMARY KEY CHECK (id IN ('airs', 'portkey')),
    key_enc        TEXT,
    last_test_at   TIMESTAMPTZ,
    last_test_ok   BOOLEAN,
    last_test_note TEXT,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ai_provider_model (
    provider     TEXT        NOT NULL CHECK (provider IN ('openai', 'google', 'anthropic')),
    model_id     TEXT        NOT NULL,
    label        TEXT,
    token_param  TEXT,
    fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, model_id)
);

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
    error         TEXT
);
CREATE INDEX IF NOT EXISTS api_collection_conn_time ON api_collection (connector_oid, collected_at DESC);
CREATE INDEX IF NOT EXISTS api_collection_endpoint_time ON api_collection (endpoint_oid, collected_at DESC);
CREATE INDEX IF NOT EXISTS api_collection_stream_time ON api_collection (connector_oid, endpoint_oid, collected_at DESC);

CREATE TABLE IF NOT EXISTS system_log (
    oid     BIGSERIAL   PRIMARY KEY,
    ts      TIMESTAMPTZ NOT NULL,
    daemon  TEXT        NOT NULL,
    level   SMALLINT    NOT NULL,
    loc     TEXT,
    message TEXT        NOT NULL
);
CREATE INDEX IF NOT EXISTS system_log_oid        ON system_log (oid DESC);
CREATE INDEX IF NOT EXISTS system_log_daemon_oid ON system_log (daemon, oid DESC);
CREATE INDEX IF NOT EXISTS system_log_level_oid  ON system_log (level, oid DESC);

CREATE TABLE IF NOT EXISTS system_log_offset (
    daemon     TEXT        PRIMARY KEY,
    inode      BIGINT      NOT NULL,
    offset_b   BIGINT      NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $migrate$
BEGIN
    UPDATE running_config SET config_json =
        (config_json - 'snmpd') || jsonb_build_object('collectord', config_json->'snmpd')
        WHERE config_json ? 'snmpd';
    UPDATE startup_config SET config_json =
        (config_json - 'snmpd') || jsonb_build_object('collectord', config_json->'snmpd')
        WHERE config_json ? 'snmpd';
    UPDATE running_config SET config_json = config_json #- '{ipcd,service,daemon_map}'
        WHERE config_json #> '{ipcd,service}' ? 'daemon_map';
    UPDATE startup_config SET config_json = config_json #- '{ipcd,service,daemon_map}'
        WHERE config_json #> '{ipcd,service}' ? 'daemon_map';
    UPDATE running_config SET config_json =
        jsonb_set(config_json, '{collectord,service,api,api_credentials}', config_json #> '{collectord,service,api,api_keys}', true)
            #- '{collectord,service,api,api_keys}'
        WHERE config_json #> '{collectord,service,api}' ? 'api_keys';
    UPDATE startup_config SET config_json =
        jsonb_set(config_json, '{collectord,service,api,api_credentials}', config_json #> '{collectord,service,api,api_keys}', true)
            #- '{collectord,service,api,api_keys}'
        WHERE config_json #> '{collectord,service,api}' ? 'api_keys';
END $migrate$;
