// Bounded fold caches (ENC-812): a miss is always a plain refold.
//
// Extracted from store.ts: the session/environment fold caches, their
// accumulator types, and the single applySessionEvent/materializeSession
// pair that drives both full folds and incremental appends. EventStore
// holds one FoldCache instance; the store still owns persistence and
// decides when a fold is needed.

import { ackedArtifactIdFromPayload } from "./artifact-capture.js";
import { isValidCapturedArtifactFilename } from "./artifact-outbox.js";
import type {
  EnvironmentState,
  ProcessRecord,
  SessionArtifactInfo,
  SessionEvent,
  SessionState,
  SessionStatus,
  TodoItem,
  ToolCallRecord,
} from "./types.js";
import { sanitizeStageTimings } from "./bootstrap-stages.js";

/** Bounded fold caches (ENC-812): a miss is always a plain refold. */
const SESSION_CACHE_CAP = 512;
const ENV_CACHE_CAP = 128;

/**
 * Per-artifact part presence-plus-shape for one artifact_id
 * (CAC-95 chunked custody, reviews F2 + round 3). The fold
 * tracks decoded part lengths and metadata only: it retains no
 * bytes and computes no total hash. An artifact materializes
 * when every part index is present under consistent metadata, a
 * valid filename, canonical base64 on every part, and decoded
 * lengths summing to size. Byte-level verification (total
 * SHA-256) lives in the one assembler
 * (assembleCapturedArtifacts) for dedupe and download.
 */
export interface ArtifactPartsAcc {
  artifact_id: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  part_count: number;
  /** Decoded byte length per part index (first delivery wins). */
  partLengths: Map<number, number>;
  /** False once any accepted part disagrees on file metadata. */
  consistent: boolean;
  /** False once any first-delivery part is non-canonical base64. */
  shapeValid: boolean;
}

/** A session terminal outcome (CAC-97): the status the fold releases to once custody empties. */
export type TerminalSessionStatus = "done" | "failed" | "stopped";

/** Mutable accumulator behind foldSessionState; shared by full folds and incremental appends. */
export interface SessionFoldAcc {
  state: SessionState;
  toolCalls: Map<string, ToolCallRecord>;
  processes: Map<string, ProcessRecord>;
  artifactParts: Map<string, ArtifactPartsAcc>;
  /** Artifact ids the tenant acknowledged (CAC-96); acked winners leave the materialized list. */
  ackedArtifactIds: Set<string>;
  /**
   * Recorded terminal outcome (CAC-97), kept apart from the
   * display status: while unacked materialized artifacts remain,
   * the display status is "completing" and this field remembers
   * the outcome it releases to. Null until a terminal event lands.
   * Sticky rule: a later stopped never replaces done/failed.
   */
  terminalOutcome: TerminalSessionStatus | null;
}

