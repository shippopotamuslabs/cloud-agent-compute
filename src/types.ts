// Shared types for Cloud Coding Compute (Phase 1).
//
// Every entity carries a tenant_id. The build is single-user today
// (DEFAULT_TENANT), but the tenant dimension is in the schema from day one
// so a multi-tenant future stays a refactor of auth/billing, not of data.

export const DEFAULT_TENANT = process.env.CAC_TENANT_ID ?? "default";

export const EVENT_TYPES = [
  "session.created",
  "session.state_changed",
  "todos.updated",
  "message.posted",
  "tool_call.started",
  "tool_call.finished",
  "process.started",
  "process.exited",
  "checkpoint.created",
  "intent.note_left",
  "session.heartbeat",
  // Phase 4: the wake loop. session.waiting / session.resumed carry the
  // waiting state (design §8 step 6); session.completed / session.failed are
  // the explicit terminal-outcome markers that distinguish finished or
  // failed work from a merely stopped (abandoned) session — a bare
  // session.state_changed to "stopped" cannot tell those apart.
  "session.waiting",
  "session.resumed",
  "session.completed",
  "session.failed",
  "session.archived",
  "session.unarchived",
  // ENC-1013: settle-time git diff capture for repository-bound
  // environment sessions. Payload {base, diff, truncated}; appended
  // once per session by the daemon before teardown destroys the VM.
  "session.diff_captured",
  // CAC-95: settle-time outbox sweep. One event per 48 KiB chunk
  // part of an artifact the daemon captures from the session outbox
  // before teardown, so each event stays under the broker message
  // cap. Payload {artifact_id, filename, mime, size (total),
  // sha256 (total), part_index, part_count, content_base64 (this
  // part)}; the bytes live here in per-tenant transit custody until
  // a later claim step (CAC-96) acks and purges them.
  "session.artifact_captured",
  // CAC-96: the owning tenant acknowledged one captured artifact
  // through the artifact fetch surface. Payload {artifact_id}. The
  // event log stays append-only: the ack ends daemon custody, so
  // the artifact leaves the folded list and list/download stop
  // serving it; no event rows are rewritten or deleted.
  "session.artifact_acked",
  // Phase 3: environment setup lifecycle. These events are carried by the
  // environment's setup session (same broker/store pipeline, same tenant),
  // and environment state is folded from them — see store.foldEnvironmentState.
  "env.setup_started",
  "env.script_updated",
  "env.approval_requested",
  "env.approved",
  "env.rejected",
  "env.publish_started",
  "env.published",
  "env.publish_failed",
  // ENC-1080: the published checkpoint backing the latest version was
  // reaped upstream. Payload {environment, checkpoint_ref,
  // checkpoint_source_ref, reason}; the fold clears the published
  // checkpoint fields only when checkpoint_ref matches the current one.
  "env.checkpoint_reaped",
  "env.archived",
  "env.unarchived",
  // Vault scoping (GitHub App auth plan, 2026-12-06): the dashboard binds
  // a vault secret NAME to an environment, or removes the binding. The
  // payload carries the name only; values never enter the event log.
  "env.secret_bound",
  "env.secret_unbound",
  // ENC-1005: durable operator audit record (e.g. a tenant event-budget
  // change). Carried only by the audit stream (ADMIN_AUDIT_SESSION_ID
  // below), never inserted through the agent/broker path as session
  // activity; the session fold ignores it. See EventStore.appendAuditEvent.
  "admin.audit",
] as const;

/**
 * Well-known event-stream key for the operator audit log (ENC-1005).
 * It is an events.session_id only: no sessions-table row is ever created
 * for it, so it cannot surface in session lists (listSessions reads the
 * sessions table) or fold into a session state. Reserved: registering a
 * real session under this id is refused by the audit append path.
 */
export const ADMIN_AUDIT_SESSION_ID = "admin-audit";

export type EventType = (typeof EVENT_TYPES)[number];

export function isEventType(v: unknown): v is EventType {
  return typeof v === "string" && (EVENT_TYPES as readonly string[]).includes(v);
}

