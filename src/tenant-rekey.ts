// One-shot tenant re-key (ENC-802): rewrite every tenant_id row from an
// old tenant name to a new one, directly on the SQLite files.
//
// The daemon must be stopped while this runs (see README, "Re-keying the
// tenant id"). The CLI checks that events.db exists before calling in,
// and this module never constructs an EventStore on a possibly missing
// file. Tenant-bearing tables are discovered from the live schema and
// asserted to match the expected set exactly, so an unexpected table is
// a refusal rather than a silent rewrite (or a silent miss).
//
// Dry runs open the databases read-only and move no rows (SQLite sidecar
// files such as -shm may still appear). Real runs BEGIN IMMEDIATE on
// both databases before updating either one, take their counts inside
// those transactions, commit both at the end, and roll both back on any
// update-phase failure. They refuse on an empty source tenant, any rows
// already present under the target tenant, an existing target workspace
// directory, or a schema mismatch, and verify afterwards that zero rows
// remain under the source tenant.
//
// Contract exception (ENC-802): AGENTS.md "One-shot tenant re-key
// exception" names this tool as the one exception to the append-only
// events rule. The events table is rewritten only in the explicit
// rewriteEventsTenantId step, not in the generic per-table loop.
// Only tenant_id changes on existing rows; payloads, sequence
// numbers, timestamps, and row order stay unchanged, and folds are
// invariant under the rewrite.

import { existsSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { TENANTS_SEGMENT, tenantWorkspaceDir } from "./providers/local.js";

export class RekeyError extends Error {
  /** Partial report, attached when a failure happens after commit. */
  report?: RekeyReport;

  constructor(message: string, report?: RekeyReport) {
    super(message);
    this.name = "RekeyError";
    if (report !== undefined) this.report = report;
  }
}

/** Tables events.db must carry (each with a tenant_id column) today. */
const EXPECTED_EVENTS_TABLES = [
  "environments",
  "sessions",
  "events",
  "session_vault_credentials",
  "mcp_tokens",
  "github_installations",
  "github_oauth_states",
  "github_oauth_connections",
  "github_installation_repositories",
  "metering_records",
  "wake_records",
  "session_checkpoints",
] as const;

/** Tables broker.db must carry (each with a tenant_id column) today. */
const EXPECTED_BROKER_TABLES = ["queue", "dlq"] as const;

export interface RekeyOptions {
  eventsDbPath: string;
  /** Local broker DB; absent files are skipped (production uses Cloudflare). */
  brokerDbPath?: string;
  from: string;
  to: string;
  dryRun: boolean;
  /**
   * Workspaces root (<dataDir>/workspaces). Local-provider session dirs
   * live under tenants/<tenant_id>/sessions/<session_id>/, so a present
   * tenants/<from> directory is renamed to tenants/<to> and stored
   * session paths are rewritten along with it.
   */
  workspacesDir?: string;
}

export interface RekeyReport {
  from: string;
  to: string;
  dryRun: boolean;
  /** Per-table rows moved (or, on a dry run, rows that would move). */
  events: Record<string, number>;
  /** Null when no local broker DB was present. */
  broker: Record<string, number> | null;
  /**
   * Total rows moved (rows that would move on a dry run; rows already
   * under the target tenant on a resumed run).
   */
  totalRows: number;
  /** True when this run only completed the workspace rename of a committed move. */
  resumed: boolean;
  workspaces: {
    /** tenants/<from> directory. */
    dir: string;
    present: boolean;
    moved: boolean;
    /** True when the rename completed a previously committed move. */
    resumed: boolean;
    /** Session rows whose stored workspace path was rewritten by this run. */
    pathsUpdated: number;
  } | null;
  postChecks: {
    /** Null on a dry run (nothing moved yet). */
    zeroRowsRemainUnderFrom: boolean | null;
    targetCountsMatch: boolean | null;
    /** Null on a dry run. True when no row under the target still points at the source tenant segment. */
    noStaleTenantPaths: boolean | null;
    integrityOk: boolean;
  };
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new RekeyError(`unsafe table name in schema: ${JSON.stringify(name)}`);
  }
  return `"${name}"`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function validateTenantId(label: "source" | "target", value: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RekeyError(`${label} tenant id must be a non-empty string`);
  }
  if (value !== value.trim()) {
    throw new RekeyError(`${label} tenant id must not have surrounding whitespace: ${JSON.stringify(value)}`);
  }
  // eslint-disable-next-line no-control-regex -- rejecting control characters in tenant ids is the point
  if (/[\u0000-\u001F\u007F]/.test(value)) {
    throw new RekeyError(`${label} tenant id must not contain control characters: ${JSON.stringify(value)}`);
  }
  if (Buffer.byteLength(value, "utf8") > 255) {
    throw new RekeyError(`${label} tenant id must be at most 255 bytes: ${JSON.stringify(value)}`);
  }
  if (
    value.includes("/") ||
    value.includes("\\") ||
    value === "." ||
    value === ".."
  ) {
    throw new RekeyError(
      `${label} tenant id must not contain path separators or be "." or "..": ${JSON.stringify(value)}`,
    );
  }
}

