// Session checkpoint capture, git metadata probe, read-back verification,
// and indexed SQLite storage (CAC-116).
//
// Single owner of session checkpoint metadata and the 30-day expiry rule.
// Environment publish checkpoints stay in their own registry/event tables:
// those are golden templates, while session checkpoints are expiring
// snapshots of live session workspaces.

import type { DatabaseSync } from "node:sqlite";
import { shq } from "./agent.js";
import { outboxExcludePathspec } from "./artifact-outbox.js";
import type { ExecChannel } from "./channel.js";
import { createGitCaptureBudget, isValidBaselineSha } from "./git-capture.js";
import type { ComputeProvider } from "./providers/index.js";
import { isValidHeadBranch } from "./repo-binding.js";

/** Fixed retention window for every session checkpoint: 30 days. */
export const SESSION_CHECKPOINT_TTL_MS = 30 * 86_400_000;

/** Overall timeout budget for the read-only git metadata probe. */
export const SESSION_GIT_PROBE_TIMEOUT_MS = 10_000;

const GIT = "git --no-pager -c core.fsmonitor=false";

export type SessionCheckpointErrorCode =
  | "provider_unsupported"
  | "capture_failed"
  | "verification_failed";

export class SessionCheckpointError extends Error {
  readonly code: SessionCheckpointErrorCode;

  constructor(code: SessionCheckpointErrorCode, message: string, opts?: ErrorOptions) {
    super(message, opts);
    this.name = "SessionCheckpointError";
    this.code = code;
  }
}

/** Persisted metadata record for one verified session checkpoint. */
export interface SessionCheckpointRecord {
  checkpoint_id: string;
  tenant_id: string;
  session_id: string;
  source_ref: string;
  title: string | null;
  environment: string | null;
  env_revision: number | null;
  repo: string | null;
  branch: string | null;
  head_commit: string | null;
  /** Informational badge only; never gates checkpoint capture. */
  dirty_at_capture: boolean;
  taken_at: string;
  last_activity_at: string | null;
  /** Always taken_at + SESSION_CHECKPOINT_TTL_MS. */
  expires_at: string;
}

/** Insert input. `expires_at` is intentionally omitted so the store owns it. */
export interface NewSessionCheckpointInput {
  checkpoint_id: string;
  tenant_id: string;
  session_id: string;
  source_ref: string;
  title: string | null;
  environment: string | null;
  env_revision: number | null;
  repo: string | null;
  branch: string | null;
  head_commit: string | null;
  dirty_at_capture: boolean;
  taken_at: string | number | Date;
  last_activity_at: string | null;
}

export interface SessionGitMetadata {
  branch: string | null;
  head_commit: string | null;
  dirty_at_capture: boolean;
}

export interface SessionCheckpointQuery {
  tenantId: string;
  environment?: string;
  /** Omit to include all branches; pass string for a named branch; pass null for detached/non-git checkpoints. */
  branch?: string | null;
  /** Defaults to false (excludes checkpoints where expires_at <= now). */
  includeExpired?: boolean;
  /** Reference time for expiry filtering (defaults to Date.now()). */
  now?: string | number | Date;
}

export interface SessionCheckpointBranchGroup {
  branch: string | null;
  checkpoints: SessionCheckpointRecord[];
}

export type CheckpointCapableProvider = Pick<
  ComputeProvider,
  "name" | "createCheckpoint" | "listCheckpoints"
>;

export interface CaptureSessionCheckpointArgs {
  store: SessionCheckpointStore;
  provider: CheckpointCapableProvider;
  channel?: ExecChannel;
  tenant_id: string;
  session_id: string;
  source_ref: string;
  title: string | null;
  environment: string | null;
  env_revision: number | null;
  repo: string | null;
  last_activity_at: string | null;
  comment?: string;
  now?: () => string | number | Date;
  gitProbeTimeoutMs?: number;
}

interface SessionCheckpointRow {
  checkpoint_id: string;
  tenant_id: string;
  session_id: string;
  source_ref: string;
  title: string | null;
  environment: string | null;
  env_revision: number | null;
  repo: string | null;
  branch: string | null;
  head_commit: string | null;
  dirty_at_capture: number;
  taken_at: string;
  last_activity_at: string | null;
  expires_at: string;
}

