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
  isEventType,
  type EnvironmentState,
  type EnvScriptVersion,
  type IntentNote,
  type ProcessRecord,
  type SessionEvent,
  type SessionKind,
  type SessionState,
  type SessionStatus,
  type TodoItem,
  type ToolCallRecord,
  type WakeCondition,
  type WakeRecord,
} from "./types.js";
import type { MeteringRecord } from "./metering.js";

export interface McpTokenSummary {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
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

/** Normalize one raw todo entry (as passed to session.set_todos) into a TodoItem. */
export function normalizeTodo(raw: unknown): TodoItem {
  if (typeof raw === "string") return { text: raw, status: "pending" };
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const text =
      typeof o.text === "string" ? o.text
      : typeof o.title === "string" ? o.title
      : typeof o.label === "string" ? o.label
      : JSON.stringify(raw);
    const status =
      typeof o.status === "string" ? o.status
      : o.done === true ? "done"
      : "pending";
    return { text, status };
  }
  return { text: String(raw), status: "pending" };
}

export class EventValidationError extends Error {}

/** Thrown by appendEvent when a growth budget rejects a new event (ENC-812). */
export class TenantEventBudgetExceededError extends Error {}

export interface EventStoreOptions {
  /** Per-tenant stored-payload byte budget; 0 or absent means unlimited. */
  tenantEventBudgetBytes?: number;
  /** Per-event payload byte cap; 0 or absent means no cap. */
  maxEventBytes?: number;
}

export interface StorageStats {
  tenants: { tenantId: string; events: number; payloadBytes: number }[];
  database: { bytes: number; freelistBytes: number };
  files: { eventsDbBytes: number; eventsDbWalBytes: number } | null;
}

/** Bounded fold caches (ENC-812): a miss is always a plain refold. */
const SESSION_CACHE_CAP = 512;
const ENV_CACHE_CAP = 128;

/** Mutable accumulator behind foldSessionState; shared by full folds and incremental appends. */
interface SessionFoldAcc {
  state: SessionState;
  toolCalls: Map<string, ToolCallRecord>;
  processes: Map<string, ProcessRecord>;
}

interface SessionCacheEntry {
  acc: SessionFoldAcc;
  lastSeq: number;
}

function cacheKey(tenantId: string, name: string): string {
  return `${tenantId}\0${name}`;
}

/** Evict oldest-inserted entries until the map fits the cap (Map order is insertion order). */
function pruneCache<V>(map: Map<string, V>, cap: number): void {
  while (map.size > cap) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

/** Refresh an entry's recency so eviction stays oldest-first. */
function touchCache<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
}

/**
 * Apply one event to a session accumulator. This single function drives
 * both the full fold replay and the incremental cache update on append,
 * so the two paths cannot drift (ENC-812 fold-cache identity).
 */
