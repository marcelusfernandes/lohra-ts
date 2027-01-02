import { MAX_PAUSE_BYTES } from "../workflow/resume-identity-json.js";

export const schemaVersion = 1;

// A chave só reduz a busca. O consumidor ainda valida todos os recibos.
export const pausedReceiptSessionSql = `CASE
  WHEN octet_length(pause_payload_json) <= ${String(MAX_PAUSE_BYTES)}
    AND json_valid(pause_payload_json)
  THEN json_extract(pause_payload_json, '$.child_receipts[0].session')
END`;

export const applicationSchema = `
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT,
    model TEXT, model_config TEXT, system_prompt TEXT,
    parent_session_id TEXT,
    started_at REAL NOT NULL, ended_at REAL, end_reason TEXT,
    message_count INTEGER DEFAULT 0, tool_call_count INTEGER DEFAULT 0,
    input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
    cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER,
    cwd TEXT, estimated_cost_usd REAL, actual_cost_usd REAL,
    title TEXT, api_call_count INTEGER DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (parent_session_id) REFERENCES sessions(id)
);
CREATE TABLE IF NOT EXISTS chat_effects (
    session_id TEXT PRIMARY KEY NOT NULL, holder TEXT, pid INTEGER,
    pending TEXT, receipt TEXT,
    CHECK ((holder IS NULL) = (pid IS NULL)),
    CHECK (holder IS NOT NULL OR pending IS NOT NULL),
    CHECK (pending IS NOT NULL OR receipt IS NULL)
);
CREATE TABLE IF NOT EXISTS chat_supervision_decisions (
    profile_id TEXT NOT NULL, session_id TEXT NOT NULL, task_id TEXT NOT NULL,
    revision TEXT NOT NULL CHECK (length(revision) = 36),
    status TEXT NOT NULL CHECK (status IN ('enabled', 'paused', 'cancelled', 'revoked')),
    evidence_id TEXT CHECK (length(evidence_id) = 64),
    deadline_ms INTEGER CHECK (deadline_ms BETWEEN 1 AND 9007199254740991),
    max_restarts INTEGER CHECK (max_restarts BETWEEN 1 AND 9007199254740991),
    max_tokens INTEGER CHECK (max_tokens BETWEEN 1 AND 9007199254740991),
    CHECK ((status = 'enabled') = (evidence_id IS NOT NULL)),
    CHECK ((status = 'enabled') = (deadline_ms IS NOT NULL)),
    CHECK ((status = 'enabled') = (max_restarts IS NOT NULL)),
    CHECK ((status = 'enabled') = (max_tokens IS NOT NULL)),
    PRIMARY KEY (profile_id, session_id, task_id)
) STRICT;
CREATE TABLE IF NOT EXISTS chat_supervision_attempts (
    profile_id TEXT NOT NULL, session_id TEXT NOT NULL, task_id TEXT NOT NULL,
    id TEXT NOT NULL CHECK (length(id) = 36),
    fence TEXT NOT NULL CHECK (length(fence) = 36),
    revision TEXT NOT NULL CHECK (length(revision) = 36),
    quoted_tokens INTEGER NOT NULL CHECK (quoted_tokens BETWEEN 1 AND 9007199254740991),
    started INTEGER NOT NULL CHECK (started IN (0, 1)),
    outcome TEXT CHECK (outcome IN ('completed', 'failed', 'cancelled')),
    accepted INTEGER CHECK (accepted IN (0, 1)),
    usage_json TEXT,
    tokens INTEGER CHECK (tokens BETWEEN 0 AND 9007199254740991),
    usage_complete INTEGER NOT NULL CHECK (usage_complete IN (0, 1)),
    cost_usd REAL,
    price_complete INTEGER NOT NULL CHECK (price_complete IN (0, 1)),
    CHECK (outcome IS NOT 'completed' OR started = 1),
    CHECK ((accepted IS NULL) = (outcome IS NULL)),
    CHECK (accepted IS NOT 1 OR (outcome = 'completed' AND usage_complete = 1)),
    CHECK ((usage_json IS NULL) = (tokens IS NULL)),
    CHECK (usage_json IS NULL OR (outcome IS NOT NULL AND started = 1)),
    CHECK (usage_complete = 0 OR (outcome IS NOT NULL AND (started = 0 OR tokens IS NOT NULL))),
    CHECK (price_complete = 0 OR (outcome IS NOT NULL AND (started = 0 OR cost_usd IS NOT NULL))),
    PRIMARY KEY (profile_id, session_id, task_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    role TEXT NOT NULL, content TEXT,
    tool_call_id TEXT, tool_calls TEXT, tool_name TEXT,
    timestamp REAL NOT NULL, token_count INTEGER, finish_reason TEXT,
    reasoning TEXT, reasoning_content TEXT, reasoning_details TEXT,
    platform_message_id TEXT, observed INTEGER DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS state_meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS capacity_profile (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    ceiling INTEGER CHECK (ceiling BETWEEN 1 AND 64),
    generation INTEGER NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND 9007199254740991),
    observed_ms INTEGER NOT NULL DEFAULT 0 CHECK (observed_ms BETWEEN 0 AND 9007199254740991),
    normal TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT '',
    streak INTEGER NOT NULL DEFAULT 0 CHECK (streak BETWEEN 0 AND 2)
) STRICT;
CREATE TABLE IF NOT EXISTS capacity_control (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    salt TEXT NOT NULL CHECK (length(salt) = 36),
    fence INTEGER NOT NULL DEFAULT 0 CHECK (fence BETWEEN 0 AND 9007199254740991),
    holder TEXT CHECK (length(holder) = 36),
    owner_pid INTEGER CHECK (owner_pid BETWEEN 1 AND 2147483647),
    CHECK ((holder IS NULL) = (owner_pid IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS capacity_producers (
    holder TEXT PRIMARY KEY CHECK (length(holder) = 36),
    owner_pid INTEGER NOT NULL CHECK (owner_pid BETWEEN 1 AND 2147483647),
    revision INTEGER NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991)
) STRICT;
CREATE TABLE IF NOT EXISTS capacity_operations (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 64),
    origin TEXT NOT NULL CHECK (length(origin) = 64),
    kind TEXT NOT NULL CHECK (kind IN ('http', 'tool')),
    holder TEXT NOT NULL, tag TEXT NOT NULL,
    generation INTEGER NOT NULL UNIQUE CHECK (generation BETWEEN 1 AND 9007199254740991),
    phase TEXT NOT NULL CHECK (phase IN ('queued', 'reserved', 'active', 'uncertain')),
    expires_ms INTEGER NOT NULL CHECK (expires_ms BETWEEN 1 AND 9007199254740991)
) STRICT;
CREATE TABLE IF NOT EXISTS activity_clock (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    generation TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0,
    dropped INTEGER NOT NULL DEFAULT 0, state_dropped INTEGER NOT NULL DEFAULT 0
) STRICT;
INSERT OR IGNORE INTO activity_clock(singleton, generation) VALUES (1, lower(hex(randomblob(16))));
CREATE TABLE IF NOT EXISTS activity_origins (
    origin TEXT PRIMARY KEY, profile TEXT NOT NULL, fence INTEGER NOT NULL,
    holder TEXT NOT NULL, seq INTEGER NOT NULL, seen_ms INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS activity_events (
    position INTEGER PRIMARY KEY, origin TEXT NOT NULL, seq INTEGER NOT NULL,
    session TEXT, expires_ms INTEGER NOT NULL, payload TEXT NOT NULL,
    bytes INTEGER GENERATED ALWAYS AS (length(CAST(payload AS BLOB)) + 128) STORED,
    UNIQUE(origin, seq)
) STRICT;
CREATE TABLE IF NOT EXISTS activity_state (
    origin TEXT NOT NULL, session TEXT NOT NULL, action TEXT NOT NULL,
    position INTEGER NOT NULL, started_ms INTEGER, ended INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL, payload TEXT NOT NULL,
    bytes INTEGER GENERATED ALWAYS AS (length(CAST(payload AS BLOB)) + 256) STORED,
    PRIMARY KEY(origin, session, action)
) STRICT;
CREATE TABLE IF NOT EXISTS compression_locks (
    session_id TEXT PRIMARY KEY, holder TEXT NOT NULL,
    acquired_at REAL NOT NULL, expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_node_cache (
    content_hash TEXT NOT NULL,
    run_id       TEXT NOT NULL,
    node_id      TEXT NOT NULL,
    output_json  TEXT,
    status       TEXT NOT NULL,
    updated_at   REAL NOT NULL,
    PRIMARY KEY (run_id, content_hash)
);
CREATE TABLE IF NOT EXISTS workflow_node_cost (
    run_id       TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    tokens_in    INTEGER NOT NULL DEFAULT 0,
    tokens_out   INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens  INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0,
    reasoning_tokens   INTEGER DEFAULT 0,
    PRIMARY KEY (run_id, content_hash)
);
CREATE TABLE IF NOT EXISTS workflow_run_spend (
    run_id       TEXT PRIMARY KEY,
    token_budget INTEGER,
    tokens_in    INTEGER NOT NULL DEFAULT 0,
    tokens_out   INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens  INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0,
    reasoning_tokens   INTEGER DEFAULT 0,
    updated_at   REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_review_accounts (
    run_id TEXT NOT NULL, task_id TEXT NOT NULL,
    deadline_ms INTEGER NOT NULL, max_calls INTEGER NOT NULL,
    max_rounds INTEGER NOT NULL, max_in_flight INTEGER NOT NULL,
    tokens_cap INTEGER, tokens_mode TEXT CHECK (tokens_mode IN ('estimated', 'required')),
    cost_cap INTEGER, cost_mode TEXT CHECK (cost_mode IN ('estimated', 'required')),
    author_calls INTEGER NOT NULL, author_rounds INTEGER NOT NULL,
    author_tokens INTEGER NOT NULL, author_cost INTEGER NOT NULL,
    author_unmeasured INTEGER NOT NULL, author_unpriced INTEGER NOT NULL,
    workflow_tokens INTEGER NOT NULL, workflow_cap INTEGER,
    workflow_opening_tokens INTEGER NOT NULL,
    PRIMARY KEY (run_id, task_id),
    CHECK ((tokens_cap IS NULL) = (tokens_mode IS NULL)),
    CHECK ((cost_cap IS NULL) = (cost_mode IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS workflow_review_reservations (
    run_id TEXT NOT NULL, task_id TEXT NOT NULL, id TEXT NOT NULL,
    fence INTEGER NOT NULL, actor TEXT NOT NULL CHECK (actor IN ('author', 'reviewer')),
    rounds INTEGER NOT NULL CHECK (rounds IN (0, 1)),
    quoted_tokens INTEGER, quoted_cost INTEGER,
    sent INTEGER NOT NULL DEFAULT 0 CHECK (sent IN (0, 1)),
    send_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (send_confirmed IN (0, 1)),
    outcome TEXT CHECK (outcome IN ('completed', 'failed', 'cancelled')),
    confirmed INTEGER CHECK (confirmed IN (0, 1)),
    measured_tokens INTEGER, measured_cost INTEGER,
    PRIMARY KEY (run_id, task_id, id),
    FOREIGN KEY (run_id, task_id) REFERENCES workflow_review_accounts(run_id, task_id),
    CHECK ((confirmed IS NULL) = (outcome IS NULL)),
    CHECK (outcome IS NULL OR sent = 1),
    CHECK (outcome IS NOT 'completed' OR confirmed = 1),
    CHECK (send_confirmed <= sent),
    CHECK (send_confirmed = 1 OR (measured_tokens IS NULL AND measured_cost IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS workflow_run_state (
    run_id       TEXT PRIMARY KEY,
    name         TEXT,
    owner        TEXT,
    status       TEXT NOT NULL,
    pause_reason TEXT,
    pause_payload_json TEXT,
    spec_json    TEXT,
    args_json    TEXT,
    token_budget INTEGER,
    tainted      INTEGER NOT NULL DEFAULT 0,
    progress_json TEXT,
    audit_segment_id TEXT,
    updated_at   REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_template_uses (
    seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL UNIQUE,
    template_ref TEXT NOT NULL, template_hash TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK(outcome IN ('validated','unverified','failed')),
    transition TEXT CHECK(transition IN ('active','demoted'))
);
CREATE INDEX IF NOT EXISTS idx_wtu_revision ON workflow_template_uses(template_ref, template_hash, seq);
CREATE INDEX IF NOT EXISTS idx_wtu_decision ON workflow_template_uses(template_ref, template_hash, seq)
    WHERE transition IS NOT NULL;
CREATE TABLE IF NOT EXISTS workflow_run_locks (
    run_id TEXT PRIMARY KEY, holder TEXT NOT NULL,
    acquired_at REAL NOT NULL, expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_run_fence (
    run_id TEXT PRIMARY KEY, fence INTEGER NOT NULL, updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, active, id);
CREATE INDEX IF NOT EXISTS idx_wnc_content ON workflow_node_cache(content_hash);
CREATE INDEX IF NOT EXISTS idx_wnc_run ON workflow_node_cache(run_id);
CREATE INDEX IF NOT EXISTS idx_wrs_updated ON workflow_run_state(updated_at);
CREATE INDEX IF NOT EXISTS idx_wrs_paused_receipt_session
  ON workflow_run_state(${pausedReceiptSessionSql}) WHERE status = 'paused';
CREATE TABLE IF NOT EXISTS workflow_audit_order (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    next_value INTEGER NOT NULL
);
INSERT OR IGNORE INTO workflow_audit_order (singleton, next_value) VALUES (1, 1);
CREATE TABLE IF NOT EXISTS workflow_audit_state (
    run_id TEXT PRIMARY KEY, next_seq INTEGER NOT NULL DEFAULT 1,
    touch_order INTEGER NOT NULL, retained_events INTEGER NOT NULL DEFAULT 0,
    retention_dropped INTEGER NOT NULL DEFAULT 0, dropped_before_seq INTEGER,
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_audit_tombstones (
    run_id TEXT PRIMARY KEY, reason TEXT NOT NULL,
    next_seq INTEGER NOT NULL, evicted_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_audit_events (
    run_id TEXT NOT NULL, seq INTEGER NOT NULL, segment_id TEXT, node_id TEXT,
    sub_id TEXT, event_type TEXT NOT NULL, provenance TEXT NOT NULL,
    payload_json TEXT NOT NULL, created_at REAL NOT NULL, attempt INTEGER,
    PRIMARY KEY (run_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_was_updated ON workflow_audit_state(updated_at);
CREATE INDEX IF NOT EXISTS idx_wae_started_child
  ON workflow_audit_events(sub_id, run_id) WHERE event_type = 'leaf.started';
CREATE INDEX IF NOT EXISTS idx_wae_started_segment
  ON workflow_audit_events(run_id, segment_id) WHERE event_type = 'leaf.started';
DROP INDEX IF EXISTS idx_wae_run_node;
DROP INDEX IF EXISTS idx_wae_run_sub;
CREATE TABLE IF NOT EXISTS operator_notices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at REAL NOT NULL,
    acked_at REAL,
    acked_by TEXT,
    fence INTEGER,
    UNIQUE (scope, seq)
);
CREATE TABLE IF NOT EXISTS operator_notices_state (
    scope TEXT PRIMARY KEY,
    next_seq INTEGER NOT NULL DEFAULT 1,
    retention_dropped INTEGER NOT NULL DEFAULT 0,
    dropped_before_seq INTEGER,
    updated_at REAL NOT NULL
);
`;