/** An event as published by an in-session agent and persisted by the daemon. */
export interface SessionEvent {
  tenant_id: string;
  session_id: string;
  /** Per-session sequence number, assigned by the publishing agent's outbox. */
  seq: number;
  type: EventType;
  /** ISO-8601 timestamp from the publisher. */
  ts: string;
  payload: Record<string, unknown>;
}

/**
 * "completing" (CAC-97) is the held, non-terminal status folded
 * while a session's terminal outcome is recorded but unacked
 * materialized artifacts remain in custody. The ack that empties
 * custody releases the fold to the terminal outcome (done, failed,
 * or stopped) in the same step. See fold-cache.ts.
 */
export type SessionStatus = "provisioning" | "running" | "idle" | "waiting" | "completing" | "done" | "failed" | "stopped";

export interface ToolCallRecord {
  call_id: string;
  tool: string;
  target?: string;
  process_id?: string;
  started_at: string;
  finished_at?: string;
  duration_ms?: number;
  exit_status?: number | string;
  error?: string;
}

export interface ProcessRecord {
  process_id: string;
  command: string;
  pid?: number;
  started_at: string;
  exited_at?: string;
  exit_code?: number | null;
}

export interface SessionMessage {
  ts: string;
  text: string;
}

/** One todo item as exposed by the folded state (normalized by the fold). */
export interface TodoItem {
  text: string;
  /** Free-form status string as set by the driver ("pending", "in_progress", "done", ...). */
  status: string;
}

/** An intent note left by Sean (dashboard) for Tensor to see. Performs no action itself. */
export interface IntentNote {
  ts: string;
  text: string;
}

/** Why a session is waiting on Sean (Phase 4), exposed by the fold while status is "waiting". */
export interface WaitingInfo {
  /** The question / decision / approval Tensor is blocked on. */
  question: string;
  /** Timestamp of the session.waiting event that entered the waiting state. */
  since: string;
}

/** Terminal outcome of a completed session (session.completed). */
export interface CompletionInfo {
  summary: string | null;
  at: string;
}

/** Settle-time diff capture for a repository-bound session (session.diff_captured, ENC-1013). */
export interface SessionDiffInfo {
  /** Baseline HEAD commit the diff starts from. */
  base: string;
  /** Redacted diff text against the baseline, capped at capture time. */
  diff: string;
  /** True when the full diff exceeded the capture cap and was truncated. */
  truncated: boolean;
}

/**
 * One artifact captured from the session outbox at settle
 * (session.artifact_captured, CAC-95). Presence-plus-shape fold:
 * an artifact appears here when all parts are present with
 * consistent metadata, a valid filename, canonical base64 on
 * every part, and decoded part lengths summing to size. The fold
 * retains no bytes and computes no total hash; byte verification
 * happens at download (the assembler is the authority for dedupe
 * and download). The bytes live in the event payloads.
 */
export interface SessionArtifactInfo {
  /** Server-generated id, shared by every part of one captured file. */
  artifact_id: string;
  /** Path relative to the session outbox directory. */
  filename: string;
  mime: string;
  size: number;
  sha256: string;
}

/** Terminal outcome of a failed session (session.failed). */
export interface FailureInfo {
  error: string | null;
  at: string;
}

/** A checkpoint-restore attempt that failed before replay fallback (ENC-1118). */
export interface RestoreFallbackInfo {
  /** Checkpoint id the fork was attempted from. */
  checkpoint_ref: string;
  /** Redacted provider error detail that forced the fallback. */
  error: string;
  /** Timestamp of the session.created event that recorded the attempt. */
  at: string;
}

export type SessionKind = "run" | "setup";

// ---- Phase 4: wake records ----

/**
 * The conditions that wake Tensor (design §3 hook, §11 open question 3 —
 * resolved: completions, failures, waiting-state entries, and intent notes
 * wake; heartbeats and ordinary tool calls never do). "process.failed" is
 * the background-process trigger: a process.exited with a nonzero code in a
 * still-live session.
 */
