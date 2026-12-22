// SQLite event store + session registry.
//
// - `events` is append-only. (tenant_id, session_id, seq) is the primary key,
//   so a redelivered event is a duplicate that folds harmlessly: appendEvent
//   reports "duplicate" instead of writing a second copy.
// - `sessions` and `environments` are registry metadata only. A session's
//   *state* is never stored as a mutable row; it is derived by folding its
//   events (see foldSessionState).
// - Every table carries tenant_id (hard requirement, design doc §10 note).

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  ADMIN_AUDIT_SESSION_ID,
  isEventType,
  type EnvironmentCheckpointError,
  type EnvironmentState,
  type EnvScriptVersion,
  type IntentNote,
  type ProcessRecord,
  type SessionEvent,
  type SessionKind,
  type SessionState,
  type ToolCallRecord,
  type WakeCondition,
  type WakeRecord,
} from "./types.js";
import { effectiveActiveMs, type MeteringRecord, type UsageProviderRow, type UsageRateCardRow, type UsageSummary, type UsageWindowBasis } from "./metering.js";
import { FoldCache, applySessionEvent, materializeSession, type SessionFoldAcc } from "./fold-cache.js";
import { sanitizeStageTimings } from "./bootstrap-stages.js";
import { normalizeSessionTitle } from "./session-title.js";

export { normalizeTodo } from "./fold-cache.js";
export { normalizeSessionTitle } from "./session-title.js";

export interface McpTokenSummary {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

/** Durable GitHub OAuth signed-in state (ENC-1023); no token material. */
export interface GitHubOAuthConnectionRecord {
  installationId: string | null;
  login: string | null;
  status: "connected" | "disconnected";
  updatedAt: string;
}

/** One tenant's registered GitHub App installation (ENC-808). */
export interface GitHubInstallationRecord {
  installationId: string;
  accountLogin: string | null;
  accountId: string;
  createdAt: string;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Validated published-checkpoint quartet from an env.published payload (ENC-1080). */
interface PublishedCheckpointFields {
  ref: string | null;
  source_ref: string | null;
  sha256: string | null;
  revision: number | null;
}

function parsePublishedCheckpoint(p: Record<string, unknown>): PublishedCheckpointFields {
  return {
    ref: typeof p.checkpoint_ref === "string" && p.checkpoint_ref.length > 0 ? p.checkpoint_ref : null,
    source_ref:
      typeof p.checkpoint_source_ref === "string" && p.checkpoint_source_ref.length > 0
        ? p.checkpoint_source_ref
        : null,
    sha256:
      typeof p.checkpoint_sha256 === "string" && /^[a-f0-9]{64}$/.test(p.checkpoint_sha256)
        ? p.checkpoint_sha256
        : null,
    revision:
      typeof p.checkpoint_revision === "number" &&
      Number.isInteger(p.checkpoint_revision) &&
      p.checkpoint_revision >= 1
        ? p.checkpoint_revision
        : null,
  };
}

/** Checkpoint-capture failure carried by an env.published payload (ENC-1093). */
function parsePublishedCheckpointError(
  p: Record<string, unknown>,
  ts: string,
): EnvironmentCheckpointError | null {
  const raw = p.checkpoint_error;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  if (typeof e.message !== "string" || e.message.length === 0) return null;
  return {
    message: e.message,
    script_revision: typeof e.script_revision === "number" ? e.script_revision : null,
    script_sha256: typeof e.script_sha256 === "string" ? e.script_sha256 : null,
    at: ts,
  };
}

function applyPublishedCheckpoint(state: EnvironmentState, fields: PublishedCheckpointFields): void {
  state.published_checkpoint_ref = fields.ref;
  state.published_checkpoint_source_ref = fields.source_ref;
  state.published_checkpoint_sha256 = fields.sha256;
  state.published_checkpoint_revision = fields.revision;
  // The legacy slot always mirrors the latest publish, so a legacy or
  // checkpoint-less republish clears a stale superseded ref.
  state.checkpoint_ref = fields.ref;
}

function clearPublishedCheckpoint(state: EnvironmentState): void {
  applyPublishedCheckpoint(state, { ref: null, source_ref: null, sha256: null, revision: null });
}

/** Clear the published checkpoint only when the reaped ref is still current. */
function reapPublishedCheckpoint(state: EnvironmentState, ref: unknown): void {
  if (typeof ref !== "string" || ref.length === 0) return;
  if (state.published_checkpoint_ref !== null && ref === state.published_checkpoint_ref) {
    clearPublishedCheckpoint(state);
  } else if (state.checkpoint_ref !== null && ref === state.checkpoint_ref) {
    state.checkpoint_ref = null;
  }
}


export class EventValidationError extends Error {}

/** Thrown by appendEvent when a growth budget rejects a new event (ENC-812). */
export class EventBudgetExceededError extends Error {}

/**
 * Event-log growth budget options (ENC-812), declared once here and
 * referenced by config, the daemon, and the store. Absent means
 * unlimited; a present value must be a positive integer byte count.
 */
export interface StorageBudgetOptions {
  /** Per-tenant stored-payload byte budget; absent means unlimited. */
  tenantEventBudgetBytes?: number;
  /** Per-event payload byte cap; absent means no cap. */
  maxEventBytes?: number;
}

export type EventStoreOptions = StorageBudgetOptions;

/**
 * Normalize one budget option at the store boundary: absent maps to
 * null (unlimited), matching config where unlimited is spelled by
 * omitting the value. 0 is rejected rather than accepted as a second
 * spelling of unlimited (config's parsePositiveBytes rejects it too),
 * so a programmatic 0 cannot silently mean something different here.
 */
/**
 * The runtime "positive integer or null" rule for the per-tenant event
 * budget (ENC-1005), owned here where the field lives: the store
 * setter throws on a violation, the daemon setter validates through
 * this predicate before its audit append, and the admin route maps a
 * violation to its 400 response.
 */
export function isValidTenantEventBudgetBytes(bytes: unknown): boolean {
  return bytes === null || (typeof bytes === "number" && Number.isInteger(bytes) && bytes >= 1);
}

function normalizeBudgetOption(value: number | undefined, name: string): number | null {
  if (value === undefined) return null;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`EventStoreOptions.${name} must be a positive integer (bytes) or absent`);
  }
  return value;
}


export interface StorageStats {
  tenants: { tenantId: string; events: number; payloadBytes: number }[];
  database: { bytes: number; freelistBytes: number };
  files: { eventsDbBytes: number; eventsDbWalBytes: number } | null;
}

export class EventStore {
  private db: DatabaseSync;
  private appendListeners = new Set<(ev: SessionEvent) => void>();
  private readonly dbPath: string;
  private tenantEventBudgetBytes: number | null;
  private readonly maxEventBytes: number | null;
  private foldCache = new FoldCache();
  private usageByTenant = new Map<string, { events: number; bytes: number }>();
  private usageSeeded = false;

  /**
   * Subscribe to events at the moment they are persisted (not on duplicate
   * redelivery). This is the feed the dashboard SSE stream and the Phase 4
   * wake engine read from — both observe the persisted log only, per
   * design §7. Returns an unsubscribe function.
   */
  onAppend(fn: (ev: SessionEvent) => void): () => void {
    this.appendListeners.add(fn);
    return () => this.appendListeners.delete(fn);
  }

  /** Add a column when missing, re-reading PRAGMA table_info per column. `table` is always an internal literal. */
  private ensureColumn(table: string, name: string, ddl: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
    if (!cols.some((c) => c.name === name)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    }
  }