export const addedColumns = [
  // #1433. A ausência de atestado em uma base anterior concede zero desconto.
  [
    "workflow_review_accounts",
    "shared_opening_tokens",
    "INTEGER NOT NULL DEFAULT 0 CHECK (shared_opening_tokens BETWEEN 0 AND MIN(author_tokens, workflow_opening_tokens))",
  ],
  [
    "workflow_review_reservations",
    "workflow_accounted_through",
    "INTEGER CHECK (workflow_accounted_through IS NULL OR (actor = 'author' AND sent = 1 AND measured_tokens IS NOT NULL AND measured_tokens > 0 AND workflow_accounted_through >= measured_tokens))",
  ],
  // #1435. Uma tentativa anterior à migração continua sem ordem atestada.
  [
    "workflow_review_reservations",
    "start_order",
    "INTEGER CHECK (start_order IS NULL OR (sent = 1 AND start_order BETWEEN 1 AND 9007199254740991))",
  ],
  // #1394. Manter o payload v1 legível e cobrar o motivo na reserva da linha.
  ["activity_events", "gap_reason", "TEXT CHECK (gap_reason = 'capacity')"],
  // #1348. Revisão zero preserva o acordo inicial de #1327.
  [
    "capacity_profile",
    "revision",
    "INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991)",
  ],
  ["capacity_profile", "priority_origins", "TEXT NOT NULL DEFAULT ''"],
  // #1328. Ausência de PID ou escopo identifica inscrição antiga sem
  // evidência de posse recuperável. Nunca deduzir término na migração.
  ["capacity_operations", "owner_pid", "INTEGER CHECK (owner_pid BETWEEN 1 AND 2147483647)"],
  [
    "capacity_operations",
    "executor_scope",
    "TEXT CHECK (executor_scope IN ('process','external'))",
  ],
  ["capacity_operations", "receipt_hash", "TEXT CHECK (length(receipt_hash) = 64)"],
  [
    "capacity_operations",
    "uncertainty",
    "TEXT CHECK (uncertainty IN ('expired','cleanup-unconfirmed','owner-gone','renewal-failed'))",
  ],
  [
    "capacity_operations",
    "renewals",
    "INTEGER NOT NULL DEFAULT 0 CHECK (renewals BETWEEN 0 AND 120)",
  ],
  // NULL on legacy rows. Expiry can be checked without loading the request.
  ["chat_effects", "intent_json", "TEXT"],
  ["chat_effects", "intent_expires_ms", "INTEGER"],
  ["sessions", "priced_call_count", "INTEGER"],
  ["workflow_run_state", "progress_json", "TEXT"],
  ["workflow_run_state", "audit_segment_id", "TEXT"],
  ["workflow_audit_events", "attempt", "INTEGER"],
  ["workflow_node_cost", "cache_read_tokens", "INTEGER DEFAULT 0"],
  ["workflow_node_cost", "cache_write_tokens", "INTEGER DEFAULT 0"],
  ["workflow_node_cost", "reasoning_tokens", "INTEGER DEFAULT 0"],
  ["workflow_run_spend", "cache_read_tokens", "INTEGER DEFAULT 0"],
  ["workflow_run_spend", "cache_write_tokens", "INTEGER DEFAULT 0"],
  ["workflow_run_spend", "reasoning_tokens", "INTEGER DEFAULT 0"],
  // Issue #461: the cell identity version a cache write was stamped with
  // (`CELL_IDENTITY_VERSION`, cache.ts) — NULL for every row written before
  // this column existed ("unstamped"). Never part of the lookup key
  // (`content_hash`/`run_id`); marks a replay, never invalidates it.
  ["workflow_node_cache", "identity_version", "TEXT"],
  // Issue #586 (épico #575): the three prompt-caching bands
  // (stable/context/volatile) alongside the flattened `system_prompt` that
  // already existed — NULL on every row written before this column existed
  // (SessionRepository.systemPromptBands treats that as "the whole
  // `system_prompt` is `stable`", never a silent loss).
  ["sessions", "system_prompt_stable", "TEXT"],
  ["sessions", "system_prompt_context", "TEXT"],
  ["sessions", "system_prompt_volatile", "TEXT"],
  // Issue #971 (épico #969): the library template a run was started from
  // (`run_workflow {template}`) and the sha256 of that template as loaded —
  // NULL for an inline spec and for every row written before these existed.
  ["workflow_run_state", "template_ref", "TEXT"],
  ["workflow_run_state", "template_hash", "TEXT"],
  // #1366. Só um pedido efetivamente gravado pode autorizar a retomada
  // curta com contrato. Sessões legadas não atestam qual turno foi o último.
  ["sessions", "chat_request_id", "INTEGER"],
  ["sessions", "chat_request_scope", "TEXT"],
] as const;

export const ftsSchema = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    content, session_id UNINDEXED, message_id UNINDEXED
);
CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(content, session_id, message_id)
    VALUES (
        COALESCE(new.content, '') || ' ' || COALESCE(new.tool_name, '') || ' '
            || COALESCE(new.tool_calls, ''),
        new.session_id, new.id
    );
END;
`;

export const ftsBackfill = `
INSERT INTO messages_fts(content, session_id, message_id)
SELECT COALESCE(content, '') || ' ' || COALESCE(tool_name, '') || ' '
           || COALESCE(tool_calls, ''),
       session_id, id
FROM messages;
`;