export type WakeCondition =
  | "session.completed"
  | "session.failed"
  | "session.waiting"
  | "intent.note_left"
  | "process.failed"
  | "env.published"
  | "env.publish_failed";

/**
 * A durable wake record: one per triggering event, deduped on
 * (tenant_id, session_id, event_seq). The Muse hook polls for
 * undelivered records and marks them delivered after surfacing them.
 */
export interface WakeRecord {
  id: number;
  tenant_id: string;
  session_id: string;
  condition: WakeCondition;
  /** Seq of the persisted event that triggered this record. */
  event_seq: number;
  /** Condition-specific context (question text, note text, error, exit code, ...). */
  detail: Record<string, unknown>;
  /** Timestamp of the triggering event. */
  created_at: string;
  delivered: boolean;
  delivered_at: string | null;
}

/**
 * Session state derived by folding the append-only event log, except
 * for the registry-seeded fields (environment, project, provider,
 * title, and branch), which are read from the sessions row and never
 * folded.
 */
export interface SessionState {
  tenant_id: string;
  session_id: string;
  /** "run" sessions do the work; "setup" sessions build environments (Phase 3). */
  kind: SessionKind;
  status: SessionStatus;
  environment: string | null;
  project: string | null;
  provider: string | null;
  /** Agent-supplied plain-language name from creation (ENC-1011); null when unnamed. Registry metadata from the sessions row, never folded from events. */
  title: string | null;
  /** Workspace branch last observed by the daemon (sessions.head_branch, ENC-1069); null when unknown (non-repo session, detached HEAD, or never observed). Registry metadata like title: read from the sessions row, never folded from events. */
  branch: string | null;
  created_at: string | null;
  /** Timestamp of the most recent event in the log (null if no events yet). */
  last_activity_at: string | null;
  todos: TodoItem[];
  messages: SessionMessage[];
  tool_calls: ToolCallRecord[];
  processes: ProcessRecord[];
  intent_notes: IntentNote[];
  /** Non-null exactly while status is "waiting" (Phase 4). */
  waiting: WaitingInfo | null;
  /** Set by session.completed; survives a later teardown stop. */
  completion: CompletionInfo | null;
  /** Set by session.failed; survives a later teardown stop. */
  failure: FailureInfo | null;
  /** Wall-clock duration of the create-time bootstrap replay (ENC-1079); null when no replay ran or none has finished. */
  bootstrap_duration_ms: number | null;
  /** Per-stage timings of the create-time bootstrap replay (ENC-1079); null when no replay ran or none has finished. */
  bootstrap_stages: BootstrapStageTiming[] | null;
  /** Failed checkpoint-restore attempt that fell back to script replay (ENC-1118); null when no restore was attempted or the restore succeeded. */
  restore_fallback: RestoreFallbackInfo | null;
  /** Set by session.diff_captured (ENC-1013); null for non-repo sessions and sessions that never settled with a live VM. Exposed on detail reads only; list summaries omit the diff text. */
  diff: SessionDiffInfo | null;
  /** Artifacts captured from the session outbox at settle (CAC-95), in capture order. Metadata only; custody bytes live in the session.artifact_captured event payloads. */
  artifacts: SessionArtifactInfo[];
  archived: boolean;
  archived_at: string | null;
  last_seq: number;
  event_count: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  /** True when the channel dropped stdout or stderr past its capture cap. */
  truncated?: boolean;
}

// ---- Phase 3: environments ----

export type EnvironmentStatus = "draft" | "pending_approval" | "approved" | "publishing" | "published";

/** One recorded version of an environment's setup script. */
export interface EnvScriptVersion {
  /** 1-based revision number, incremented on every env.set_script. */
  script_revision: number;
  script: string;
  script_sha256: string;
  /** Timestamp of the env.script_updated event that recorded this revision. */
  ts: string;
  /** Environment version this script was published as, once published. */
  published_as_version: number | null;
}

/**
 * Checkpoint-capture failure recorded by the latest env.published
 * (ENC-1093). The publish itself succeeded checkpoint-less; this is
 * cleared by the next env.published without a capture failure.
 */