const SELECT_COLUMNS = `
  checkpoint_id,
  tenant_id,
  session_id,
  source_ref,
  title,
  environment,
  env_revision,
  repo,
  branch,
  head_commit,
  dirty_at_capture,
  taken_at,
  last_activity_at,
  expires_at
`;

function toEpochMs(value: string | number | Date, label: string): number {
  let ms: number;
  if (typeof value === "number") {
    ms = value;
  } else if (value instanceof Date) {
    ms = value.getTime();
  } else {
    ms = Date.parse(value);
  }
  if (!Number.isFinite(ms)) {
    throw new Error(`${label} must be a valid timestamp`);
  }
  return ms;
}

function toCanonicalIso(value: string | number | Date, label: string): string {
  return new Date(toEpochMs(value, label)).toISOString();
}

function assertNonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return trimmed;
}

function rowToRecord(row: SessionCheckpointRow): SessionCheckpointRecord {
  return {
    checkpoint_id: row.checkpoint_id,
    tenant_id: row.tenant_id,
    session_id: row.session_id,
    source_ref: row.source_ref,
    title: row.title,
    environment: row.environment,
    env_revision: row.env_revision,
    repo: row.repo,
    branch: row.branch,
    head_commit: row.head_commit,
    dirty_at_capture: row.dirty_at_capture !== 0,
    taken_at: row.taken_at,
    last_activity_at: row.last_activity_at,
    expires_at: row.expires_at,
  };
}

/** Single-owner 30-day expiry calculation for session checkpoints. */
export function computeCheckpointExpiresAt(
  takenAt: string | number | Date,
): { taken_at: string; expires_at: string } {
  const ms = toEpochMs(takenAt, "taken_at");
  return {
    taken_at: new Date(ms).toISOString(),
    expires_at: new Date(ms + SESSION_CHECKPOINT_TTL_MS).toISOString(),
  };
}

/** True when `now >= expires_at`. */
export function isCheckpointExpired(
  record: Pick<SessionCheckpointRecord, "expires_at">,
  now: string | number | Date = Date.now(),
): boolean {
  return toEpochMs(record.expires_at, "expires_at") <= toEpochMs(now, "now");
}