function applySessionEvent(acc: SessionFoldAcc, ev: SessionEvent): void {
  const state = acc.state;
  state.last_seq = ev.seq;
  state.event_count += 1;
  if (ev.type !== "session.archived" && ev.type !== "session.unarchived") {
    state.last_activity_at = ev.ts;
  }
  const p = ev.payload;
  switch (ev.type) {
    case "session.created":
      state.status = p.initial_status === "provisioning" ? "provisioning" : "running";
      if (typeof p.environment === "string") state.environment = p.environment;
      if (typeof p.project === "string") state.project = p.project;
      if (typeof p.provider === "string") state.provider = p.provider;
      break;
    case "session.state_changed": {
      if (typeof p.status === "string") {
        const next = p.status as SessionStatus;
        // Terminal outcomes are sticky: session.stop emits a
        // state_changed to "stopped" as teardown, and that must not
        // erase a recorded completion/failure — "done" vs "stopped"
        // is exactly how finished work is told from abandoned work.
        const stickyOutcome =
          (state.status === "done" || state.status === "failed") && next === "stopped";
        if (!stickyOutcome) state.status = next;
        if (next !== "waiting") state.waiting = null;
      }
      break;
    }
    case "session.waiting":
      state.status = "waiting";
      state.waiting = {
        question: typeof p.question === "string" ? p.question : "",
        since: ev.ts,
      };
      break;
    case "session.resumed":
      if (state.status === "waiting") state.status = "running";
      state.waiting = null;
      break;
    case "session.completed":
      state.status = "done";
      state.waiting = null;
      state.completion = { summary: typeof p.summary === "string" ? p.summary : null, at: ev.ts };
      break;
    case "session.failed":
      state.status = "failed";
      state.waiting = null;
      state.failure = { error: typeof p.error === "string" ? p.error : null, at: ev.ts };
      break;
    case "todos.updated":
      if (Array.isArray(p.todos)) state.todos = p.todos.map(normalizeTodo);
      break;
    case "message.posted":
      if (typeof p.text === "string") state.messages.push({ ts: ev.ts, text: p.text });
      break;
    case "tool_call.started":
      if (typeof p.call_id === "string") {
        acc.toolCalls.set(p.call_id, {
          call_id: p.call_id,
          tool: String(p.tool ?? "unknown"),
          target: typeof p.target === "string" ? p.target : undefined,
          started_at: ev.ts,
        });
      }
      break;
    case "tool_call.finished": {
      if (typeof p.call_id === "string") {
        const rec = acc.toolCalls.get(p.call_id) ?? {
          call_id: p.call_id,
          tool: String(p.tool ?? "unknown"),
          started_at: ev.ts,
        };
        rec.finished_at = ev.ts;
        if (typeof p.duration_ms === "number") rec.duration_ms = p.duration_ms;
        if (typeof p.exit_status === "number" || typeof p.exit_status === "string") rec.exit_status = p.exit_status;
        if (typeof p.error === "string") rec.error = p.error;
        acc.toolCalls.set(p.call_id, rec);
      }
      break;
    }
    case "process.started":
      if (typeof p.process_id === "string") {
        acc.processes.set(p.process_id, {
          process_id: p.process_id,
          command: String(p.command ?? ""),
          pid: typeof p.pid === "number" ? p.pid : undefined,
          started_at: ev.ts,
        });
      }
      break;
    case "process.exited": {
      if (typeof p.process_id === "string") {
        const rec = acc.processes.get(p.process_id);
        if (rec) {
          rec.exited_at = ev.ts;
          rec.exit_code = typeof p.exit_code === "number" ? p.exit_code : null;
        }
      }
      break;
    }
    case "intent.note_left":
      if (typeof p.text === "string") state.intent_notes.push({ ts: ev.ts, text: p.text });
      break;
    case "session.archived":
      state.archived = true;
      state.archived_at = ev.ts;
      break;
    case "session.unarchived":
      state.archived = false;
      state.archived_at = null;
      break;
    default:
      break; // checkpoint.created, session.heartbeat: recorded, no state change
  }
}

/** Materialize an accumulator's Map-backed records into insertion-ordered arrays. */
function materializeSession(acc: SessionFoldAcc): SessionState {
  acc.state.tool_calls = [...acc.toolCalls.values()];
  acc.state.processes = [...acc.processes.values()];
  return acc.state;
}

export class EventStore {
  private db: DatabaseSync;
  private appendListeners = new Set<(ev: SessionEvent) => void>();
  private readonly dbPath: string;
  private readonly tenantEventBudgetBytes: number;
  private readonly maxEventBytes: number;
  private sessionCache = new Map<string, SessionCacheEntry>();
  private envCache = new Map<string, EnvironmentState>();
  private usageByTenant = new Map<string, { events: number; bytes: number }>();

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