export interface EnvironmentCheckpointError {
  message: string;
  script_revision: number | null;
  script_sha256: string | null;
  at: string;
}

/** Most recent verification failure recorded by env.publish_failed. */
export interface EnvironmentPublishError {
  message: string;
  script_revision: number | null;
  script_sha256: string | null;
  exit_code: number | null;
  duration_ms: number | null;
  /** Per-stage timings of the failed verification replay (ENC-1079); null when the replay never ran. */
  stages: BootstrapStageTiming[] | null;
  at: string;
}

/**
 * Timing for one stage of a clean-room bootstrap replay (ENC-1079).
 * Stages come from `# cac-stage: <name>` markers in the setup script;
 * a script without markers replays as a single stage named "script".
 * Times are epoch milliseconds from the replaying machine's clock.
 */
export interface BootstrapStageTiming {
  stage: string;
  start_ms: number;
  end_ms: number;
  duration_ms: number;
  /** Exit code the stage ended with (the script's exit code for the final stage); null when the stage was cut off. */
  exit_code: number | null;
}

/** In-flight publish verification metadata recorded by env.publish_started. */
export interface EnvironmentPublishingInfo {
  script_revision: number | null;
  script_sha256: string | null;
  target_version: number | null;
  provider: string | null;
  verify_session_id: string | null;
  started_at: string;
}

/**
 * Environment state, folded from the env.* events (design §5, §7) plus the
 * registry row's static metadata. Like session state, it is never a mutable
 * row: the status machine (draft -> pending_approval -> approved ->
 * published; rejection and any script change return it to draft) is derived
 * from the event log alone.
 */
export interface EnvironmentState {
  tenant_id: string;
  name: string;
  provider: string;
  status: EnvironmentStatus;
  /** Latest published version (0 = never published). Publishing increments it. */
  version: number;
  /** Checkpoint of the latest published version (null until first publish). */
  checkpoint_ref: string | null;
  /** The current (latest recorded) setup script, or null before env.set_script. */
  current_script: string | null;
  /** Revision number of the current script (0 = none recorded). */
  script_revision: number;
  /** SHA-256 hex digest of the current script (null before env.set_script). */
  script_sha256: string | null;
  /** Revision currently pending dashboard approval (null unless pending_approval). */
  pending_script_revision: number | null;
  /** SHA-256 hex digest of the script pending approval (null unless pending_approval). */
  pending_script_sha256: string | null;
  /** Revision approved in dashboard (null unless approved). */
  approved_script_revision: number | null;
  /** SHA-256 hex digest of the approved script (null unless approved). */
  approved_script_sha256: string | null;
  /** Script of the latest published version, strictly isolated from later drafts. */
  published_script: string | null;
  /** Script revision of the latest published version. */
  published_script_revision: number | null;
  /** SHA-256 hex digest of the latest published script. */
  published_script_sha256: string | null;
  /** Provider that verified and published the latest version. */
  published_provider: string | null;
  /** Publish verification strategy recorded by env.published. */
  published_strategy: string | null;
  /** Duration of clean-room publish verification in milliseconds. */
  published_verification_duration_ms: number | null;
  /** Per-stage timings of the latest publish verification replay (ENC-1079). */
  published_verification_stages: BootstrapStageTiming[] | null;
  /** Checkpoint ref recorded by the latest env.published (ENC-1080); null for legacy publishes. */
  published_checkpoint_ref: string | null;
  /** Source checkpoint the published checkpoint was forked from (ENC-1080). */
  published_checkpoint_source_ref: string | null;
  /** SHA-256 hex digest of the published checkpoint (ENC-1080). */
  published_checkpoint_sha256: string | null;
  /** Checkpoint revision recorded by the latest env.published (ENC-1080). */
  published_checkpoint_revision: number | null;
  /** Last publish verification failure (cleared when a subsequent publish or script update occurs). */
  last_publish_error: EnvironmentPublishError | null;
  /** Why the latest publish has no checkpoint (ENC-1093, CAC-111): capture failed, capture is turned off, or the provider cannot capture checkpoints. Null when that publish captured a checkpoint; legacy publishes predate the record and also read null. */
  last_checkpoint_error: EnvironmentCheckpointError | null;
  /** In-flight publish verification metadata (non-null while status is "publishing"). */
  publishing: EnvironmentPublishingInfo | null;
  /** Every recorded script revision, oldest first. */
  script_history: EnvScriptVersion[];
  /** Vault secret names bound to this environment by env.secret_bound events (names only, sorted). */
  vault_secrets: string[];
  /**
   * Every vault secret name present on the daemon (CAC_VAULT_ prefix),
   * attached by the daemon at read time; the fold leaves it empty. Names
   * only, so the dashboard can offer bind choices.
   */
  vault_secret_names: string[];
  /** Session id of the most recent setup session for this environment. */
  setup_session_id: string | null;
  /**
   * True when this view is an operator-curated environment projected to
   * another tenant (ENC-806 read/run fallback). Own environments carry
   * false. Additive v1 field; clients ignore unknown fields.
   */
  curated: boolean;
  /** Friendly name for a curated environment; null for own environments. */
  display_name: string | null;
  /** Environment description for curated environments (CAC-94); null for own environments. */
  description: string | null;
  /** Tenant that owns and publishes this environment (the acting tenant for own environments). */
  owner_tenant_id: string;
  /** GitHub repo slug ("owner/name") cloned into sessions of this environment (ENC-1013); null when unbound. Registry metadata seeded from the environments row. */
  repo: string | null;
  archived: boolean;
  archived_at: string | null;
  created_at: string;
  /** Timestamp of the newest env.* event (null if none yet). */
  updated_at: string | null;
}