export interface SessionCacheEntry {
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

/**
 * ENC-1118: fold the failed checkpoint-restore attempt a
 * session.created payload records. The daemon attaches it when the
 * fork fails and creation falls back to script replay, so the reason
 * rides the session state instead of living only in telemetry.
 */
function applyRestoreFallback(state: SessionState, p: Record<string, unknown>, at: string): void {
  const raw = p.restore_fallback;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const r = raw as Record<string, unknown>;
  if (typeof r.error !== "string" || r.error.length === 0) return;
  state.restore_fallback = {
    checkpoint_ref: typeof r.checkpoint_ref === "string" ? r.checkpoint_ref : "",
    error: r.error,
    at,
  };
}

/**
 * ENC-1079: fold the bootstrap replay timings a provisioning event
 * carries. The stages array rides under the unified `stages` key
 * (`bootstrap_stages` is the legacy key from the first cut and still
 * folds); the total arrives as `bootstrap_duration_ms` on the success
 * transition and as `duration_ms` on the failure event.
 */
function applyBootstrapTimings(state: SessionState, p: Record<string, unknown>): void {
  if (typeof p.bootstrap_duration_ms === "number") {
    state.bootstrap_duration_ms = p.bootstrap_duration_ms;
  } else if (typeof p.duration_ms === "number") {
    state.bootstrap_duration_ms = p.duration_ms;
  }
  const stages = sanitizeStageTimings(p.stages ?? p.bootstrap_stages);
  if (stages !== null) state.bootstrap_stages = stages;
}

/**
 * CAC-95 chunked custody presence-plus-shape (reviews F2 +
 * round 3): fold one session.artifact_captured part into its
 * per-artifact length map. A malformed payload folds no part.
 * The first part for an artifact_id sets the file metadata; a
 * later part with differing metadata marks the entry
 * inconsistent forever. A repeated part_index keeps the first
 * delivery entirely. Each first delivery decodes transiently
 * for its length and canonical-base64 check; no bytes are
 * retained and no total hash is computed here.
 * assembleCapturedArtifacts owns total byte verification.
 */
function applyArtifactPart(acc: SessionFoldAcc, p: Record<string, unknown>): void {
  const artifactId = p.artifact_id;
  const filename = p.filename;
  const mime = p.mime;
  const size = p.size;
  const sha256 = p.sha256;
  const partIndex = p.part_index;
  const partCount = p.part_count;
  if (
    typeof artifactId !== "string" ||
    artifactId.length === 0 ||
    typeof filename !== "string" ||
    !isValidCapturedArtifactFilename(filename) ||
    typeof mime !== "string" ||
    mime.length === 0 ||
    typeof size !== "number" ||
    !Number.isInteger(size) ||
    size < 0 ||
    typeof sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    typeof partIndex !== "number" ||
    !Number.isInteger(partIndex) ||
    partIndex < 0 ||
    typeof partCount !== "number" ||
    !Number.isInteger(partCount) ||
    partCount < 1 ||
    partIndex >= partCount ||
    typeof p.content_base64 !== "string"
  ) {
    return;
  }
  const contentBase64 = p.content_base64;

  let entry = acc.artifactParts.get(artifactId);
  if (!entry) {
    entry = {
      artifact_id: artifactId,
      filename,
      mime,
      size,
      sha256,
      part_count: partCount,
      partLengths: new Map(),
      consistent: true,
      shapeValid: true,
    };
    acc.artifactParts.set(artifactId, entry);
  } else if (
    entry.filename !== filename ||
    entry.mime !== mime ||
    entry.size !== size ||
    entry.sha256 !== sha256 ||
    entry.part_count !== partCount
  ) {
    entry.consistent = false;
    return;
  }
  if (entry.partLengths.has(partIndex)) return;
  const bytes = Buffer.from(contentBase64, "base64");
  if (bytes.toString("base64") !== contentBase64) {
    entry.shapeValid = false;
    return;
  }
  entry.partLengths.set(partIndex, bytes.length);
}

/**
 * The materialized artifact list (CAC-95 presence-plus-shape,
 * CAC-96 ack drop): only artifacts with every part present under
 * consistent metadata, canonical base64 on every part, and
 * decoded lengths summing to the recorded size appear, deduped
 * by filename with the latest complete capture winning; an acked
 * winning copy drops the filename entirely. Metadata only; no
 * total hash is computed here.
 */
function materializedArtifacts(acc: SessionFoldAcc): SessionArtifactInfo[] {
  const byFilename = new Map<string, SessionArtifactInfo>();
  for (const entry of acc.artifactParts.values()) {
    if (!entry.consistent || !entry.shapeValid || entry.partLengths.size < entry.part_count) continue;
    let decodedBytes = 0;
    for (const length of entry.partLengths.values()) decodedBytes += length;
    if (decodedBytes !== entry.size) continue;
    byFilename.delete(entry.filename);
    byFilename.set(entry.filename, {
      artifact_id: entry.artifact_id,
      filename: entry.filename,
      mime: entry.mime,
      size: entry.size,
      sha256: entry.sha256,
    });
  }
  for (const [filename, info] of byFilename) {
    if (acc.ackedArtifactIds.has(info.artifact_id)) byFilename.delete(filename);
  }
  return [...byFilename.values()];
}

/**
 * CAC-97 held status: while a terminal outcome is recorded and
 * unacked materialized artifacts remain, the display status is
 * "completing"; the ack that empties custody releases it to the
 * terminal outcome in the same fold step. Derived from the log
 * on every fold, so a fresh fold after a restart reproduces the
 * hold with no in-memory state. No-op before any terminal event.
 * Accepted risk: the hold is presence-based, so a shape-valid but
 * hash-invalid capture holds with no ack path; only corrupted
 * custody produces one (capture verifies the hash before emit),
 * and the assembler stays the download authority.
 */
function syncHeldStatus(acc: SessionFoldAcc, artifacts?: SessionArtifactInfo[]): void {
  if (!acc.terminalOutcome) return;
  const list = artifacts ?? materializedArtifacts(acc);
  acc.state.status = list.length > 0 ? "completing" : acc.terminalOutcome;
}

/**
 * Apply one event to a session accumulator. This single function drives
 * both the full fold replay and the incremental cache update on append,
 * so the two paths cannot drift (ENC-812 fold-cache identity).
 */
export function applySessionEvent(acc: SessionFoldAcc, ev: SessionEvent): void {
  // ENC-1005: admin.audit is the operator audit stream, never session
  // activity. Ignore it entirely (no last_seq / event_count /
  // last_activity_at movement) so an audit event landing on a real
  // session's log cannot fold into that session's state. The fold
  // cache still advances its contiguity bookkeeping for the seq (see
  // noteAppendedEvent), so the next real event folds normally.
  if (ev.type === "admin.audit") return;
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
      applyRestoreFallback(state, p, ev.ts);
      break;
    case "session.state_changed": {
      if (typeof p.status === "string") {
        const next = p.status as SessionStatus;
        if (next === "done" || next === "failed" || next === "stopped") {
          // CAC-97: record the terminal outcome apart from the
          // display status (syncHeldStatus derives "completing"
          // while custody remains). Terminal outcomes are sticky:
          // session.stop emits a state_changed to "stopped" as
          // teardown, and that must not erase a recorded
          // completion/failure — "done" vs "stopped" is exactly how
          // finished work is told from abandoned work.
          const stickyOutcome =
            (acc.terminalOutcome === "done" || acc.terminalOutcome === "failed") && next === "stopped";
          if (!stickyOutcome) {
            acc.terminalOutcome = next;
            state.status = next;
          }
        } else if (!acc.terminalOutcome) {
          state.status = next;
        }
        if (next !== "waiting") state.waiting = null;
      }
      // ENC-1079: the provisioning-complete transition carries the
      // create-time replay's total and per-stage timings.
      applyBootstrapTimings(state, p);
      break;
    }
    case "session.waiting":
      // CAC-97: a waiting entry after a terminal outcome cannot
      // resurrect the session; the hold (or terminal) status stands.
      if (!acc.terminalOutcome) {
        state.status = "waiting";
        state.waiting = {
          question: typeof p.question === "string" ? p.question : "",
          since: ev.ts,
        };
      }
      break;
    case "session.resumed":
      if (state.status === "waiting") state.status = "running";
      state.waiting = null;
      break;
    case "session.completed":
      acc.terminalOutcome = "done";
      state.status = "done";
      state.waiting = null;
      state.completion = { summary: typeof p.summary === "string" ? p.summary : null, at: ev.ts };
      break;
    case "session.failed": {
      acc.terminalOutcome = "failed";
      state.status = "failed";
      state.waiting = null;
      state.failure = { error: typeof p.error === "string" ? p.error : null, at: ev.ts };
      // ENC-1079: a bootstrap failure carries the replay's timings too.
      applyBootstrapTimings(state, p);
      break;
    }
    case "session.diff_captured":
      // ENC-1013 settle capture: a malformed payload folds no diff
      // rather than a partial one; the daemon only appends complete
      // {base, diff, truncated} payloads, once per session.
      if (typeof p.base === "string" && typeof p.diff === "string") {
        state.diff = { base: p.base, diff: p.diff, truncated: p.truncated === true };
      }
      break;
    case "session.artifact_captured":
      // CAC-95 chunked custody presence-plus-shape: track this part.
      // Only a fully present, consistent artifact materializes.
      applyArtifactPart(acc, p);
      break;
    case "session.artifact_acked": {
      // CAC-96: the tenant holds this artifact now. Custody ends at
      // the fold: the acked id leaves the materialized list (see
      // materializeSession). Event rows stay untouched.
      const ackedId = ackedArtifactIdFromPayload(p);
      if (ackedId !== null) acc.ackedArtifactIds.add(ackedId);
      break;
    }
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
        if (typeof p.process_id === "string" && p.process_id) rec.process_id = p.process_id;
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
  // CAC-97: sync only on event types that can change the outcome
  // or custody, so a capture that lands after the terminal event
  // flips the session to "completing" and the ack that empties
  // custody releases it. materializeSession re-derives on read.
  if (
    ev.type === "session.artifact_captured" ||
    ev.type === "session.artifact_acked" ||
    ev.type === "session.completed" ||
    ev.type === "session.failed" ||
    ev.type === "session.state_changed"
  ) {
    syncHeldStatus(acc);
  }
}

/** Materialize an accumulator's Map-backed records into insertion-ordered arrays. */
export function materializeSession(acc: SessionFoldAcc): SessionState {
  acc.state.tool_calls = [...acc.toolCalls.values()];
  acc.state.processes = [...acc.processes.values()];
  acc.state.artifacts = materializedArtifacts(acc);
  // CAC-97: re-derive the held status from the materialized list
  // so a cached accumulator read can never serve a stale
  // terminal/completing status.
  syncHeldStatus(acc, acc.state.artifacts);
  return acc.state;
}

/**
 * The bounded session + environment fold caches. EventStore holds one
 * instance; a miss is always a plain refold by the store.
 */
export class FoldCache {
  private sessionCache = new Map<string, SessionCacheEntry>();
  private envCache = new Map<string, EnvironmentState>();