function openDb(label: "events" | "broker", path: string, readOnly: boolean): DatabaseSync {
  try {
    const db = readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
    db.exec("PRAGMA busy_timeout = 5000;");
    return db;
  } catch (err) {
    throw new RekeyError(
      `failed to open ${label} database at ${path} (${readOnly ? "read-only" : "read/write"}): ${errorMessage(err)}`,
    );
  }
}

/** Tables carrying a tenant_id column, discovered from the live schema. */
function discoverTenantTables(db: DatabaseSync): string[] {
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all() as unknown as { name: string }[];
  const out: string[] = [];
  for (const { name } of tables) {
    const cols = db.prepare(`PRAGMA table_info(${quoteIdent(name)})`).all() as unknown as { name: string }[];
    if (cols.some((c) => c.name === "tenant_id")) out.push(name);
  }
  return out;
}

function assertExactTenantTables(
  label: "events" | "broker",
  path: string,
  discovered: string[],
  expected: readonly string[],
): void {
  const missing = expected.filter((table) => !discovered.includes(table));
  const extra = discovered.filter((table) => !expected.includes(table));
  if (missing.length > 0 || extra.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`missing: ${missing.join(", ")}`);
    if (extra.length > 0) parts.push(`unexpected: ${extra.join(", ")}`);
    throw new RekeyError(
      `${label} database at ${path} has an unexpected tenant-table set (${parts.join("; ")}; found tenant tables: ${discovered.join(", ") || "none"}); refusing to guess at this schema`,
    );
  }
}