/**
 * Window basis for a usage period: which stored timestamp selects the
 * records in [from, to). `started_at` is the ENC-810 / current-period
 * basis; `stopped_at` (settlement date) is the ENC-1143 trailing basis.
 */
export type UsageWindowBasis = "started_at" | "stopped_at";

/** One rate card's metered portion on the admin tenants wire (ENC-1143). */
export interface AdminRateCardUsageRow {
  rate_card_version: string;
  currency: string;
  sessions: number;
  active_minutes: number;
  cost_micros: number;
}

/**
 * One period's usage summary on the admin tenants wire (ENC-1140,
 * split ENC-1143). The base fields (sessions, minutes, active_minutes,
 * cost_micros) are the metered group alone: records carrying activeMs.
 * Legacy pre-metering records (no activeMs) report only in the
 * legacy_* fields, at wall-clock minutes and settled cost.
 */
export interface AdminUsageSummary {
  /** Metered session-kind records. */
  sessions: number;
  /** Wall-clock lifetime minutes of the metered records. */
  minutes: number;
  /** Active minutes of the metered records; legacy records contribute 0. */
  active_minutes: number;
  /** Settled cost of the metered records; legacy records contribute 0. */
  cost_micros: number;
  currency: string;
  /** Legacy pre-metering session-kind records (no activeMs). */
  legacy_sessions: number;
  /** Wall-clock minutes of the legacy records. */
  legacy_minutes: number;
  /** Settled cost of the legacy records, as cited when they settled. */
  legacy_cost_micros: number;
  /** Metered records by cited rate-card version; sums to the base fields. */
  by_rate_card: AdminRateCardUsageRow[];
  /** Which timestamp selected this period: started_at (current) or stopped_at (trailing). */
  window_basis: UsageWindowBasis;
}

/**
 * Cross-tenant totals for the current period on the admin tenants wire
 * (ENC-1140; legacy split ENC-1143). Base session/minute/cost fields
 * are the metered group summed across tenants. Minutes and cost are
 * null when tenants disagree on currency.
 */
export interface AdminTenantTotals {
  events: number;
  payload_bytes: number;
  sessions: number;
  minutes: number | null;
  active_minutes: number | null;
  cost_micros: number | null;
  legacy_sessions: number;
  legacy_minutes: number | null;
  legacy_cost_micros: number | null;
  currency: string | null;
}