  constructor(path: string, opts: EventStoreOptions = {}) {
    this.dbPath = path;
    this.tenantEventBudgetBytes = opts.tenantEventBudgetBytes ?? 0;
    this.maxEventBytes = opts.maxEventBytes ?? 0;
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
      CREATE TABLE IF NOT EXISTS metering_records (
        tenant_id   TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        kind        TEXT NOT NULL,
        environment TEXT,
        provider    TEXT NOT NULL,
        started_at  TEXT NOT NULL,
        stopped_at  TEXT NOT NULL,
        lifetime_ms INTEGER NOT NULL,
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
    const cols = this.db.prepare(`PRAGMA table_info(sessions)`).all() as unknown as { name: string }[];
    if (!cols.some((c) => c.name === "kind")) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'run'`);
    }
  }

  close(): void {
    this.sessionCache.clear();
    this.envCache.clear();
    this.usageByTenant.clear();
    this.db.close();
  }

  // ---- registry ----

  upsertEnvironment(
    tenantId: string,
    name: string,
    provider: string,
    checkpointRef: string | null = null,
    setupScript: string | null = null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO environments (tenant_id, name, provider, checkpoint_ref, setup_script, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, name) DO NOTHING`,
      )
      .run(tenantId, name, provider, checkpointRef, setupScript, new Date().toISOString());
    // Registry-seeded fold fields (provider/checkpoint_ref/created_at) can
    // move here without any event; drop the memoized env fold (ENC-812).
    this.envCache.delete(cacheKey(tenantId, name));
  }

  getEnvironment(tenantId: string, name: string): { name: string; provider: string; checkpoint_ref: string | null } | null {
    const row = this.db
      .prepare(`SELECT name, provider, checkpoint_ref FROM environments WHERE tenant_id = ? AND name = ?`)
      .get(tenantId, name) as { name: string; provider: string; checkpoint_ref: string | null } | undefined;
    return row ?? null;
  }

  listEnvironments(tenantId: string): { name: string; provider: string; checkpoint_ref: string | null; created_at: string }[] {
    return this.db
      .prepare(`SELECT name, provider, checkpoint_ref, created_at FROM environments WHERE tenant_id = ? ORDER BY created_at`)
      .all(tenantId) as unknown as { name: string; provider: string; checkpoint_ref: string | null; created_at: string }[];
  }

  /** Registry metadata update on publish (the state machine itself is folded from events). */
  updateEnvironmentCheckpoint(tenantId: string, name: string, checkpointRef: string | null): void {
    this.db
      .prepare(`UPDATE environments SET checkpoint_ref = ? WHERE tenant_id = ? AND name = ?`)
      .run(checkpointRef, tenantId, name);
    // checkpoint_ref seeds the env fold; drop the memoized fold (ENC-812).
    this.envCache.delete(cacheKey(tenantId, name));
  }