  constructor(path: string, opts: EventStoreOptions = {}) {
    this.dbPath = path;
    this.tenantEventBudgetBytes = normalizeBudgetOption(opts.tenantEventBudgetBytes, "tenantEventBudgetBytes");
    this.maxEventBytes = normalizeBudgetOption(opts.maxEventBytes, "maxEventBytes");
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS environments (
        tenant_id   TEXT NOT NULL,
        name        TEXT NOT NULL,
        provider    TEXT NOT NULL,
        checkpoint_ref TEXT,
        setup_script   TEXT,
        repo        TEXT,
        created_at  TEXT NOT NULL,
        PRIMARY KEY (tenant_id, name)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        tenant_id   TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        environment TEXT,
        project     TEXT,
        provider    TEXT NOT NULL,
        provider_ref TEXT,
        workdir     TEXT,
        kind        TEXT NOT NULL DEFAULT 'run',
        title       TEXT,
        diff_base   TEXT,
        head_branch TEXT,
        created_at  TEXT NOT NULL,
        PRIMARY KEY (tenant_id, session_id)
      );
      CREATE TABLE IF NOT EXISTS events (
        tenant_id   TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        seq         INTEGER NOT NULL,
        type        TEXT NOT NULL,
        ts          TEXT NOT NULL,
        payload     TEXT NOT NULL,
        PRIMARY KEY (tenant_id, session_id, seq)
      );
      CREATE TABLE IF NOT EXISTS session_vault_credentials (
        tenant_id   TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        environment TEXT,
        bootstrap_hash TEXT,
        credential_hash TEXT,
        created_at  TEXT NOT NULL,
        bootstrap_expires_at TEXT NOT NULL,
        exchanged_at TEXT,
        PRIMARY KEY (tenant_id, session_id)
      );
      CREATE TABLE IF NOT EXISTS mcp_tokens (
        tenant_id   TEXT NOT NULL,
        token_id    TEXT NOT NULL,
        digest      TEXT NOT NULL,
        label       TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at  TEXT,
        PRIMARY KEY (tenant_id, token_id)
      );
      CREATE TABLE IF NOT EXISTS github_installations (
        tenant_id   TEXT PRIMARY KEY,
        installation_id TEXT NOT NULL UNIQUE,
        account_login TEXT,
        account_id  TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS github_oauth_states (
        nonce_hash  TEXT PRIMARY KEY,
        tenant_id   TEXT NOT NULL,
        expires_at  TEXT NOT NULL,
        consumed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS github_oauth_connections (
        tenant_id   TEXT PRIMARY KEY,
        installation_id TEXT,
        login       TEXT,
        status      TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS github_installation_repositories (
        tenant_id TEXT NOT NULL,
        full_name TEXT NOT NULL,
        PRIMARY KEY (tenant_id, full_name)
      );
      CREATE TABLE IF NOT EXISTS github_webhook_deliveries (
        delivery_id TEXT PRIMARY KEY,
        received_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS metering_records (
        tenant_id   TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        kind        TEXT NOT NULL,
        environment TEXT,
        provider    TEXT NOT NULL,
        started_at  TEXT NOT NULL,
        stopped_at  TEXT NOT NULL,
        lifetime_ms INTEGER NOT NULL,
        active_ms INTEGER,
        rate_card_version TEXT NOT NULL,
        cost_micros INTEGER NOT NULL,
        currency    TEXT NOT NULL,
        source      TEXT NOT NULL,
        attribution TEXT,
        settled_at  TEXT NOT NULL,
        PRIMARY KEY (tenant_id, session_id, kind)
      );
      CREATE TABLE IF NOT EXISTS wake_records (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id   TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        condition   TEXT NOT NULL,
        event_seq   INTEGER NOT NULL,
        detail      TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        delivered   INTEGER NOT NULL DEFAULT 0,
        delivered_at TEXT,
        UNIQUE (tenant_id, session_id, event_seq)
      );
    `);
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_tokens_digest ON mcp_tokens (digest);`);
    // Migration for stores created before Phase 3: sessions gain a kind
    // column ('run' | 'setup'). Fresh databases already have it above.
    this.ensureColumn("sessions", "kind", `kind TEXT NOT NULL DEFAULT 'run'`);
    // Migration for stores created before ENC-1011: sessions gain a
    // nullable title column (the agent-supplied plain-language name).
    // Existing rows stay NULL (unnamed); there is no backfill. Fresh
    // databases already have the column above.
    this.ensureColumn("sessions", "title", `title TEXT`);
    // Migration for stores created before ENC-1013: environments gain a
    // nullable repo column (the bound GitHub slug; null = unbound and
    // behavior unchanged), and sessions gain a nullable diff_base
    // column (the baseline HEAD captured at session start for
    // settle-time diff capture). Existing rows stay NULL; fresh
    // databases already have both columns above.
    this.ensureColumn("environments", "repo", `repo TEXT`);
    this.ensureColumn("sessions", "diff_base", `diff_base TEXT`);
    // Migration for stores created before ENC-1069: sessions gain a
    // nullable head_branch column (the workspace branch last observed
    // for pull-request linkage). Existing rows stay NULL; list reads
    // refresh it from a live workspace when one is reachable.
    this.ensureColumn("sessions", "head_branch", `head_branch TEXT`);
    // Migration for stores created before ENC-1140: metering records gain
    // a nullable active_ms column (heartbeat-supported active time).
    // Rows settled before active metering stay NULL and read back as
    // wall-clock lifetime in usage aggregation.
    this.ensureColumn("metering_records", "active_ms", `active_ms INTEGER`);
    // Seed usage counters now, at construction/boot — after the DDL
    // above guarantees the events table exists, and before the daemon
    // serves requests or appends — so the one-time grouped scan never
    // blocks a request or an append (ENC-812).
    this.seedUsageCounters();
  }

  close(): void {
    this.foldCache.clear();
    this.usageByTenant.clear();
    this.usageSeeded = false;
    this.db.close();
  }

  // ---- registry ----

  /**
   * Single write path for the environments registry: the SQL write and
   * the env fold-cache invalidation run together here, so a future
   * registry write cannot forget to drop the memoized fold (ENC-812).
   */
  private writeEnvironment(tenantId: string, name: string, write: () => void): void {
    write();
    this.foldCache.invalidateEnvironment(tenantId, name);
  }

  upsertEnvironment(
    tenantId: string,
    name: string,
    provider: string,
    checkpointRef: string | null = null,
    setupScript: string | null = null,
    repo: string | null = null,
  ): void {
    // Registry-seeded fold fields (provider/checkpoint_ref/repo/created_at) can
    // move here without any event; writeEnvironment also drops the
    // memoized env fold (ENC-812). ON CONFLICT DO NOTHING keeps the
    // first row (and its repo binding) when a setup pass restarts.
    this.writeEnvironment(tenantId, name, () =>
      this.db
        .prepare(
          `INSERT INTO environments (tenant_id, name, provider, checkpoint_ref, setup_script, repo, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, name) DO NOTHING`,
        )
        .run(tenantId, name, provider, checkpointRef, setupScript, repo, new Date().toISOString()),
    );
  }

  getEnvironment(
    tenantId: string,
    name: string,
  ): { name: string; provider: string; checkpoint_ref: string | null; repo: string | null } | null {
    const row = this.db
      .prepare(`SELECT name, provider, checkpoint_ref, repo FROM environments WHERE tenant_id = ? AND name = ?`)
      .get(tenantId, name) as { name: string; provider: string; checkpoint_ref: string | null; repo: string | null } | undefined;
    return row ?? null;
  }

  listEnvironments(
    tenantId: string,
  ): { name: string; provider: string; checkpoint_ref: string | null; repo: string | null; created_at: string }[] {
    return this.db
      .prepare(`SELECT name, provider, checkpoint_ref, repo, created_at FROM environments WHERE tenant_id = ? ORDER BY created_at`)
      .all(tenantId) as unknown as { name: string; provider: string; checkpoint_ref: string | null; repo: string | null; created_at: string }[];
  }

  /** Registry metadata update on publish (the state machine itself is folded from events). */
  updateEnvironmentCheckpoint(tenantId: string, name: string, checkpointRef: string | null): void {
    this.writeEnvironment(tenantId, name, () =>
      this.db
        .prepare(`UPDATE environments SET checkpoint_ref = ? WHERE tenant_id = ? AND name = ?`)
        .run(checkpointRef, tenantId, name),
    );
  }

  /** Registry metadata mirror of the latest setup script (the record itself lives in events). */
  updateEnvironmentScript(tenantId: string, name: string, script: string): void {
    this.writeEnvironment(tenantId, name, () =>
      this.db
        .prepare(`UPDATE environments SET setup_script = ? WHERE tenant_id = ? AND name = ?`)
        .run(script, tenantId, name),
    );
  }

  registerSession(row: {
    tenant_id: string;
    session_id: string;
    environment: string | null;
    project: string | null;
    provider: string;
    provider_ref: string | null;
    workdir: string | null;
    kind?: "run" | "setup";
    /** Agent-supplied plain-language name (ENC-1011); normalized here, null when unnamed. */
    title?: string | null;
  }): string | null {
    const title = normalizeSessionTitle(row.title);
    this.db
      .prepare(
        `INSERT INTO sessions (tenant_id, session_id, environment, project, provider, provider_ref, workdir, kind, title, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.tenant_id,
        row.session_id,
        row.environment,
        row.project,
        row.provider,
        row.provider_ref,
        row.workdir,
        row.kind ?? "run",
        title,
        new Date().toISOString(),
      );
    return title;
  }

  sessionExists(tenantId: string, sessionId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS x FROM sessions WHERE tenant_id = ? AND session_id = ?`)
      .get(tenantId, sessionId) as { x: number } | undefined;
    return row !== undefined;
  }

  getSessionRecord(
    tenantId: string,
    sessionId: string,
  ): {
    session_id: string;
    environment: string | null;
    project: string | null;
    kind: SessionKind;
    provider: string;
    provider_ref: string | null;
    workdir: string | null;
    title: string | null;
    /** Baseline HEAD for settle-time diff capture (ENC-1013); null when none was captured. */
    diff_base: string | null;
    /** Workspace branch last observed for pull-request linkage (ENC-1069); null when unknown. */
    head_branch: string | null;
    created_at: string;
  } | null {
    const row = this.db
      .prepare(
        `SELECT session_id, environment, project, kind, provider, provider_ref, workdir, title, diff_base, head_branch, created_at FROM sessions WHERE tenant_id = ? AND session_id = ?`,
      )
      .get(tenantId, sessionId) as
      | {
          session_id: string;
          environment: string | null;
          project: string | null;
          kind: string;
          provider: string;
          provider_ref: string | null;
          workdir: string | null;
          title: string | null;
          diff_base: string | null;
          head_branch: string | null;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      session_id: row.session_id,
      environment: row.environment,
      project: row.project,
      kind: row.kind === "setup" ? "setup" : "run",
      provider: row.provider,
      provider_ref: row.provider_ref ?? null,
      workdir: row.workdir ?? null,
      title: row.title ?? null,
      diff_base: row.diff_base ?? null,
      head_branch: row.head_branch ?? null,
      created_at: row.created_at,
    };
  }

  /**
   * Record the settle-capture baseline HEAD for one run session
   * (ENC-1013). Registry metadata like title: written once after the
   * bootstrap clone, read directly by capture (never folded), so a
   * daemon restart between baseline and settle loses nothing.
   */
  setSessionDiffBase(tenantId: string, sessionId: string, diffBase: string): void {
    this.db
      .prepare(`UPDATE sessions SET diff_base = ? WHERE tenant_id = ? AND session_id = ?`)
      .run(diffBase, tenantId, sessionId);
  }

  /**
   * Record the workspace branch used to list pull requests for one
   * session (ENC-1069). Registry metadata like diff_base: written when
   * a live workspace reports a named branch, read on later list calls
   * after the workspace is gone.
   */
  setSessionHeadBranch(tenantId: string, sessionId: string, headBranch: string): void {
    this.db
      .prepare(`UPDATE sessions SET head_branch = ? WHERE tenant_id = ? AND session_id = ?`)
      .run(headBranch, tenantId, sessionId);
  }

  // ---- metering records (ENC-810) ----
  // One row per settled session/verify lifetime, written by the daemon at
  // teardown and never rewritten: INSERT ... ON CONFLICT DO NOTHING makes
  // settlement idempotent (stop + reconcile retries keep the first row,
  // with the cost and rate-card version cited when it settled).

  /** Insert one metering record; returns false when (tenant, session, kind) was already settled. */
  insertMeteringRecord(rec: MeteringRecord): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO metering_records
           (tenant_id, session_id, kind, environment, provider, started_at, stopped_at,
            lifetime_ms, active_ms, rate_card_version, cost_micros, currency, source, attribution, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      )
      .run(
        rec.tenantId,
        rec.sessionId,
        rec.kind,
        rec.environment,
        rec.provider,
        rec.startedAt,
        rec.stoppedAt,
        rec.lifetimeMs,
        rec.activeMs,
        rec.rateCardVersion,
        rec.costMicros,
        rec.currency,
        rec.source,
        rec.attribution ? JSON.stringify(rec.attribution) : null,
        new Date().toISOString(),
      );
    return Number(result.changes) > 0;
  }

  /**
   * Every metering record for one tenant whose window timestamp falls in
   * [fromIso, toIso). The window basis defaults to started_at (the
   * ENC-810 basis); "stopped_at" selects by settlement date instead
   * (ENC-1143 trailing-30-day basis).
   */
  listMeteringRecords(
    tenantId: string,
    fromIso?: string,
    toIso?: string,
    opts?: { windowBasis?: UsageWindowBasis },
  ): MeteringRecord[] {
    const basis = opts?.windowBasis ?? "started_at";
    const clauses = ["tenant_id = ?"];
    const params: string[] = [tenantId];
    if (fromIso !== undefined) {
      clauses.push(`${basis} >= ?`);
      params.push(fromIso);
    }
    if (toIso !== undefined) {
      clauses.push(`${basis} < ?`);
      params.push(toIso);
    }
    const rows = this.db
      .prepare(
        `SELECT tenant_id, session_id, kind, environment, provider, started_at, stopped_at,
                lifetime_ms, active_ms, rate_card_version, cost_micros, currency, source, attribution
         FROM metering_records WHERE ${clauses.join(" AND ")} ORDER BY ${basis}, session_id, kind`,
      )
      .all(...params) as unknown as {
      tenant_id: string;
      session_id: string;
      kind: string;
      environment: string | null;
      provider: string;
      started_at: string;
      stopped_at: string;
      lifetime_ms: number;
      active_ms: number | null;
      rate_card_version: string;
      cost_micros: number;
      currency: string;
      source: string;
      attribution: string | null;
    }[];
    return rows.map((r) => ({
      tenantId: r.tenant_id,
      sessionId: r.session_id,
      kind: r.kind === "setup" ? "setup" : r.kind === "verify" ? "verify" : "session",
      environment: r.environment,
      provider: r.provider,
      startedAt: r.started_at,
      stoppedAt: r.stopped_at,
      lifetimeMs: Number(r.lifetime_ms),
      activeMs: r.active_ms === null ? null : Number(r.active_ms),
      rateCardVersion: r.rate_card_version,
      costMicros: Number(r.cost_micros),
      currency: r.currency,
      source: r.source as MeteringRecord["source"],
      attribution: r.attribution ? (JSON.parse(r.attribution) as MeteringRecord["attribution"]) : null,
    }));
  }

  /**
   * Usage aggregates for one tenant and period [fromIso, toIso). The
   * window basis defaults to started_at; "stopped_at" selects by
   * settlement date. Records split disjointly (ENC-1143): metered rows
   * (activeMs present) feed totals/byProvider/byRateCard, legacy rows
   * (activeMs NULL, settled before active metering) feed legacy only.
   * No record counts in both groups, and legacy wall-clock minutes or
   * cost never enter the metered Active Minutes / Est. Cost totals.
   * Each row sums at the cost it cited when it settled: settled rows
   * are never repriced under a newer card.
   */
  queryUsage(
    tenantId: string,
    fromIso: string,
    toIso: string,
    opts?: { windowBasis?: UsageWindowBasis },
  ): UsageSummary {
    const windowBasis = opts?.windowBasis ?? "started_at";
    const records = this.listMeteringRecords(tenantId, fromIso, toIso, { windowBasis });
    const totals = { sessions: 0, setupSessions: 0, verifyRuns: 0, lifetimeMs: 0, activeMs: 0, minutes: 0, activeMinutes: 0, costMicros: 0 };
    const legacy = { sessions: 0, setupSessions: 0, verifyRuns: 0, lifetimeMs: 0, minutes: 0, costMicros: 0 };
    const byProvider = new Map<string, UsageProviderRow>();
    const byRateCard = new Map<string, UsageRateCardRow>();
    for (const rec of records) {
      if (rec.activeMs === null) {
        if (rec.kind === "session") legacy.sessions += 1;
        else if (rec.kind === "setup") legacy.setupSessions += 1;
        else legacy.verifyRuns += 1;
        legacy.lifetimeMs += rec.lifetimeMs;
        legacy.costMicros += rec.costMicros;
        continue;
      }
      if (rec.kind === "session") totals.sessions += 1;
      else if (rec.kind === "setup") totals.setupSessions += 1;
      else totals.verifyRuns += 1;
      totals.lifetimeMs += rec.lifetimeMs;
      // Metered rows bill at their stored active ms (clamped to the
      // lifetime window); the legacy lifetime fallback no longer applies
      // to any aggregate here (ENC-1143).
      const effActiveMs = effectiveActiveMs(rec);
      totals.activeMs += effActiveMs;
      totals.costMicros += rec.costMicros;
      const agg = byProvider.get(rec.provider) ?? { provider: rec.provider, sessions: 0, lifetimeMs: 0, activeMs: 0, costMicros: 0 };
      agg.sessions += 1;
      agg.lifetimeMs += rec.lifetimeMs;
      agg.activeMs += effActiveMs;
      agg.costMicros += rec.costMicros;
      byProvider.set(rec.provider, agg);
      const card = byRateCard.get(rec.rateCardVersion) ?? {
        rateCardVersion: rec.rateCardVersion,
        currency: rec.currency,
        sessions: 0,
        setupSessions: 0,
        verifyRuns: 0,
        activeMs: 0,
        activeMinutes: 0,
        costMicros: 0,
      };
      if (rec.kind === "session") card.sessions += 1;
      else if (rec.kind === "setup") card.setupSessions += 1;
      else card.verifyRuns += 1;
      card.activeMs += effActiveMs;
      card.costMicros += rec.costMicros;
      byRateCard.set(rec.rateCardVersion, card);
    }
    totals.minutes = totals.lifetimeMs / 60_000;
    totals.activeMinutes = totals.activeMs / 60_000;
    legacy.minutes = legacy.lifetimeMs / 60_000;
    const rateCardRows = [...byRateCard.values()].sort((a, b) => a.rateCardVersion.localeCompare(b.rateCardVersion));
    for (const row of rateCardRows) row.activeMinutes = row.activeMs / 60_000;
    return {
      totals,
      legacy,
      byProvider: [...byProvider.values()].sort((a, b) => a.provider.localeCompare(b.provider)),
      byRateCard: rateCardRows,
      windowBasis,
    };
  }

  // ---- vault session credentials (GitHub App auth plan, 2026-12-06) ----
  // Digests only: bootstrap tokens and session credentials are 256-bit
  // random values, stored as SHA-256 hashes. The vault secret VALUES are
  // never stored here (or anywhere in this database); they live in the
  // daemon's environment and are read at pull time.

  /** Record a freshly issued bootstrap token digest for a session (replaces any prior row). */
  putVaultBootstrap(row: {
    tenant_id: string;
    session_id: string;
    environment: string | null;
    bootstrap_hash: string;
    expires_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO session_vault_credentials
           (tenant_id, session_id, environment, bootstrap_hash, credential_hash, created_at, bootstrap_expires_at, exchanged_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)
         ON CONFLICT (tenant_id, session_id) DO UPDATE SET
           environment = excluded.environment,
           bootstrap_hash = excluded.bootstrap_hash,
           credential_hash = NULL,
           created_at = excluded.created_at,
           bootstrap_expires_at = excluded.bootstrap_expires_at,
           exchanged_at = NULL`,
      )
      .run(row.tenant_id, row.session_id, row.environment, row.bootstrap_hash, new Date().toISOString(), row.expires_at);
  }

  /**
   * One-time exchange: verify the bootstrap digest (unexchanged, unexpired)
   * and swap it for the session credential digest. Returns the session's
   * environment on success, null on any mismatch. Synchronous select +
   * update: the store is single-process, so the check and the swap are
   * atomic in practice, and the bootstrap digest is cleared either way it
   * is consumed.
   */
  exchangeVaultBootstrap(
    tenantId: string,
    sessionId: string,
    bootstrapHash: string,
    credentialHash: string,
  ): { environment: string | null } | null {
    const row = this.db
      .prepare(
        `SELECT environment, bootstrap_hash, bootstrap_expires_at, exchanged_at
         FROM session_vault_credentials WHERE tenant_id = ? AND session_id = ?`,
      )
      .get(tenantId, sessionId) as
      | { environment: string | null; bootstrap_hash: string | null; bootstrap_expires_at: string; exchanged_at: string | null }
      | undefined;
    if (!row) return null;
    const now = new Date().toISOString();
    if (
      row.bootstrap_hash === null ||
      row.bootstrap_hash !== bootstrapHash ||
      row.exchanged_at !== null ||
      row.bootstrap_expires_at <= now
    ) {
      return null;
    }
    const res = this.db
      .prepare(
        `UPDATE session_vault_credentials
         SET bootstrap_hash = NULL, credential_hash = ?, exchanged_at = ?
         WHERE tenant_id = ? AND session_id = ? AND bootstrap_hash = ? AND exchanged_at IS NULL`,
      )
      .run(credentialHash, now, tenantId, sessionId, bootstrapHash);
    if (Number(res.changes) !== 1) return null;
    return { environment: row.environment };
  }

  /** Resolve a presented session credential digest to its session. */
  getVaultCredential(
    tenantId: string,
    credentialHash: string,
  ): { session_id: string; environment: string | null } | null {
    const row = this.db
      .prepare(
        `SELECT session_id, environment FROM session_vault_credentials
         WHERE tenant_id = ? AND credential_hash = ?`,
      )
      .get(tenantId, credentialHash) as { session_id: string; environment: string | null } | undefined;
    return row ?? null;
  }

  /** Drop a session's vault credentials (delivery failure, session stop). */
  revokeVaultCredentials(tenantId: string, sessionId: string): void {
    this.db
      .prepare(`DELETE FROM session_vault_credentials WHERE tenant_id = ? AND session_id = ?`)
      .run(tenantId, sessionId);
  }

  /**
   * Distinct tenant ids present in the store (sessions + environments),
   * sorted by tenant_id. Used at boot to discover every tenant with rows so
   * per-tenant housekeeping (the publish sweep) covers them all. Tenant ids
   * only; no row data.
   */
  /** Current per-tenant event budget in bytes, or null when unlimited. */
  getTenantEventBudgetBytes(): number | null {
    return this.tenantEventBudgetBytes;
  }

  /**
   * Set the per-tenant event budget at runtime: applies immediately to
   * new appends and stays in memory only, so a restart falls back to
   * the boot source (cac.json / env). Null clears the cap. Anything
   * else must be a positive integer byte count.
   */
  setTenantEventBudgetBytes(bytes: number | null): number | null {
    if (bytes === null) {
      this.tenantEventBudgetBytes = null;
      return null;
    }
    if (!isValidTenantEventBudgetBytes(bytes)) {
      throw new Error("tenant event budget bytes must be a positive integer or null");
    }
    this.tenantEventBudgetBytes = bytes;
    return bytes;
  }

  listTenants(): string[] {
    const rows = this.db
      .prepare(
        `SELECT tenant_id FROM sessions UNION SELECT tenant_id FROM environments ORDER BY tenant_id`,
      )
      .all() as unknown as { tenant_id: string }[];
    return rows.map((r) => r.tenant_id);
  }

  /**
   * Registered session rows carrying a provider ref for one provider
   * (ENC-809 orphan reconciler attribution; additive read, no schema
   * change). Registry rows only: whether a session is live is decided by
   * the daemon's in-memory live map, never by this read.
   */
  listSessionProviderRefs(
    provider: string,
  ): { tenant_id: string; session_id: string; provider_ref: string }[] {
    return this.db
      .prepare(
        `SELECT tenant_id, session_id, provider_ref FROM sessions
         WHERE provider = ? AND provider_ref IS NOT NULL ORDER BY tenant_id, session_id`,
      )
      .all(provider) as unknown as { tenant_id: string; session_id: string; provider_ref: string }[];
  }

  /**
   * Tenant owning an unexchanged, unexpired bootstrap digest for a session.
   * The vault HTTP exchange presents no other principal: the session's own
   * bootstrap token is the credential, and its row carries the tenant. The
   * exchange itself still runs tenant-scoped once the tenant is resolved.
   */
  findVaultBootstrapTenant(sessionId: string, bootstrapHash: string): string | null {
    const row = this.db
      .prepare(
        `SELECT tenant_id FROM session_vault_credentials
         WHERE session_id = ? AND bootstrap_hash = ? AND exchanged_at IS NULL AND bootstrap_expires_at > ?`,
      )
      .get(sessionId, bootstrapHash, new Date().toISOString()) as { tenant_id: string } | undefined;
    return row?.tenant_id ?? null;
  }

  /** Tenant owning a session credential digest, or null when no row matches. */
  getVaultCredentialTenant(credentialHash: string): string | null {
    const row = this.db
      .prepare(`SELECT tenant_id FROM session_vault_credentials WHERE credential_hash = ?`)
      .get(credentialHash) as { tenant_id: string } | undefined;
    return row?.tenant_id ?? null;
  }

  // ---- per-user MCP tokens (ENC-803) ----
  // Digests only at rest: the plaintext token never reaches this store.

  createMcpToken(tenantId: string, tokenId: string, digest: string, label: string): string {
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO mcp_tokens (tenant_id, token_id, digest, label, created_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(tenantId, tokenId, digest, label, createdAt);
    return createdAt;
  }

  listMcpTokens(tenantId: string): McpTokenSummary[] {
    const rows = this.db
      .prepare(
        `SELECT token_id, label, created_at, last_used_at, revoked_at FROM mcp_tokens
         WHERE tenant_id = ? ORDER BY created_at ASC, token_id ASC`,
      )
      .all(tenantId) as unknown as {
      token_id: string;
      label: string;
      created_at: string;
      last_used_at: string | null;
      revoked_at: string | null;
    }[];
    return rows.map((r) => ({
      id: r.token_id,
      label: r.label,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      revokedAt: r.revoked_at,
    }));
  }

  /** True only when this call revoked the token (absent or already revoked yields false). */
  revokeMcpToken(tenantId: string, tokenId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE mcp_tokens SET revoked_at = ? WHERE tenant_id = ? AND token_id = ? AND revoked_at IS NULL`,
      )
      .run(new Date().toISOString(), tenantId, tokenId);
    return Number(res.changes) === 1;
  }

  /**
   * Resolve a token digest to its owner and stamp last_used_at in one
   * method. Revoked rows never resolve and never stamp. Returns null on
   * a miss.
   */
  resolveAndTouchMcpToken(digest: string, atIso: string): { tenantId: string; tokenId: string } | null {
    const row = this.db
      .prepare(
        `SELECT tenant_id, token_id FROM mcp_tokens WHERE digest = ? AND revoked_at IS NULL`,
      )
      .get(digest) as { tenant_id: string; token_id: string } | undefined;
    if (!row) return null;
    this.db
      .prepare(
        `UPDATE mcp_tokens SET last_used_at = ? WHERE tenant_id = ? AND token_id = ? AND revoked_at IS NULL`,
      )
      .run(atIso, row.tenant_id, row.token_id);
    return { tenantId: row.tenant_id, tokenId: row.token_id };
  }

  // ---- per-tenant GitHub App installations (ENC-808) ----
  // One installation per tenant; an installation id belongs to exactly
  // one tenant. Identifiers and the verified account shape only: no
  // key material ever reaches this table (the app key stays in the
  // daemon's vault env).

  getGitHubInstallation(tenantId: string): GitHubInstallationRecord | null {
    const row = this.db
      .prepare(
        `SELECT installation_id, account_login, account_id, created_at FROM github_installations
         WHERE tenant_id = ?`,
      )
      .get(tenantId) as
      | { installation_id: string; account_login: string | null; account_id: string; created_at: string }
      | undefined;
    if (!row) return null;
    return {
      installationId: row.installation_id,
      accountLogin: row.account_login,
      accountId: row.account_id,
      createdAt: row.created_at,
    };
  }

  /**
   * Store one tenant's verified installation. Returns false on a
   * UNIQUE conflict (tenant already registered, or the installation
   * id already taken by another tenant); other failures propagate.
   */
  registerGitHubInstallation(
    tenantId: string,
    record: { installationId: string; accountLogin: string | null; accountId: string; createdAt: string },
  ): boolean {
    try {
      const res = this.db
        .prepare(
          `INSERT INTO github_installations (tenant_id, installation_id, account_login, account_id, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(tenantId, record.installationId, record.accountLogin, record.accountId, record.createdAt);
      return Number(res.changes) === 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/unique constraint|constraint failed/i.test(message)) return false;
      throw err;
    }
  }

  /** Remove one tenant's registration. True only when a row was removed. */
  unregisterGitHubInstallation(tenantId: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM github_installations WHERE tenant_id = ?`)
      .run(tenantId);
    // The tracked repo set belongs to the registration: drop it with the
    // row so a later re-registration cannot resurrect the old set.
    this.db.prepare(`DELETE FROM github_installation_repositories WHERE tenant_id = ?`).run(tenantId);
    return Number(res.changes) === 1;
  }

  // ---- GitHub OAuth connect state (ENC-1023): single-use nonces are
  // stored hashed; consumption is durable so a replay after restart
  // still fails. Connections carry identifiers/status only.

  putGitHubOAuthState(nonce: string, tenantId: string, expiresAt: string, nowIso: string): void {
    this.db.prepare(`DELETE FROM github_oauth_states WHERE expires_at <= ?`).run(nowIso);
    this.db.prepare(`INSERT INTO github_oauth_states (nonce_hash, tenant_id, expires_at) VALUES (?, ?, ?)`).run(sha256Hex(nonce), tenantId, expiresAt);
  }

  /** Consume a nonce once; returns its tenant only when fresh and unconsumed. */
  consumeGitHubOAuthState(nonce: string, nowIso: string): string | null {
    const hash = sha256Hex(nonce);
    const row = this.db.prepare(`SELECT tenant_id, expires_at, consumed_at FROM github_oauth_states WHERE nonce_hash = ?`).get(hash) as { tenant_id: string; expires_at: string; consumed_at: string | null } | undefined;
    if (!row || row.consumed_at !== null || row.expires_at <= nowIso) return null;
    const res = this.db.prepare(`UPDATE github_oauth_states SET consumed_at = ? WHERE nonce_hash = ? AND consumed_at IS NULL`).run(nowIso, hash);
    return Number(res.changes) === 1 ? row.tenant_id : null;
  }

  putGitHubOAuthConnection(tenantId: string, installationId: string | null, login: string | null, status: "connected" | "disconnected", updatedAt: string): void {
    this.db.prepare(`INSERT INTO github_oauth_connections (tenant_id, installation_id, login, status, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (tenant_id) DO UPDATE SET installation_id = excluded.installation_id, login = excluded.login, status = excluded.status, updated_at = excluded.updated_at`).run(tenantId, installationId, login, status, updatedAt);
  }

  getGitHubOAuthConnection(tenantId: string): GitHubOAuthConnectionRecord | null {
    const row = this.db.prepare(`SELECT installation_id, login, status, updated_at FROM github_oauth_connections WHERE tenant_id = ?`).get(tenantId) as { installation_id: string | null; login: string | null; status: "connected" | "disconnected"; updated_at: string } | undefined;
    return row ? { installationId: row.installation_id, login: row.login, status: row.status, updatedAt: row.updated_at } : null;
  }

  setGitHubOAuthConnectionStatus(tenantId: string, status: "connected" | "disconnected", updatedAt: string): void {
    this.db.prepare(`UPDATE github_oauth_connections SET status = ?, updated_at = ? WHERE tenant_id = ?`).run(status, updatedAt, tenantId);
  }

  // ---- GitHub installation webhook state (ENC-1023 P2-B): the tenant
  // bound to an installation id, account refresh on re-create, and the
  // per-installation repository set the webhook keeps current. All
  // writes are set-based so GitHub redelivery is idempotent.

  /** The tenant bound to this installation id (github_installations is UNIQUE), or null. */
  getTenantIdByGitHubInstallationId(installationId: string): string | null {
    const row = this.db.prepare(`SELECT tenant_id FROM github_installations WHERE installation_id = ?`).get(installationId) as { tenant_id: string } | undefined;
    return row?.tenant_id ?? null;
  }

  /** Refresh the verified account shape a bound installation row carries. */
  updateGitHubInstallationAccount(tenantId: string, accountLogin: string | null, accountId: string): void {
    this.db.prepare(`UPDATE github_installations SET account_login = ?, account_id = ? WHERE tenant_id = ?`).run(accountLogin, accountId, tenantId);
  }

  addGitHubInstallationRepositories(tenantId: string, fullNames: string[]): void {
    const stmt = this.db.prepare(`INSERT OR IGNORE INTO github_installation_repositories (tenant_id, full_name) VALUES (?, ?)`);
    for (const fullName of fullNames) stmt.run(tenantId, fullName);
  }

  /** True when this webhook delivery id was already processed (any tenant). */
  hasGitHubWebhookDelivery(deliveryId: string): boolean {
    return this.db.prepare(`SELECT 1 AS x FROM github_webhook_deliveries WHERE delivery_id = ?`).get(deliveryId) !== undefined;
  }

  /** Record a processed delivery id, pruning ids older than the cutoff. */
  recordGitHubWebhookDelivery(deliveryId: string, nowIso: string, pruneBeforeIso: string): void {
    this.db.prepare(`DELETE FROM github_webhook_deliveries WHERE received_at < ?`).run(pruneBeforeIso);
    this.db.prepare(`INSERT OR IGNORE INTO github_webhook_deliveries (delivery_id, received_at) VALUES (?, ?)`).run(deliveryId, nowIso);
  }

  removeGitHubInstallationRepositories(tenantId: string, fullNames: string[]): void {
    const stmt = this.db.prepare(`DELETE FROM github_installation_repositories WHERE tenant_id = ? AND full_name = ?`);
    for (const fullName of fullNames) stmt.run(tenantId, fullName);
  }

  clearGitHubInstallationRepositories(tenantId: string): void {
    this.db.prepare(`DELETE FROM github_installation_repositories WHERE tenant_id = ?`).run(tenantId);
  }

  /** The tenant's webhook-tracked repository full names, sorted. */
  listGitHubInstallationRepositories(tenantId: string): string[] {
    const rows = this.db.prepare(`SELECT full_name FROM github_installation_repositories WHERE tenant_id = ? ORDER BY full_name`).all(tenantId) as { full_name: string }[];
    return rows.map((r) => r.full_name);
  }

  /** True when any tenant already owns this installation id. */
  isGitHubInstallationTaken(installationId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS x FROM github_installations WHERE installation_id = ?`)
      .get(installationId) as { x: number } | undefined;
    return row !== undefined;
  }

  listSessions(tenantId: string): string[] {
    const rows = this.db
      // created_at is millisecond ISO; rowid keeps insertion order when
      // two sessions share a timestamp, which the unpaged list promises.
      .prepare(`SELECT session_id FROM sessions WHERE tenant_id = ? ORDER BY created_at, rowid`)
      .all(tenantId) as unknown as { session_id: string }[];
    return rows.map((r) => r.session_id);
  }

  // ---- events ----

  /**
   * Validate and persist one event.
   * Returns "appended" or "duplicate" (same tenant/session/seq already stored).
   * Throws EventValidationError for anything malformed — the broker consumer
   * treats that as a processing failure, which is what eventually routes a
   * poison event to the DLQ.
   */
  appendEvent(ev: SessionEvent): "appended" | "duplicate" {
    if (!ev || typeof ev !== "object") throw new EventValidationError("event is not an object");
    if (typeof ev.tenant_id !== "string" || ev.tenant_id.length === 0)
      throw new EventValidationError("event.tenant_id missing");
    if (typeof ev.session_id !== "string" || ev.session_id.length === 0)
      throw new EventValidationError("event.session_id missing");
    if (!Number.isInteger(ev.seq) || ev.seq < 1) throw new EventValidationError("event.seq must be a positive integer");
    if (!isEventType(ev.type)) throw new EventValidationError(`unknown event type: ${String(ev.type)}`);
    if (typeof ev.ts !== "string" || Number.isNaN(Date.parse(ev.ts)))
      throw new EventValidationError("event.ts must be an ISO timestamp");
    if (ev.payload === null || typeof ev.payload !== "object" || Array.isArray(ev.payload))
      throw new EventValidationError("event.payload must be an object");
    if (!this.sessionExists(ev.tenant_id, ev.session_id))
      throw new EventValidationError(`unknown session ${ev.session_id} for tenant ${ev.tenant_id}`);

    const checked = this.checkGrowthBudget(ev);
    if (checked === "duplicate") return "duplicate";
    const { payloadJson, payloadBytes } = checked;

    const inserted = this.insertEventRow({
      tenantId: ev.tenant_id,
      sessionId: ev.session_id,
      seq: ev.seq,
      type: ev.type,
      ts: ev.ts,
      payloadJson,
      payloadBytes,
    });
    if (!inserted) return "duplicate";
    // Fold caches move before listeners fire, so a fold-on-append reader
    // (the wake engine) already sees this event's state (ENC-812).
    this.foldCache.noteAppendedEvent(ev);
    for (const fn of this.appendListeners) {
      try {
        fn(ev);
      } catch {
        // A listener (dashboard SSE client bookkeeping) must never break persistence.
      }
    }
    return "appended";
  }

  /**
   * Durably append one operator audit event (ENC-1005) to the audit
   * stream and return the persisted event. No schema change and no
   * sessions-table row: the well-known ADMIN_AUDIT_SESSION_ID is used
   * only as the events.session_id stream key under the operator
   * tenant, so the stream is excluded from session listings BY
   * CONSTRUCTION (listSessions/listSessionStates enumerate the
   * sessions table, and foldSessionState returns null without a row).
   * Seq is lastSeq(audit key) + 1, assigned synchronously (the store
   * is single-process), matching appendEvent's per-stream sequencing.
   *
   * Deliberate divergences from appendEvent: the sessionExists check
   * is skipped (there is no row by design; a real registered session
   * under the reserved id is refused instead of co-mingled), the
   * tenant budget does not reject the append (auditing a budget clear
   * must succeed while over budget; the per-event cap still applies)
   * but payload bytes/events still count in the tenant usage counter,
   * and neither fold caches nor append listeners are notified (the
   * audit stream has no fold and is not a session stream for SSE or
   * wake consumers; applySessionEvent would ignore the type anyway).
   */
  appendAuditEvent(tenantId: string, payload: Record<string, unknown>): SessionEvent {
    if (typeof tenantId !== "string" || tenantId.length === 0)
      throw new EventValidationError("audit tenant_id missing");
    if (payload === null || typeof payload !== "object" || Array.isArray(payload))
      throw new EventValidationError("audit payload must be an object");
    if (this.sessionExists(tenantId, ADMIN_AUDIT_SESSION_ID))
      throw new EventValidationError(
        `session id ${ADMIN_AUDIT_SESSION_ID} is registered as a real session for tenant ${tenantId}; refusing to co-mingle the admin audit stream`,
      );
    const payloadJson = JSON.stringify(payload);
    const payloadBytes = Buffer.byteLength(payloadJson, "utf8");
    if (this.maxEventBytes !== null && payloadBytes > this.maxEventBytes) {
      throw new EventBudgetExceededError(
        `audit payload exceeds maxEventBytes for tenant ${tenantId}: ${payloadBytes} > ${this.maxEventBytes} bytes`,
      );
    }
    const seq = this.lastSeq(tenantId, ADMIN_AUDIT_SESSION_ID) + 1;
    const ts = new Date().toISOString();
    const inserted = this.insertEventRow({
      tenantId,
      sessionId: ADMIN_AUDIT_SESSION_ID,
      seq,
      type: "admin.audit",
      ts,
      payloadJson,
      payloadBytes,
    });
    if (!inserted) {
      // Unreachable with synchronous seq assignment on a single-process
      // store; surfaced loudly rather than silently dropping the audit.
      throw new Error(`admin audit append conflict for tenant ${tenantId} at seq ${seq}`);
    }
    return {
      tenant_id: tenantId,
      session_id: ADMIN_AUDIT_SESSION_ID,
      seq,
      type: "admin.audit",
      ts,
      payload,
    };
  }

  /**
   * Insert one event row and count it in the tenant usage counter.
   * Shared insert mechanics for appendEvent and appendAuditEvent: the
   * ON CONFLICT DO NOTHING statement, the changes check, and the
   * usage increment. Returns false when the row already existed (a
   * redelivery); callers keep their own validation, budget, and
   * notification behavior around it.
   */
  private insertEventRow(args: {
    tenantId: string;
    sessionId: string;
    seq: number;
    type: string;
    ts: string;
    payloadJson: string;
    payloadBytes: number;
  }): boolean {
    const res = this.db
      .prepare(
        `INSERT INTO events (tenant_id, session_id, seq, type, ts, payload) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, session_id, seq) DO NOTHING`,
      )
      .run(args.tenantId, args.sessionId, args.seq, args.type, args.ts, args.payloadJson);
    if (Number(res.changes) !== 1) return false;
    const usage = this.tenantUsage(args.tenantId);
    usage.bytes += args.payloadBytes;
    usage.events += 1;
    return true;
  }

  /**
   * Growth budgets (ENC-812), checked after validation and before the
   * INSERT. Payload bytes are computed once and reused for the row and
   * the usage counter. Ordering is load-bearing: an over-budget event
   * is probed for an existing (tenant, session, seq) row FIRST, so a
   * redelivery of an already-stored event still reports "duplicate"
   * (pump success) instead of throwing on every retry. Only
   * non-duplicates throw. session.archived / session.unarchived are
   * exempt from tenant-budget rejection (still counted) so an
   * over-budget tenant can always archive from the dashboard; the
   * per-event cap applies to all types.
   *
   * Returns the payload JSON/bytes plus the tenant's live usage
   * counter (incremented by the caller only after a successful
   * INSERT), or "duplicate" for an over-budget redelivery.
   */
  private checkGrowthBudget(ev: SessionEvent):
    | { payloadJson: string; payloadBytes: number; usage: { events: number; bytes: number } }
    | "duplicate" {
    const payloadJson = JSON.stringify(ev.payload);
    const payloadBytes = Buffer.byteLength(payloadJson, "utf8");
    const budget = this.tenantEventBudgetBytes;
    // admin.audit is exempt from tenant-budget rejection for the same
    // reason as archive/unarchive: the audit record of clearing an
    // over-budget tenant's budget must itself be writable. (The
    // dedicated audit append below bypasses this check entirely and
    // only honors the per-event cap; bytes are still counted.)
    const exempt = ev.type === "session.archived" || ev.type === "session.unarchived" || ev.type === "admin.audit";
    const usage = this.tenantUsage(ev.tenant_id);
    const overBudget = budget !== null && !exempt && usage.bytes + payloadBytes > budget;
    const overPerEvent = this.maxEventBytes !== null && payloadBytes > this.maxEventBytes;
    if (overBudget || overPerEvent) {
      if (this.eventExists(ev.tenant_id, ev.session_id, ev.seq)) return "duplicate";
      if (overBudget) {
        throw new EventBudgetExceededError(
          `tenant event budget exceeded for tenant ${ev.tenant_id}: ${usage.bytes + payloadBytes} > ${budget} payload bytes`,
        );
      }
      throw new EventBudgetExceededError(
        `event payload exceeds maxEventBytes for tenant ${ev.tenant_id}: ${payloadBytes} > ${this.maxEventBytes} bytes`,
      );
    }
    return { payloadJson, payloadBytes, usage };
  }

  /** True when a row already exists for (tenant, session, seq). */
  private eventExists(tenantId: string, sessionId: string, seq: number): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS x FROM events WHERE tenant_id = ? AND session_id = ? AND seq = ?`)
      .get(tenantId, sessionId, seq) as { x: number } | undefined;
    return row !== undefined;
  }

  /**
   * Seed every tenant's in-memory payload counter from the stored log
   * with ONE grouped scan (COUNT + byte-length sum per tenant; CAST to
   * BLOB so LENGTH counts bytes, matching Buffer.byteLength on the
   * append path). This is the only place the per-tenant payload
   * aggregate is computed from SQL.
   *
   * The scan runs once per process, at EventStore construction —
   * after the DDL has run and before the daemon serves any request
   * or append, so no request or append ever blocks on it. It remains
   * unavoidable without a schema change (persisted counters), since
   * pre-existing rows carry no stored byte counts, and its cost is
   * paid once at startup. After seeding, counters are maintained
   * incrementally on every appended event, so budget checks and
   * storage stats are
   * O(tenants) reads instead of a synchronous full-table payload scan
   * per call (ENC-812). Process-local by design: the store already
   * assumes a single process, and a restart re-seeds from SQL.
   */
  private seedUsageCounters(): void {
    if (this.usageSeeded) return;
    const rows = this.db
      .prepare(
        `SELECT tenant_id, COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) AS b
         FROM events GROUP BY tenant_id ORDER BY tenant_id`,
      )
      .all() as unknown as { tenant_id: string; n: number; b: number }[];
    this.usageByTenant.clear();
    for (const r of rows) {
      this.usageByTenant.set(r.tenant_id, { events: Number(r.n), bytes: Number(r.b) });
    }
    this.usageSeeded = true;
  }

  /** Live counter for one tenant (counters seeded at construction). */
  private tenantUsage(tenantId: string): { events: number; bytes: number } {
    let usage = this.usageByTenant.get(tenantId);
    if (!usage) {
      usage = { events: 0, bytes: 0 };
      this.usageByTenant.set(tenantId, usage);
    }
    return usage;
  }

  /**
   * Stored-size snapshot for the operator system surface (ENC-812):
   * per-tenant event counts and payload bytes from the incrementally
   * maintained counters (seeded once from SQL at construction — see
   * seedUsageCounters), database size from page_count × page_size, and
   * events.db / -wal file sizes when the store is file-backed.
   */
  getStorageStats(): StorageStats {
    const tenants = [...this.usageByTenant.entries()]
      .filter(([, u]) => u.events > 0)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([tenantId, u]) => ({ tenantId, events: u.events, payloadBytes: u.bytes }));
    const pragma = (name: string): number => {
      const row = this.db.prepare(`PRAGMA ${name}`).get() as Record<string, number> | undefined;
      return row ? Number(Object.values(row)[0]) : 0;
    };
    const pageCount = pragma("page_count");
    const pageSize = pragma("page_size");
    const freelistCount = pragma("freelist_count");
    let files: StorageStats["files"] = null;
    if (this.dbPath !== ":memory:") {
      const sizeOf = (p: string): number => {
        try {
          return statSync(p).size;
        } catch {
          return 0;
        }
      };
      files = {
        eventsDbBytes: sizeOf(this.dbPath),
        eventsDbWalBytes: sizeOf(`${this.dbPath}-wal`),
      };
    }
    return {
      tenants,
      database: { bytes: pageCount * pageSize, freelistBytes: freelistCount * pageSize },
      files,
    };
  }