/** Create the `session_checkpoints` table and its lookup/expiry indexes. */
export function initSessionCheckpointSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_checkpoints (
      tenant_id        TEXT NOT NULL,
      checkpoint_id    TEXT NOT NULL,
      session_id       TEXT NOT NULL,
      source_ref       TEXT NOT NULL,
      title            TEXT,
      environment      TEXT,
      env_revision     INTEGER,
      repo             TEXT,
      branch           TEXT,
      head_commit      TEXT,
      dirty_at_capture INTEGER NOT NULL DEFAULT 0,
      taken_at         TEXT NOT NULL,
      last_activity_at TEXT,
      expires_at       TEXT NOT NULL,
      PRIMARY KEY (tenant_id, checkpoint_id)
    );
    CREATE INDEX IF NOT EXISTS idx_session_checkpoints_tenant_env_taken
      ON session_checkpoints (tenant_id, environment, taken_at DESC);
    CREATE INDEX IF NOT EXISTS idx_session_checkpoints_tenant_env_branch_taken
      ON session_checkpoints (tenant_id, environment, branch, taken_at DESC);
    CREATE INDEX IF NOT EXISTS idx_session_checkpoints_expires_at
      ON session_checkpoints (expires_at);
  `);
}

export class SessionCheckpointStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    initSessionCheckpointSchema(db);
  }

  insert(input: NewSessionCheckpointInput): SessionCheckpointRecord {
    const tenantId = assertNonEmpty(input.tenant_id, "tenant_id");
    const checkpointId = assertNonEmpty(input.checkpoint_id, "checkpoint_id");
    const sessionId = assertNonEmpty(input.session_id, "session_id");
    const sourceRef = assertNonEmpty(input.source_ref, "source_ref");
    const { taken_at, expires_at } = computeCheckpointExpiresAt(input.taken_at);
    const lastActivityAt =
      input.last_activity_at === null
        ? null
        : toCanonicalIso(input.last_activity_at, "last_activity_at");

    this.db
      .prepare(
        `INSERT INTO session_checkpoints (
          tenant_id,
          checkpoint_id,
          session_id,
          source_ref,
          title,
          environment,
          env_revision,
          repo,
          branch,
          head_commit,
          dirty_at_capture,
          taken_at,
          last_activity_at,
          expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tenantId,
        checkpointId,
        sessionId,
        sourceRef,
        input.title,
        input.environment,
        input.env_revision,
        input.repo,
        input.branch,
        input.head_commit,
        input.dirty_at_capture ? 1 : 0,
        taken_at,
        lastActivityAt,
        expires_at,
      );

    return {
      checkpoint_id: checkpointId,
      tenant_id: tenantId,
      session_id: sessionId,
      source_ref: sourceRef,
      title: input.title,
      environment: input.environment,
      env_revision: input.env_revision,
      repo: input.repo,
      branch: input.branch,
      head_commit: input.head_commit,
      dirty_at_capture: input.dirty_at_capture,
      taken_at,
      last_activity_at: lastActivityAt,
      expires_at,
    };
  }

  get(tenantId: string, checkpointId: string): SessionCheckpointRecord | null {
    const row = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM session_checkpoints
         WHERE tenant_id = ? AND checkpoint_id = ?`,
      )
      .get(tenantId, checkpointId) as SessionCheckpointRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  list(query: SessionCheckpointQuery): SessionCheckpointRecord[] {
    const clauses: string[] = ["tenant_id = ?"];
    const params: (string | number | null)[] = [query.tenantId];

    if (query.environment !== undefined) {
      clauses.push("environment = ?");
      params.push(query.environment);
    }

    if (query.branch !== undefined) {
      if (query.branch === null) {
        clauses.push("branch IS NULL");
      } else {
        clauses.push("branch = ?");
        params.push(query.branch);
      }
    }

    if (!query.includeExpired) {
      clauses.push("expires_at > ?");
      params.push(toCanonicalIso(query.now ?? Date.now(), "now"));
    }

    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM session_checkpoints
         WHERE ${clauses.join(" AND ")}
         ORDER BY taken_at DESC, checkpoint_id DESC`,
      )
      .all(...params) as unknown as SessionCheckpointRow[];

    return rows.map(rowToRecord);
  }

  listGroupedByBranch(
    query: Omit<SessionCheckpointQuery, "branch">,
  ): SessionCheckpointBranchGroup[] {
    const records = this.list(query);
    const groups = new Map<string | null, SessionCheckpointRecord[]>();
    for (const record of records) {
      const existing = groups.get(record.branch);
      if (existing) {
        existing.push(record);
      } else {
        groups.set(record.branch, [record]);
      }
    }
    return Array.from(groups, ([branch, checkpoints]) => ({ branch, checkpoints }));
  }

  listExpired(now: string | number | Date = Date.now()): SessionCheckpointRecord[] {
    const cutoff = toCanonicalIso(now, "now");
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM session_checkpoints
         WHERE expires_at <= ?
         ORDER BY expires_at ASC, checkpoint_id ASC`,
      )
      .all(cutoff) as unknown as SessionCheckpointRow[];
    return rows.map(rowToRecord);
  }

  delete(tenantId: string, checkpointId: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM session_checkpoints WHERE tenant_id = ? AND checkpoint_id = ?`)
      .run(tenantId, checkpointId);
    return Number(res.changes) === 1;
  }
}

const EMPTY_GIT_METADATA: SessionGitMetadata = {
  branch: null,
  head_commit: null,
  dirty_at_capture: false,
};

/**
 * Read-only git metadata probe for session checkpoints.
 * Never throws and never mutates the index; probe failures degrade to null/false
 * so metadata inspection can never block checkpoint capture.
 */