  /** Registry metadata mirror of the latest setup script (the record itself lives in events). */
  updateEnvironmentScript(tenantId: string, name: string, script: string): void {
    this.db
      .prepare(`UPDATE environments SET setup_script = ? WHERE tenant_id = ? AND name = ?`)
      .run(script, tenantId, name);
    // Registry write for this environment; drop its memoized fold (ENC-812).
    this.envCache.delete(cacheKey(tenantId, name));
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
  }): void {
    this.db
      .prepare(
        `INSERT INTO sessions (tenant_id, session_id, environment, project, provider, provider_ref, workdir, kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        new Date().toISOString(),
      );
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
    created_at: string;
  } | null {
    const row = this.db
      .prepare(
        `SELECT session_id, environment, project, kind, provider, created_at FROM sessions WHERE tenant_id = ? AND session_id = ?`,
      )
      .get(tenantId, sessionId) as
      | {
          session_id: string;
          environment: string | null;
          project: string | null;
          kind: string;
          provider: string;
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
      created_at: row.created_at,
    };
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
            lifetime_ms, rate_card_version, cost_micros, currency, source, attribution, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        rec.rateCardVersion,
        rec.costMicros,
        rec.currency,
        rec.source,
        rec.attribution ? JSON.stringify(rec.attribution) : null,
        new Date().toISOString(),
      );
    return Number(result.changes) > 0;
  }

  /** Every metering record for one tenant whose started_at falls in [fromIso, toIso). */
  listMeteringRecords(tenantId: string, fromIso?: string, toIso?: string): MeteringRecord[] {
    const clauses = ["tenant_id = ?"];
    const params: string[] = [tenantId];
    if (fromIso !== undefined) {
      clauses.push("started_at >= ?");
      params.push(fromIso);
    }
    if (toIso !== undefined) {
      clauses.push("started_at < ?");
      params.push(toIso);
    }
    const rows = this.db
      .prepare(
        `SELECT tenant_id, session_id, kind, environment, provider, started_at, stopped_at,
                lifetime_ms, rate_card_version, cost_micros, currency, source, attribution
         FROM metering_records WHERE ${clauses.join(" AND ")} ORDER BY started_at, session_id, kind`,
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
      rateCardVersion: r.rate_card_version,
      costMicros: Number(r.cost_micros),
      currency: r.currency,
      source: r.source as MeteringRecord["source"],
      attribution: r.attribution ? (JSON.parse(r.attribution) as MeteringRecord["attribution"]) : null,
    }));
  }

  /**
   * Usage aggregates for one tenant and period [fromIso, toIso) over
   * started_at. Each row sums at the cost it cited when it settled:
   * settled rows are never repriced under a newer card.
   */
  queryUsage(
    tenantId: string,
    fromIso: string,
    toIso: string,
  ): {
    totals: { sessions: number; setupSessions: number; verifyRuns: number; lifetimeMs: number; costMicros: number };
    byProvider: { provider: string; sessions: number; lifetimeMs: number; costMicros: number }[];
  } {
    const records = this.listMeteringRecords(tenantId, fromIso, toIso);
    const totals = { sessions: 0, setupSessions: 0, verifyRuns: 0, lifetimeMs: 0, costMicros: 0 };
    const byProvider = new Map<string, { provider: string; sessions: number; lifetimeMs: number; costMicros: number }>();
    for (const rec of records) {
      if (rec.kind === "session") totals.sessions += 1;
      else if (rec.kind === "setup") totals.setupSessions += 1;
      else totals.verifyRuns += 1;
      totals.lifetimeMs += rec.lifetimeMs;
      totals.costMicros += rec.costMicros;
      const agg = byProvider.get(rec.provider) ?? { provider: rec.provider, sessions: 0, lifetimeMs: 0, costMicros: 0 };
      agg.sessions += 1;
      agg.lifetimeMs += rec.lifetimeMs;
      agg.costMicros += rec.costMicros;
      byProvider.set(rec.provider, agg);
    }
    return { totals, byProvider: [...byProvider.values()].sort((a, b) => a.provider.localeCompare(b.provider)) };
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
    return Number(res.changes) === 1;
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
      .prepare(`SELECT session_id FROM sessions WHERE tenant_id = ? ORDER BY created_at`)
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

    // Growth budgets (ENC-812), enforced after validation and before the
    // INSERT. Payload bytes are computed once and reused for the row.
    // Ordering is load-bearing: an over-budget event is probed for an
    // existing (tenant, session, seq) row FIRST, so a redelivery of an
    // already-stored event still reports "duplicate" (pump success)
    // instead of throwing on every retry. Only non-duplicates throw.
    // session.archived / session.unarchived are exempt from tenant-budget
    // rejection (still counted) so an over-budget tenant can always
    // archive from the dashboard; the per-event cap applies to all types.
    const payloadJson = JSON.stringify(ev.payload);
    const payloadBytes = Buffer.byteLength(payloadJson, "utf8");
    const budget = this.tenantEventBudgetBytes;
    const exempt = ev.type === "session.archived" || ev.type === "session.unarchived";
    const usage = budget > 0 ? this.tenantUsage(ev.tenant_id) : null;
    const overBudget = usage !== null && !exempt && usage.bytes + payloadBytes > budget;
    const overPerEvent = this.maxEventBytes > 0 && payloadBytes > this.maxEventBytes;
    if (overBudget || overPerEvent) {
      if (this.eventExists(ev.tenant_id, ev.session_id, ev.seq)) return "duplicate";
      if (overBudget) {
        throw new TenantEventBudgetExceededError(
          `tenant event budget exceeded for tenant ${ev.tenant_id}: ${usage!.bytes + payloadBytes} > ${budget} payload bytes`,
        );
      }
      throw new TenantEventBudgetExceededError(
        `event payload exceeds maxEventBytes for tenant ${ev.tenant_id}: ${payloadBytes} > ${this.maxEventBytes} bytes`,
      );
    }

    const res = this.db
      .prepare(
        `INSERT INTO events (tenant_id, session_id, seq, type, ts, payload) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, session_id, seq) DO NOTHING`,
      )
      .run(ev.tenant_id, ev.session_id, ev.seq, ev.type, ev.ts, payloadJson);
    if (Number(res.changes) !== 1) return "duplicate";
    if (usage !== null) {
      usage.bytes += payloadBytes;
      usage.events += 1;
    }
    // Fold caches move before listeners fire, so a fold-on-append reader
    // (the wake engine) already sees this event's state (ENC-812).
    this.noteAppendedEvent(ev);
    for (const fn of this.appendListeners) {
      try {
        fn(ev);
      } catch {
        // A listener (dashboard SSE client bookkeeping) must never break persistence.
      }
    }
    return "appended";
  }

  /** True when a row already exists for (tenant, session, seq). */
  private eventExists(tenantId: string, sessionId: string, seq: number): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS x FROM events WHERE tenant_id = ? AND session_id = ? AND seq = ?`)
      .get(tenantId, sessionId, seq) as { x: number } | undefined;
    return row !== undefined;
  }

  /**
   * In-memory per-tenant payload counter for the budget check, lazily
   * seeded once per tenant from the stored log (COUNT + byte-length sum;
   * CAST to BLOB so LENGTH counts bytes, matching Buffer.byteLength on
   * the append path). Process-local by design: the store already assumes
   * a single process, and a restart re-seeds from SQL (ENC-812).
   */
  private tenantUsage(tenantId: string): { events: number; bytes: number } {
    let usage = this.usageByTenant.get(tenantId);
    if (!usage) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) AS b
           FROM events WHERE tenant_id = ?`,
        )
        .get(tenantId) as { n: number; b: number };
      usage = { events: Number(row.n), bytes: Number(row.b) };
      this.usageByTenant.set(tenantId, usage);
    }
    return usage;
  }

  /**
   * Fold-cache upkeep for one newly persisted event (ENC-812). Runs only
   * on the "appended" path, before listeners fire. Session entry: apply
   * incrementally only when the seq is exactly contiguous (lastSeq + 1);
   * any gap or reorder drops the entry so the next fold replays fully.
   * Env entries: any env.* append drops the named environment's entry;
   * an env event without a string environment field drops every entry
   * for the tenant (fail-safe).
   */
  private noteAppendedEvent(ev: SessionEvent): void {
    const key = cacheKey(ev.tenant_id, ev.session_id);
    const entry = this.sessionCache.get(key);
    if (entry) {
      if (ev.seq === entry.lastSeq + 1) {
        applySessionEvent(entry.acc, ev);
        entry.lastSeq = ev.seq;
        touchCache(this.sessionCache, key, entry);
      } else {
        this.sessionCache.delete(key);
      }
    }
    if (ev.type.startsWith("env.")) {
      const envName = ev.payload.environment;
      if (typeof envName === "string") {
        this.envCache.delete(cacheKey(ev.tenant_id, envName));
      } else {
        const prefix = `${ev.tenant_id}\0`;
        for (const k of [...this.envCache.keys()]) {
          if (k.startsWith(prefix)) this.envCache.delete(k);
        }
      }
    }
  }

  /**
   * Stored-size snapshot for the operator system surface (ENC-812):
   * per-tenant event counts and payload bytes from SQL, database size
   * from page_count × page_size, and events.db / -wal file sizes when
   * the store is file-backed.
   */
  getStorageStats(): StorageStats {
    const rows = this.db
      .prepare(
        `SELECT tenant_id, COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) AS b
         FROM events GROUP BY tenant_id ORDER BY tenant_id`,
      )
      .all() as unknown as { tenant_id: string; n: number; b: number }[];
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
      tenants: rows.map((r) => ({ tenantId: r.tenant_id, events: Number(r.n), payloadBytes: Number(r.b) })),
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

  /**
   * Derive current session state by folding the append-only log in seq
   * order. The accumulator is cached in memory and updated incrementally
   * on append (see noteAppendedEvent); a miss replays the full log
   * through the same applySessionEvent the incremental path uses.
   * Callers receive a deep clone: several mutate the returned state.
   */
  foldSessionState(tenantId: string, sessionId: string): SessionState | null {
    const key = cacheKey(tenantId, sessionId);
    const hit = this.sessionCache.get(key);
    if (hit) {
      touchCache(this.sessionCache, key, hit);
      return structuredClone(materializeSession(hit.acc));
    }
    if (!this.sessionExists(tenantId, sessionId)) return null;
    const reg = this.db
      .prepare(`SELECT environment, project, provider, created_at, kind FROM sessions WHERE tenant_id = ? AND session_id = ?`)
      .get(tenantId, sessionId) as { environment: string | null; project: string | null; provider: string; created_at: string; kind: string };

    const state: SessionState = {
      tenant_id: tenantId,
      session_id: sessionId,
      kind: reg.kind === "setup" ? "setup" : "run",
      status: "running",
      environment: reg.environment,
      project: reg.project,
      provider: reg.provider,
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
    this.sessionCache.set(key, { acc, lastSeq: acc.state.last_seq });
    pruneCache(this.sessionCache, SESSION_CACHE_CAP);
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

  /** Wake records for the tenant, oldest first; optionally only undelivered ones. */
  listWakeRecords(tenantId: string, opts: { undeliveredOnly?: boolean } = {}): WakeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, condition, event_seq, detail, created_at, delivered, delivered_at
         FROM wake_records WHERE tenant_id = ? ${opts.undeliveredOnly ? "AND delivered = 0" : ""}
         ORDER BY id ASC`,
      )
      .all(tenantId) as unknown as {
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
    const key = cacheKey(tenantId, name);
    const hit = this.envCache.get(key);
    if (hit) {
      touchCache(this.envCache, key, hit);
      return structuredClone(hit);
    }
    const reg = this.db
      .prepare(`SELECT provider, checkpoint_ref, created_at FROM environments WHERE tenant_id = ? AND name = ?`)
      .get(tenantId, name) as { provider: string; checkpoint_ref: string | null; created_at: string } | undefined;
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
      last_publish_error: null,
      publishing: null,
      script_history: [],
      vault_secrets: [],
      vault_secret_names: [],
      setup_session_id: null,
      curated: false,
      display_name: null,
      owner_tenant_id: tenantId,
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
            at: ev.ts,
          };
          break;
        case "env.published": {
          state.status = "published";
          if (typeof p.version === "number") state.version = p.version;
          if (typeof p.checkpoint_ref === "string") state.checkpoint_ref = p.checkpoint_ref;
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
          state.last_publish_error = null;
          state.publishing = null;
          state.pending_script_revision = null;
          state.pending_script_sha256 = null;
          state.approved_script_revision = null;
          state.approved_script_sha256 = null;
          if (entry && typeof p.version === "number") entry.published_as_version = p.version;
          break;
        }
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
    this.envCache.set(key, state);
    pruneCache(this.envCache, ENV_CACHE_CAP);
    return structuredClone(state);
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