  clear(): void {
    this.sessionCache.clear();
    this.envCache.clear();
  }

  /** Cached session entry (recency refreshed), or undefined on a miss. */
  sessionHit(tenantId: string, sessionId: string): SessionCacheEntry | undefined {
    const key = cacheKey(tenantId, sessionId);
    const hit = this.sessionCache.get(key);
    if (hit) touchCache(this.sessionCache, key, hit);
    return hit;
  }

  /** Cache a freshly folded session accumulator (evicts oldest past the cap). */
  storeSession(tenantId: string, sessionId: string, acc: SessionFoldAcc): void {
    const key = cacheKey(tenantId, sessionId);
    this.sessionCache.set(key, { acc, lastSeq: acc.state.last_seq });
    pruneCache(this.sessionCache, SESSION_CACHE_CAP);
  }

  /** Cached environment fold (recency refreshed), or undefined on a miss. */
  envHit(tenantId: string, name: string): EnvironmentState | undefined {
    const key = cacheKey(tenantId, name);
    const hit = this.envCache.get(key);
    if (hit) touchCache(this.envCache, key, hit);
    return hit;
  }

  /** Cache a freshly folded environment state (evicts oldest past the cap). */
  storeEnv(tenantId: string, name: string, state: EnvironmentState): void {
    const key = cacheKey(tenantId, name);
    this.envCache.set(key, state);
    pruneCache(this.envCache, ENV_CACHE_CAP);
  }

  /** Drop one environment's memoized fold (registry writes route through EventStore). */
  invalidateEnvironment(tenantId: string, name: string): void {
    this.envCache.delete(cacheKey(tenantId, name));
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
  noteAppendedEvent(ev: SessionEvent): void {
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
}