  /** Highest persisted seq for a session (0 when the log is empty). */
  lastSeq(tenantId: string, sessionId: string): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE tenant_id = ? AND session_id = ?`)
      .get(tenantId, sessionId) as { n: number };
    return Number(row.n);
  }

  getEvents(tenantId: string, sessionId: string): SessionEvent[] {
    const rows = this.db
      .prepare(
        `SELECT seq, type, ts, payload FROM events WHERE tenant_id = ? AND session_id = ? ORDER BY seq ASC`,
      )
      .all(tenantId, sessionId) as unknown as { seq: number; type: string; ts: string; payload: string }[];
    return rows.map((r) => ({
      tenant_id: tenantId,
      session_id: sessionId,
      seq: r.seq,
      type: r.type as SessionEvent["type"],
      ts: r.ts,
      payload: JSON.parse(r.payload) as Record<string, unknown>,
    }));
  }

  countEvents(tenantId: string, sessionId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM events WHERE tenant_id = ? AND session_id = ?`)
      .get(tenantId, sessionId) as { n: number };
    return Number(row.n);
  }

  /** Whether any persisted event of one type exists for a session, without loading the log. */
  hasEventType(tenantId: string, sessionId: string, type: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS present FROM events WHERE tenant_id = ? AND session_id = ? AND type = ? LIMIT 1`)
      .get(tenantId, sessionId, type) as { present: number } | undefined;
    return row !== undefined;
  }

  /**
   * Derive current session state by folding the append-only log in seq
   * order. The accumulator is cached in memory and updated incrementally
   * on append (see FoldCache.noteAppendedEvent); a miss replays the full log
   * through the same applySessionEvent the incremental path uses.
   * Callers receive a deep clone: several mutate the returned state.
   */
  foldSessionState(tenantId: string, sessionId: string): SessionState | null {
    const hit = this.foldCache.sessionHit(tenantId, sessionId);
    if (hit) {
      return structuredClone(materializeSession(hit.acc));
    }
    if (!this.sessionExists(tenantId, sessionId)) return null;
    const reg = this.db
      .prepare(`SELECT environment, project, provider, title, created_at, kind FROM sessions WHERE tenant_id = ? AND session_id = ?`)
      .get(tenantId, sessionId) as { environment: string | null; project: string | null; provider: string; title: string | null; created_at: string; kind: string };

    const state: SessionState = {
      tenant_id: tenantId,
      session_id: sessionId,
      kind: reg.kind === "setup" ? "setup" : "run",
      status: "running",
      environment: reg.environment,
      project: reg.project,
      provider: reg.provider,
      // environment, project, provider, and title are registry-seeded
      // from the sessions row, never folded from events.
      // The fold cache stores this accumulator, so cached folds carry
      // the title too; it never changes after creation.
      title: reg.title ?? null,
      created_at: reg.created_at,
      last_activity_at: null,
      todos: [],
      messages: [],
      tool_calls: [],
      processes: [],
      intent_notes: [] as IntentNote[],
      waiting: null,
      completion: null,
      failure: null,
      bootstrap_duration_ms: null,
      bootstrap_stages: null,
      restore_fallback: null,
      // Settle-time diff capture (ENC-1013) folds from the
      // session.diff_captured event; null until one lands.
      diff: null,
      archived: false,
      archived_at: null,
      last_seq: 0,
      event_count: 0,
    };

    const acc: SessionFoldAcc = {
      state,
      toolCalls: new Map<string, ToolCallRecord>(),
      processes: new Map<string, ProcessRecord>(),
    };

    for (const ev of this.getEvents(tenantId, sessionId)) {
      applySessionEvent(acc, ev);
    }
    this.foldCache.storeSession(tenantId, sessionId, acc);
    return structuredClone(materializeSession(acc));
  }

  /** Folded state for every registered session of the tenant, in creation order. */
  listSessionStates(tenantId: string): SessionState[] {
    const out: SessionState[] = [];
    for (const id of this.listSessions(tenantId)) {
      const s = this.foldSessionState(tenantId, id);
      if (s) out.push(s);
    }
    return out;
  }

  // ---- wake records (Phase 4) ----

  /**
   * Insert a wake record for a triggering event. Deduped on
   * (tenant_id, session_id, event_seq): returns false when a record for
   * that event already exists, so re-evaluating an event (broker
   * redelivery, engine backfill on restart) never creates a second wake.
   */
  insertWakeRecord(rec: {
    tenant_id: string;
    session_id: string;
    condition: WakeCondition;
    event_seq: number;
    detail: Record<string, unknown>;
    created_at: string;
  }): boolean {
    const res = this.db
      .prepare(
        `INSERT INTO wake_records (tenant_id, session_id, condition, event_seq, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, session_id, event_seq) DO NOTHING`,
      )
      .run(rec.tenant_id, rec.session_id, rec.condition, rec.event_seq, JSON.stringify(rec.detail), rec.created_at);
    return Number(res.changes) === 1;
  }

  /** Fetch one wake record by its deduplicating event key. */
  getWakeRecordByEvent(tenantId: string, sessionId: string, eventSeq: number): WakeRecord | null {
    const r = this.db
      .prepare(
        `SELECT id, session_id, condition, event_seq, detail, created_at, delivered, delivered_at
         FROM wake_records WHERE tenant_id = ? AND session_id = ? AND event_seq = ?`,
      )
      .get(tenantId, sessionId, eventSeq) as
      | {
          id: number;
          session_id: string;
          condition: string;
          event_seq: number;
          detail: string;
          created_at: string;
          delivered: number;
          delivered_at: string | null;
        }
      | undefined;
    if (!r) return null;
    return {
      id: Number(r.id),
      tenant_id: tenantId,
      session_id: r.session_id,
      condition: r.condition as WakeCondition,
      event_seq: Number(r.event_seq),
      detail: JSON.parse(r.detail) as Record<string, unknown>,
      created_at: r.created_at,
      delivered: Number(r.delivered) === 1,
      delivered_at: r.delivered_at,
    };
  }

  /** Count wake records for the tenant, optionally filtered by delivery state. */
  countWakeRecords(
    tenantId: string,
    opts: { undeliveredOnly?: boolean; deliveredOnly?: boolean } = {},
  ): number {
    const where = opts.undeliveredOnly
      ? "AND delivered = 0"
      : opts.deliveredOnly
        ? "AND delivered = 1"
        : "";
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM wake_records WHERE tenant_id = ? ${where}`)
      .get(tenantId) as { n: number | bigint } | undefined;
    return row ? Number(row.n) : 0;
  }

  /**
   * Wake records for the tenant, oldest first by default; optionally only
   * undelivered (or only delivered) ones, newest first, and paged with
   * limit/offset (ENC-1010). Unpaged callers keep the legacy full list.
   */
  listWakeRecords(
    tenantId: string,
    opts: {
      undeliveredOnly?: boolean;
      deliveredOnly?: boolean;
      limit?: number;
      offset?: number;
      order?: "asc" | "desc";
    } = {},
  ): WakeRecord[] {
    const where = opts.undeliveredOnly
      ? "AND delivered = 0"
      : opts.deliveredOnly
        ? "AND delivered = 1"
        : "";
    const order = opts.order === "desc" ? "DESC" : "ASC";
    const paged = typeof opts.limit === "number";
    const rows = this.db
      .prepare(
        `SELECT id, session_id, condition, event_seq, detail, created_at, delivered, delivered_at
         FROM wake_records WHERE tenant_id = ? ${where}
         ORDER BY id ${order}${paged ? " LIMIT ? OFFSET ?" : ""}`,
      )
      .all(...(paged ? [tenantId, opts.limit as number, opts.offset ?? 0] : [tenantId])) as unknown as {
      id: number;
      session_id: string;
      condition: string;
      event_seq: number;
      detail: string;
      created_at: string;
      delivered: number;
      delivered_at: string | null;
    }[];
    return rows.map((r) => ({
      id: Number(r.id),
      tenant_id: tenantId,
      session_id: r.session_id,
      condition: r.condition as WakeCondition,
      event_seq: Number(r.event_seq),
      detail: JSON.parse(r.detail) as Record<string, unknown>,
      created_at: r.created_at,
      delivered: Number(r.delivered) === 1,
      delivered_at: r.delivered_at,
    }));
  }

  /**
   * Mark one wake record delivered. Returns true only when this call made
   * the transition (unknown id or already delivered -> false).
   */
  markWakeDelivered(tenantId: string, id: number): boolean {
    const res = this.db
      .prepare(
        `UPDATE wake_records SET delivered = 1, delivered_at = ?
         WHERE tenant_id = ? AND id = ? AND delivered = 0`,
      )
      .run(new Date().toISOString(), tenantId, id);
    return Number(res.changes) === 1;
  }

  // ---- environments (Phase 3) ----

  /**
   * Every env.* event for the tenant, in persistence (rowid) order. Env
   * events are carried by setup sessions, so they are spread across
   * session logs; the environment fold gathers them from the whole log.
   */
  getEnvironmentEvents(tenantId: string): SessionEvent[] {
    const rows = this.db
      .prepare(
        `SELECT session_id, seq, type, ts, payload FROM events
         WHERE tenant_id = ? AND type LIKE 'env.%' ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as { session_id: string; seq: number; type: string; ts: string; payload: string }[];
    return rows.map((r) => ({
      tenant_id: tenantId,
      session_id: r.session_id,
      seq: r.seq,
      type: r.type as SessionEvent["type"],
      ts: r.ts,
      payload: JSON.parse(r.payload) as Record<string, unknown>,
    }));
  }

  /**
   * Derive an environment's state by folding its env.* events (design §5).
   * Status machine: draft --approval_requested--> pending_approval
   * --approved--> approved --published--> published. A rejection returns the
   * environment to draft, and so does any script change (what was approved
   * is a specific script; editing it voids the approval). Starting a new
   * setup pass on a published environment also returns it to draft, while
   * its published version/checkpoint stay available to session.create.
   */
  foldEnvironmentState(tenantId: string, name: string): EnvironmentState | null {
    // Memoized fold (ENC-812): invalidated by any env.* append naming
    // this environment (or lacking a string environment field, which
    // drops the tenant's entries) and by the environments registry
    // writes above. Callers receive a deep clone.
    const hit = this.foldCache.envHit(tenantId, name);
    if (hit) {
      return structuredClone(hit);
    }
    const reg = this.db
      .prepare(`SELECT provider, checkpoint_ref, repo, created_at FROM environments WHERE tenant_id = ? AND name = ?`)
      .get(tenantId, name) as { provider: string; checkpoint_ref: string | null; repo: string | null; created_at: string } | undefined;
    if (!reg) return null;

    const state: EnvironmentState = {
      tenant_id: tenantId,
      name,
      provider: reg.provider,
      status: "draft",
      version: 0,
      checkpoint_ref: reg.checkpoint_ref,
      current_script: null,
      script_revision: 0,
      script_sha256: null,
      pending_script_revision: null,
      pending_script_sha256: null,
      approved_script_revision: null,
      approved_script_sha256: null,
      published_script: null,
      published_script_revision: null,
      published_script_sha256: null,
      published_provider: null,
      published_strategy: null,
      published_verification_duration_ms: null,
      published_verification_stages: null,
      published_checkpoint_ref: null,
      published_checkpoint_source_ref: null,
      published_checkpoint_sha256: null,
      published_checkpoint_revision: null,
      last_publish_error: null,
      last_checkpoint_error: null,
      publishing: null,
      script_history: [],
      vault_secrets: [],
      vault_secret_names: [],
      setup_session_id: null,
      curated: false,
      display_name: null,
      owner_tenant_id: tenantId,
      // Bound GitHub slug (ENC-1013), registry-seeded like provider:
      // null for unbound environments, existing rows included.
      repo: reg.repo ?? null,
      archived: false,
      archived_at: null,
      created_at: reg.created_at,
      updated_at: null,
    };

    for (const ev of this.getEnvironmentEvents(tenantId)) {
      const p = ev.payload;
      if (p.environment !== name) continue;
      state.updated_at = ev.ts;
      switch (ev.type) {
        case "env.setup_started":
          state.setup_session_id = ev.session_id;
          state.status = "draft";
          state.pending_script_revision = null;
          state.pending_script_sha256 = null;
          state.approved_script_revision = null;
          state.approved_script_sha256 = null;
          state.publishing = null;
          break;
        case "env.script_updated": {
          if (typeof p.script === "string") {
            const revision =
              typeof p.script_revision === "number" ? p.script_revision : state.script_history.length + 1;
            const sha = typeof p.script_sha256 === "string" ? p.script_sha256 : sha256Hex(p.script);
            const entry: EnvScriptVersion = {
              script_revision: revision,
              script: p.script,
              script_sha256: sha,
              ts: ev.ts,
              published_as_version: null,
            };
            state.script_history.push(entry);
            state.current_script = p.script;
            state.script_revision = revision;
            state.script_sha256 = sha;
          }
          state.status = "draft";
          state.pending_script_revision = null;
          state.pending_script_sha256 = null;
          state.approved_script_revision = null;
          state.approved_script_sha256 = null;
          state.last_publish_error = null;
          state.publishing = null;
          break;
        }
        case "env.approval_requested": {
          state.status = "pending_approval";
          state.pending_script_revision =
            typeof p.script_revision === "number" ? p.script_revision : state.script_revision;
          state.pending_script_sha256 =
            typeof p.script_sha256 === "string"
              ? p.script_sha256
              : typeof p.script === "string"
                ? sha256Hex(p.script)
                : state.script_sha256;
          state.approved_script_revision = null;
          state.approved_script_sha256 = null;
          state.publishing = null;
          break;
        }
        case "env.approved": {
          if (state.status !== "pending_approval") break;
          const revMatches =
            typeof p.script_revision !== "number" || p.script_revision === state.pending_script_revision;
          const shaMatches =
            typeof p.script_sha256 !== "string" || p.script_sha256 === state.pending_script_sha256;
          if (revMatches && shaMatches) {
            state.status = "approved";
            state.approved_script_revision =
              typeof p.script_revision === "number" ? p.script_revision : state.pending_script_revision;
            state.approved_script_sha256 =
              typeof p.script_sha256 === "string" ? p.script_sha256 : state.pending_script_sha256;
            state.pending_script_revision = null;
            state.pending_script_sha256 = null;
            state.publishing = null;
          }
          break;
        }
        case "env.rejected":
          if (state.status === "pending_approval") {
            state.status = "draft";
            state.pending_script_revision = null;
            state.pending_script_sha256 = null;
            state.publishing = null;
          }
          break;
        case "env.publish_started":
          if (state.status === "approved") {
            state.status = "publishing";
            state.last_publish_error = null;
            state.publishing = {
              script_revision:
                typeof p.script_revision === "number" ? p.script_revision : state.approved_script_revision,
              script_sha256:
                typeof p.script_sha256 === "string" ? p.script_sha256 : state.approved_script_sha256,
              target_version: typeof p.target_version === "number" ? p.target_version : state.version + 1,
              provider: typeof p.provider === "string" ? p.provider : state.provider,
              verify_session_id: typeof p.verify_session_id === "string" ? p.verify_session_id : null,
              started_at: ev.ts,
            };
          }
          break;
        case "env.publish_failed":
          if (state.status === "publishing") state.status = "approved";
          state.publishing = null;
          state.last_publish_error = {
            message: typeof p.error === "string" ? p.error : "publish verification failed",
            script_revision: typeof p.script_revision === "number" ? p.script_revision : null,
            script_sha256: typeof p.script_sha256 === "string" ? p.script_sha256 : null,
            exit_code: typeof p.exit_code === "number" ? p.exit_code : null,
            duration_ms: typeof p.duration_ms === "number" ? p.duration_ms : null,
            stages: sanitizeStageTimings(p.stages),
            at: ev.ts,
          };
          break;
        case "env.published": {
          state.status = "published";
          if (typeof p.version === "number") state.version = p.version;
          // ENC-1080: published checkpoint fields describe the latest publish;
          // invalid or missing values fold as null.
          applyPublishedCheckpoint(state, parsePublishedCheckpoint(p));
          const pubRev = typeof p.script_revision === "number" ? p.script_revision : state.approved_script_revision;
          const entry =
            pubRev !== null ? state.script_history.find((h) => h.script_revision === pubRev) : undefined;
          const pubScript =
            typeof p.script === "string" ? p.script : entry ? entry.script : state.published_script;
          if (pubScript !== null) {
            state.published_script = pubScript;
            state.published_script_sha256 =
              typeof p.script_sha256 === "string" ? p.script_sha256 : sha256Hex(pubScript);
          } else if (typeof p.script_sha256 === "string") {
            state.published_script_sha256 = p.script_sha256;
          }
          if (pubRev !== null) state.published_script_revision = pubRev;
          state.published_provider = typeof p.provider === "string" ? p.provider : reg.provider;
          if (typeof p.strategy === "string") state.published_strategy = p.strategy;
          if (typeof p.verification_duration_ms === "number") {
            state.published_verification_duration_ms = p.verification_duration_ms;
          }
          // ENC-1079: stages ride under the unified `stages` key;
          // `verification_stages` is the legacy key from the first cut.
          const verificationStages = sanitizeStageTimings(p.stages ?? p.verification_stages);
          if (verificationStages !== null) {
            state.published_verification_stages = verificationStages;
          }
          state.last_publish_error = null;
          // ENC-1093: a checkpoint-less publish records its capture
          // failure here; a clean checkpointed (or legacy) publish clears it.
          state.last_checkpoint_error = parsePublishedCheckpointError(p, ev.ts);
          state.publishing = null;
          state.pending_script_revision = null;
          state.pending_script_sha256 = null;
          state.approved_script_revision = null;
          state.approved_script_sha256 = null;
          if (entry && typeof p.version === "number") entry.published_as_version = p.version;
          break;
        }
        case "env.checkpoint_reaped":
          reapPublishedCheckpoint(state, p.checkpoint_ref);
          break;
        case "env.archived":
          state.archived = true;
          state.archived_at = ev.ts;
          break;
        case "env.unarchived":
          state.archived = false;
          state.archived_at = null;
          break;
        case "env.secret_bound": {
          if (typeof p.secret_name === "string" && !state.vault_secrets.includes(p.secret_name)) {
            state.vault_secrets.push(p.secret_name);
            state.vault_secrets.sort();
          }
          break;
        }
        case "env.secret_unbound": {
          if (typeof p.secret_name === "string") {
            state.vault_secrets = state.vault_secrets.filter((n) => n !== p.secret_name);
          }
          break;
        }
        default:
          break;
      }
    }
    // The Phase 1 "default" environment is implicitly published: it has no
    // setup flow and no checkpoint, and sessions start from an empty
    // workspace on it (see daemon.createSession).
    if (name === "default") {
      state.status = "published";
      state.archived = false;
      state.archived_at = null;
    }
    this.foldCache.storeEnv(tenantId, name, state);
    return structuredClone(state);
  }

  /**
   * Exact published checkpoint source refs across the given tenants.
   * List/fold errors propagate so destructive callers fail closed.
   */
  listPublishedCheckpointSourceRefs(tenantIds: readonly string[]): Set<string> {
    const refs = new Set<string>();
    for (const tenantId of tenantIds) {
      for (const state of this.listEnvironmentStates(tenantId)) {
        if (state.published_checkpoint_source_ref) refs.add(state.published_checkpoint_source_ref);
      }
    }
    return refs;
  }

  /** Folded state for every registered environment of the tenant. */
  listEnvironmentStates(tenantId: string): EnvironmentState[] {
    const out: EnvironmentState[] = [];
    const seen = new Set<string>();
    for (const row of this.listEnvironments(tenantId)) {
      if (seen.has(row.name)) continue;
      seen.add(row.name);
      const s = this.foldEnvironmentState(tenantId, row.name);
      if (s) out.push(s);
    }
    return out;
  }
}