function countFor(
  label: "events" | "broker",
  path: string,
  db: DatabaseSync,
  table: string,
  tenant: string,
): number {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)} WHERE tenant_id = ?`).get(tenant) as {
      n: number;
    };
    return Number(row.n);
  } catch (err) {
    if (err instanceof RekeyError) throw err;
    throw new RekeyError(
      `failed to count ${label}.${table} rows for tenant ${JSON.stringify(tenant)} in database at ${path}: ${errorMessage(err)}`,
    );
  }
}

function checkIntegrity(label: "events" | "broker", path: string, db: DatabaseSync): boolean {
  try {
    const rows = db.prepare(`PRAGMA integrity_check`).all() as unknown as Record<string, unknown>[];
    return rows.length > 0 && rows.every((r) => Object.values(r)[0] === "ok");
  } catch (err) {
    if (err instanceof RekeyError) throw err;
    throw new RekeyError(`failed integrity_check on ${label} database at ${path}: ${errorMessage(err)}`);
  }
}

interface DbPlan {
  label: "events" | "broker";
  path: string;
  db: DatabaseSync;
  tables: string[];
  fromCounts: Record<string, number>;
  toCounts: Record<string, number>;
  /** Counts taken inside the update transactions (or target counts on resume). */
  movedCounts: Record<string, number>;
}

function planDb(
  label: "events" | "broker",
  path: string,
  db: DatabaseSync,
  expected: readonly string[],
  from: string,
  to: string,
): DbPlan {
  let tables: string[];
  try {
    tables = discoverTenantTables(db);
  } catch (err) {
    if (err instanceof RekeyError) throw err;
    throw new RekeyError(
      `failed to discover tenant tables in ${label} database at ${path}: ${errorMessage(err)}`,
    );
  }
  assertExactTenantTables(label, path, tables, expected);
  const fromCounts: Record<string, number> = {};
  const toCounts: Record<string, number> = {};
  for (const table of tables) {
    fromCounts[table] = countFor(label, path, db, table, from);
    toCounts[table] = countFor(label, path, db, table, to);
  }
  return { label, path, db, tables, fromCounts, toCounts, movedCounts: {} };
}

/** `/tenants/<tenant>` for one tenant id, from the shared segment. */
function tenantPathSegment(tenant: string): string {
  return `/${TENANTS_SEGMENT}/${tenant}`;
}

function rewriteTenantPath(value: string | null, from: string, to: string): string | null {
  if (value === null) return value;
  const fromSegment = tenantPathSegment(from);
  const toSegment = tenantPathSegment(to);
  // Middle segments first, then a final segment with no trailing slash.
  let out = value.split(`${fromSegment}/`).join(`${toSegment}/`);
  if (out.endsWith(fromSegment)) out = out.slice(0, -fromSegment.length) + toSegment;
  return out;
}

interface SessionPathRow {
  rowid: number;
  workdir: string | null;
  provider_ref: string | null;
}

function selectSessionPaths(db: DatabaseSync, tenant: string): SessionPathRow[] {
  return db.prepare(`SELECT rowid, workdir, provider_ref FROM sessions WHERE tenant_id = ?`).all(tenant) as unknown as SessionPathRow[];
}

/**
 * Rows under the target tenant whose workdir or provider_ref still
 * contains the source tenant segment, either in the middle of the path
 * (`/tenants/<from>/`) or as the final segment (`/tenants/<from>`).
 */
function countStaleTenantPaths(db: DatabaseSync, path: string, from: string, to: string): number {
  try {
    const segment = tenantPathSegment(from);
    const stale = (value: string | null): boolean =>
      value !== null && (value.includes(`${segment}/`) || value.endsWith(segment));
    return selectSessionPaths(db, to).filter((row) => stale(row.workdir) || stale(row.provider_ref)).length;
  } catch (err) {
    if (err instanceof RekeyError) throw err;
    throw new RekeyError(
      `failed to count stale tenant paths in events database at ${path}: ${errorMessage(err)}`,
    );
  }
}

/**
 * Rewrite the tenant segment in stored session paths. Runs regardless
 * of whether the workspace directory exists on disk: stored paths must
 * name the new tenant even when tenants/<from> is already gone.
 * Runs inside the events transaction on rows already under `to`.
 * Returns the number of session rows actually changed.
 */
function rewriteSessionPaths(db: DatabaseSync, from: string, to: string): number {
  const update = db.prepare(`UPDATE sessions SET workdir = ?, provider_ref = ? WHERE rowid = ?`);
  let pathsUpdated = 0;
  for (const row of selectSessionPaths(db, to)) {
    const workdir = rewriteTenantPath(row.workdir, from, to);
    const providerRef = rewriteTenantPath(row.provider_ref, from, to);
    if (workdir === row.workdir && providerRef === row.provider_ref) continue;
    update.run(workdir, providerRef, row.rowid);
    pathsUpdated++;
  }
  return pathsUpdated;
}

// Contract exception: AGENTS.md "One-shot tenant re-key exception"
// (ENC-802) names this step as the single place events rows are
// rewritten in place. This is a one-shot operator tenant move: only
// tenant_id changes; payloads, sequence numbers, timestamps, and row
// order stay untouched, so folds under the new tenant match the old.
// Backup and dry-run first are procedural preconditions. An empty
// target tenant and the count check below are enforced by this tool.
function rewriteEventsTenantId(db: DatabaseSync, from: string, to: string, expectedCount: number): void {
  const res = db.prepare(`UPDATE ${quoteIdent("events")} SET tenant_id = ? WHERE tenant_id = ?`).run(to, from);
  if (Number(res.changes) !== expectedCount) {
    throw new RekeyError(
      `events.events: expected to move ${expectedCount} rows, moved ${Number(res.changes)}; rolling back both databases`,
    );
  }
}

/**
 * Apply the row updates holding BEGIN IMMEDIATE on every plan database
 * before updating any of them. Counts are taken again inside the
 * transactions and used as the expected move counts. Any failure rolls
 * back every database that has not yet committed, so an update-phase
 * failure leaves both files unchanged. Returns the pathsUpdated count.
 */
function executePlans(plans: DbPlan[], from: string, to: string): number {
  let pathsUpdated = 0;
  const begun: DbPlan[] = [];
  const committed = new Set<string>();
  try {
    for (const plan of plans) {
      plan.db.exec("BEGIN IMMEDIATE");
      begun.push(plan);
    }
    for (const plan of plans) {
      for (const table of plan.tables) {
        plan.movedCounts[table] = countFor(plan.label, plan.path, plan.db, table, from);
      }
    }
    for (const plan of plans) {
      const genericTables =
        plan.label === "events" ? plan.tables.filter((table) => table !== "events") : plan.tables;
      for (const table of genericTables) {
        const res = plan.db
          .prepare(`UPDATE ${quoteIdent(table)} SET tenant_id = ? WHERE tenant_id = ?`)
          .run(to, from);
        if (Number(res.changes) !== plan.movedCounts[table]) {
          throw new RekeyError(
            `${plan.label}.${table}: expected to move ${plan.movedCounts[table]} rows, moved ${Number(res.changes)}; rolling back both databases`,
          );
        }
      }
      if (plan.label === "events") {
        rewriteEventsTenantId(plan.db, from, to, plan.movedCounts["events"]);
      }
      // Stored local-provider paths embed the tenant segment
      // (workspaces/tenants/<tenant_id>/sessions/...). Rewrite that
      // segment on the session rows moved above so the renamed
      // workspace directory stays reachable.
      if (plan.label === "events" && plan.tables.includes("sessions")) {
        pathsUpdated = rewriteSessionPaths(plan.db, from, to);
      }
    }
    for (const plan of plans) {
      plan.db.exec("COMMIT");
      committed.add(plan.label);
    }
  } catch (err) {
    for (const plan of [...begun].reverse()) {
      if (committed.has(plan.label)) continue;
      try {
        plan.db.exec("ROLLBACK");
      } catch {
        // No transaction was active (failure at BEGIN).
      }
    }
    if (err instanceof RekeyError) throw err;
    throw new RekeyError(
      `re-key update phase failed (uncommitted databases were rolled back): ${errorMessage(err)}`,
    );
  }
  return pathsUpdated;
}

function renameWorkspaceDir(wsDir: string, wsToDir: string, to: string): void {
  try {
    renameSync(wsDir, wsToDir);
  } catch (err) {
    throw new RekeyError(
      `database rows were re-keyed to ${JSON.stringify(to)}, but renaming the workspace directory failed: ${wsDir} -> ${wsToDir} (${errorMessage(err)}); rename it manually with the daemon stopped, or re-run cac-rekey-tenant to resume the rename`,
    );
  }
}

interface PostCheckResults {
  zeroRowsRemainUnderFrom: boolean;
  targetCountsMatch: boolean;
  noStaleTenantPaths: boolean;
  integrityOk: boolean;
}

function runPostChecks(plans: DbPlan[], from: string, to: string): PostCheckResults {
  let zeroRowsRemainUnderFrom = true;
  let targetCountsMatch = true;
  let allIntegrityOk = true;
  for (const plan of plans) {
    for (const table of plan.tables) {
      if (countFor(plan.label, plan.path, plan.db, table, from) !== 0) zeroRowsRemainUnderFrom = false;
      if (countFor(plan.label, plan.path, plan.db, table, to) !== plan.movedCounts[table]) {
        targetCountsMatch = false;
      }
    }
    if (!checkIntegrity(plan.label, plan.path, plan.db)) allIntegrityOk = false;
  }
  const eventsPlan = plans.find((plan) => plan.label === "events");
  const stalePaths =
    eventsPlan !== undefined && eventsPlan.tables.includes("sessions")
      ? countStaleTenantPaths(eventsPlan.db, eventsPlan.path, from, to)
      : 0;
  return {
    zeroRowsRemainUnderFrom,
    targetCountsMatch,
    noStaleTenantPaths: stalePaths === 0,
    integrityOk: allIntegrityOk,
  };
}

function postCheckFailureMessage(checks: PostCheckResults): string {
  return (
    `re-key post-checks failed (zeroRowsRemainUnderFrom=${checks.zeroRowsRemainUnderFrom}, ` +
    `targetCountsMatch=${checks.targetCountsMatch}, noStaleTenantPaths=${checks.noStaleTenantPaths}, ` +
    `integrityOk=${checks.integrityOk}); the databases were already committed, ` +
    `restore from backup and investigate before restarting the daemon`
  );
}

function sumCounts(counts: Record<string, number>): number {
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

function pendingPostChecks(integrityOk: boolean): RekeyReport["postChecks"] {
  return {
    zeroRowsRemainUnderFrom: null,
    targetCountsMatch: null,
    noStaleTenantPaths: null,
    integrityOk,
  };
}

function workspacesReport(
  workspacesDir: string | undefined, from: string, present: boolean,
  moved: boolean, resumed: boolean, pathsUpdated: number,
): RekeyReport["workspaces"] {
  if (workspacesDir === undefined) return null;
  return { dir: tenantWorkspaceDir(workspacesDir, from), present, moved, resumed, pathsUpdated };
}

/** The one RekeyReport construction path for dry, resumed, and real runs. */
function buildReport(from: string, to: string, parts: Omit<RekeyReport, "from" | "to">): RekeyReport {
  return { from, to, ...parts };
}

/**
 * Finish a run whose databases have committed: optionally rename the
 * workspace tree, then run the post-checks. If the rename fails or the
 * process dies here, the databases already name the new tenant while
 * tenants/<from> still exists on disk, and a re-run resumes by
 * completing the rename. Failures carry the partial report.
 */
function finishAfterCommit(args: {
  report: RekeyReport;
  plans: DbPlan[];
  from: string;
  to: string;
  wsDir: string | null;
  wsToDir: string | null;
  doRename: boolean;
}): void {
  const { report, plans, from, to, wsDir, wsToDir, doRename } = args;
  try {
    if (doRename) {
      renameWorkspaceDir(wsDir as string, wsToDir as string, to);
      if (report.workspaces !== null) report.workspaces.moved = true;
    }
    const checks = runPostChecks(plans, from, to);
    report.postChecks = { ...checks };
    if (
      !checks.zeroRowsRemainUnderFrom ||
      !checks.targetCountsMatch ||
      !checks.noStaleTenantPaths ||
      !checks.integrityOk
    ) {
      throw new RekeyError(postCheckFailureMessage(checks));
    }
  } catch (err) {
    if (err instanceof RekeyError) {
      err.report ??= report;
      throw err;
    }
    throw new RekeyError(errorMessage(err), report);
  }
}

/** Open both databases, plan each against the expected schema, and integrity-check them. */
function planDatabases(args: {
  eventsDbPath: string;
  brokerPath: string | null;
  from: string;
  to: string;
  open: (label: "events" | "broker", path: string) => DatabaseSync;
}) {
  const eventsPlan = planDb("events", args.eventsDbPath, args.open("events", args.eventsDbPath), EXPECTED_EVENTS_TABLES, args.from, args.to);
  const brokerPlan =
    args.brokerPath !== null
      ? planDb("broker", args.brokerPath, args.open("broker", args.brokerPath), EXPECTED_BROKER_TABLES, args.from, args.to)
      : null;
  const plans: DbPlan[] = brokerPlan !== null ? [eventsPlan, brokerPlan] : [eventsPlan];

  let preIntegrityOk = true;
  let corruptPlan: DbPlan | null = null;
  for (const plan of plans) {
    if (!checkIntegrity(plan.label, plan.path, plan.db)) {
      preIntegrityOk = false;
      corruptPlan ??= plan;
    }
  }
  if (corruptPlan !== null) {
    throw new RekeyError(
      `${corruptPlan.label} database failed PRAGMA integrity_check: ${corruptPlan.path}; refusing to re-key a corrupt database`,
    );
  }

  return {
    plans,
    eventsPlan,
    brokerPlan,
    preIntegrityOk,
    totalFrom: plans.reduce((sum, p) => sum + sumCounts(p.fromCounts), 0),
    totalTo: plans.reduce((sum, p) => sum + sumCounts(p.toCounts), 0),
  };
}

interface RekeyContext {
  opts: RekeyOptions;
  planned: ReturnType<typeof planDatabases>;
  wsDir: string | null;
  wsToDir: string | null;
  wsPresent: boolean;
  wsToPresent: boolean;
}

/**
 * Resume detection and rename. A previous run committed both databases
 * but did not rename the workspace tree: the rows already sit under
 * the target (and stored paths were rewritten inside those
 * transactions), so only the rename remains. Returns the report, or
 * null when this is a fresh run. An empty source with no resume state
 * refuses here, before any other phase.
 */
function completeResumeIfNeeded(ctx: RekeyContext): RekeyReport | null {
  const { opts, planned, wsDir, wsToDir, wsPresent, wsToPresent } = ctx;
  const { eventsPlan, brokerPlan, plans, preIntegrityOk, totalFrom, totalTo } = planned;
  const canResume =
    totalFrom === 0 &&
    totalTo > 0 &&
    wsPresent &&
    !wsToPresent &&
    opts.workspacesDir !== undefined;
  if (totalFrom === 0 && !canResume) {
    throw new RekeyError(
      `tenant ${JSON.stringify(opts.from)} has no rows in any table; nothing to re-key (wrong names, or already re-keyed)`,
    );
  }
  if (!canResume) return null;

  eventsPlan.movedCounts = { ...eventsPlan.toCounts };
  if (brokerPlan !== null) brokerPlan.movedCounts = { ...brokerPlan.toCounts };
  const report = buildReport(opts.from, opts.to, {
    dryRun: opts.dryRun,
    events: { ...eventsPlan.toCounts },
    broker: brokerPlan !== null ? { ...brokerPlan.toCounts } : null,
    totalRows: totalTo,
    resumed: true,
    workspaces: workspacesReport(opts.workspacesDir, opts.from, wsPresent, false, true, 0),
    postChecks: pendingPostChecks(preIntegrityOk),
  });
  if (opts.dryRun) return report;
  finishAfterCommit({ report, plans, from: opts.from, to: opts.to, wsDir, wsToDir, doRename: true });
  return report;
}

/** Collision and dry-run refusals, then the real move and its finish. */
function executeAndFinish(ctx: RekeyContext): RekeyReport {
  const resumed = completeResumeIfNeeded(ctx);
  if (resumed !== null) return resumed;

  const { opts, planned, wsDir, wsToDir, wsPresent } = ctx;
  const { eventsPlan, brokerPlan, plans, preIntegrityOk, totalFrom } = planned;

  const collisions = plans.flatMap((p) =>
    Object.entries(p.toCounts)
      .filter(([, n]) => n > 0)
      .map(([table, n]) => `${p.label}.${table}=${n}`),
  );
  if (collisions.length > 0) {
    throw new RekeyError(
      `target tenant ${JSON.stringify(opts.to)} already has rows (${collisions.join(", ")}); refusing to merge tenants`,
    );
  }

  if (opts.dryRun) {
    return buildReport(opts.from, opts.to, {
      dryRun: true,
      events: { ...eventsPlan.fromCounts },
      broker: brokerPlan !== null ? { ...brokerPlan.fromCounts } : null,
      totalRows: totalFrom,
      resumed: false,
      workspaces: workspacesReport(opts.workspacesDir, opts.from, wsPresent, false, false, 0),
      postChecks: pendingPostChecks(preIntegrityOk),
    });
  }

  const pathsUpdated = executePlans(plans, opts.from, opts.to);
  const movedEvents = { ...eventsPlan.movedCounts };
  const movedBroker = brokerPlan !== null ? { ...brokerPlan.movedCounts } : null;
  const totalRows = sumCounts(movedEvents) + (movedBroker !== null ? sumCounts(movedBroker) : 0);
  const report = buildReport(opts.from, opts.to, {
    dryRun: false,
    events: movedEvents,
    broker: movedBroker,
    totalRows,
    resumed: false,
    workspaces: workspacesReport(opts.workspacesDir, opts.from, wsPresent, false, false, pathsUpdated),
    postChecks: pendingPostChecks(preIntegrityOk),
  });
  finishAfterCommit({ report, plans, from: opts.from, to: opts.to, wsDir, wsToDir, doRename: wsPresent && wsDir !== null && wsToDir !== null });
  return report;
}

/**
 * Rewrite tenant_id `from` to `to` on every tenant-bearing table in the
 * events DB (and the local broker DB when present). Throws RekeyError
 * for every refusal, including wrapped SQLite failures (with the
 * database label and path as context); a real run that fails during the
 * update phase rolls both database files back before the error
 * propagates. Failures after commit (workspace rename, post-checks)
 * carry the partial report on the thrown error.
 *
 * If a previous run committed the databases but died before renaming
 * the workspace directory, a re-run resumes: zero rows under `from`,
 * rows already under `to`, and tenants/<from> still present while
 * tenants/<to> is absent means the rename alone remains to be done.
 */
export function rekeyTenant(opts: RekeyOptions): RekeyReport {
  validateTenantId("source", opts.from);
  validateTenantId("target", opts.to);
  if (opts.from === opts.to) {
    throw new RekeyError(`source and target tenant are identical (${JSON.stringify(opts.from)}); nothing to do`);
  }
  if (!existsSync(opts.eventsDbPath)) {
    throw new RekeyError(`events database not found: ${opts.eventsDbPath}`);
  }

  const brokerPath =
    opts.brokerDbPath !== undefined && existsSync(opts.brokerDbPath) ? opts.brokerDbPath : null;

  const wsDir = opts.workspacesDir !== undefined ? tenantWorkspaceDir(opts.workspacesDir, opts.from) : null;
  const wsToDir = opts.workspacesDir !== undefined ? tenantWorkspaceDir(opts.workspacesDir, opts.to) : null;
  const wsPresent = wsDir !== null && existsSync(wsDir);
  const wsToPresent = wsToDir !== null && existsSync(wsToDir);
  if (wsPresent && wsToPresent) {
    throw new RekeyError(
      `target workspace directory already exists: ${wsToDir} (source: ${wsDir}); refusing to merge tenant workspaces`,
    );
  }

  const opened: DatabaseSync[] = [];
  const open = (label: "events" | "broker", path: string): DatabaseSync => {
    const db = openDb(label, path, opts.dryRun);
    opened.push(db);
    return db;
  };

  try {
    const planned = planDatabases({
      eventsDbPath: opts.eventsDbPath,
      brokerPath,
      from: opts.from,
      to: opts.to,
      open,
    });
    return executeAndFinish({ opts, planned, wsDir, wsToDir, wsPresent, wsToPresent });
  } finally {
    for (const db of opened) {
      try {
        db.close();
      } catch {
        // Already closed by a failure path above.
      }
    }
  }
}