export async function probeSessionGitMetadata(
  channel: ExecChannel,
  opts?: { timeoutMs?: number },
): Promise<SessionGitMetadata> {
  const budget = createGitCaptureBudget(channel, opts?.timeoutMs ?? SESSION_GIT_PROBE_TIMEOUT_MS);
  try {
    const inside = await budget.run(`${GIT} rev-parse --is-inside-work-tree`);
    if (inside.exit_code !== 0 || inside.stdout.trim() !== "true") {
      return { ...EMPTY_GIT_METADATA };
    }

    const head = await budget.run(`${GIT} rev-parse HEAD`);
    const headSha = head.stdout.trim();
    const head_commit = head.exit_code === 0 && isValidBaselineSha(headSha) ? headSha : null;

    let branch: string | null = null;
    const abbrev = await budget.run(`${GIT} rev-parse --abbrev-ref HEAD`);
    if (abbrev.exit_code === 0) {
      const raw = abbrev.stdout.trim();
      branch = raw === "HEAD" ? null : isValidHeadBranch(raw) ? raw : null;
    } else {
      const symbolic = await budget.run(`${GIT} symbolic-ref --short HEAD`);
      const raw = symbolic.stdout.trim();
      branch = symbolic.exit_code === 0 && isValidHeadBranch(raw) ? raw : null;
    }

    const status = await budget.run(
      `${GIT} status --porcelain --untracked-files=normal -- . ${shq(outboxExcludePathspec())}`,
    );
    const dirty_at_capture = status.exit_code === 0 && status.stdout.trim().length > 0;

    return { branch, head_commit, dirty_at_capture };
  } catch {
    return { ...EMPTY_GIT_METADATA };
  } finally {
    budget.close();
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Capture a live session checkpoint, verify it appears in the provider listing,
 * and persist its metadata record ONLY after verification succeeds.
 */
export async function captureSessionCheckpoint(
  args: CaptureSessionCheckpointArgs,
): Promise<SessionCheckpointRecord> {
  const { provider, store } = args;
  if (
    typeof provider.createCheckpoint !== "function" ||
    typeof provider.listCheckpoints !== "function"
  ) {
    throw new SessionCheckpointError(
      "provider_unsupported",
      `provider ${provider.name} does not support session checkpoints`,
    );
  }

  const git = args.channel
    ? await probeSessionGitMetadata(args.channel, { timeoutMs: args.gitProbeTimeoutMs })
    : { ...EMPTY_GIT_METADATA };

  const comment =
    args.comment ??
    `session=${args.session_id} env=${args.environment ?? "none"}${git.branch ? ` branch=${git.branch}` : ""}`;

  let checkpointId: string;
  try {
    const captured = await provider.createCheckpoint(args.source_ref, { comment });
    checkpointId =
      typeof captured.checkpoint_id === "string" ? captured.checkpoint_id.trim() : "";
  } catch (err) {
    throw new SessionCheckpointError(
      "capture_failed",
      `checkpoint capture failed for ${args.source_ref}: ${errorMessage(err)}`,
      { cause: err },
    );
  }

  if (!checkpointId) {
    throw new SessionCheckpointError(
      "capture_failed",
      `provider ${provider.name} returned an empty checkpoint id for ${args.source_ref}`,
    );
  }

  let listed: string[];
  try {
    listed = await provider.listCheckpoints(args.source_ref);
  } catch (err) {
    throw new SessionCheckpointError(
      "verification_failed",
      `checkpoint read-back failed for ${args.source_ref}: ${errorMessage(err)}`,
      { cause: err },
    );
  }

  if (!listed.includes(checkpointId)) {
    throw new SessionCheckpointError(
      "verification_failed",
      `checkpoint ${checkpointId} missing from provider list for ${args.source_ref}`,
    );
  }

  return store.insert({
    checkpoint_id: checkpointId,
    tenant_id: args.tenant_id,
    session_id: args.session_id,
    source_ref: args.source_ref,
    title: args.title,
    environment: args.environment,
    env_revision: args.env_revision,
    repo: args.repo,
    branch: git.branch,
    head_commit: git.head_commit,
    dirty_at_capture: git.dirty_at_capture,
    taken_at: (args.now ?? (() => new Date()))(),
    last_activity_at: args.last_activity_at,
  });
}
