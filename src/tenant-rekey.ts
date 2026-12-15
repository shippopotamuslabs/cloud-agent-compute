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

import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
  "wake_records",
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

/**
 * Rows under the target tenant whose workdir or provider_ref still
 * contains the source tenant segment, either in the middle of the path
 * (`/tenants/<from>/`) or as the final segment (`/tenants/<from>`).
 */
function countStaleTenantPaths(db: DatabaseSync, path: string, from: string, to: string): number {
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM sessions
         WHERE tenant_id = ?
           AND (instr(workdir, '/tenants/' || ? || '/') > 0
                OR instr(provider_ref, '/tenants/' || ? || '/') > 0
                OR (workdir IS NOT NULL AND substr(workdir, -length('/tenants/' || ?)) = '/tenants/' || ?)
                OR (provider_ref IS NOT NULL AND substr(provider_ref, -length('/tenants/' || ?)) = '/tenants/' || ?))`,
      )
      .get(to, from, from, from, from, from, from) as { n: number };
    return Number(row.n);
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
 * Returns the number of session rows rewritten.
 */
function rewriteSessionPaths(db: DatabaseSync, path: string, from: string, to: string): number {
  const pathsUpdated = countStaleTenantPaths(db, path, from, to);
  db.prepare(
    `UPDATE sessions
     SET workdir = replace(workdir, '/tenants/' || ? || '/', '/tenants/' || ? || '/'),
         provider_ref = replace(provider_ref, '/tenants/' || ? || '/', '/tenants/' || ? || '/')
     WHERE tenant_id = ?
       AND (instr(workdir, '/tenants/' || ? || '/') > 0
            OR instr(provider_ref, '/tenants/' || ? || '/') > 0)`,
  ).run(from, to, from, to, to, from, from);
  // Paths ending exactly in /tenants/<from> have no trailing slash for
  // the replace above, so rewrite that final segment in a second update.
  db.prepare(
    `UPDATE sessions
     SET workdir = CASE
           WHEN workdir IS NOT NULL AND substr(workdir, -length('/tenants/' || ?)) = '/tenants/' || ?
           THEN substr(workdir, 1, length(workdir) - length('/tenants/' || ?)) || '/tenants/' || ?
           ELSE workdir END,
         provider_ref = CASE
           WHEN provider_ref IS NOT NULL AND substr(provider_ref, -length('/tenants/' || ?)) = '/tenants/' || ?
           THEN substr(provider_ref, 1, length(provider_ref) - length('/tenants/' || ?)) || '/tenants/' || ?
           ELSE provider_ref END
     WHERE tenant_id = ?
       AND ((workdir IS NOT NULL AND substr(workdir, -length('/tenants/' || ?)) = '/tenants/' || ?)
            OR (provider_ref IS NOT NULL AND substr(provider_ref, -length('/tenants/' || ?)) = '/tenants/' || ?))`,
  ).run(from, from, from, to, from, from, from, to, to, from, from, from, from);
  return pathsUpdated;
}

/**
 * Apply the row updates holding BEGIN IMMEDIATE on every plan database
 * before updating any of them. Counts are taken again inside the
 * transactions and used as the expected move counts. Any failure rolls
 * back every database that has not yet committed, so an update-phase
 * failure leaves both files unchanged. Returns the pathsUpdated count.
 */
function executePlans(plans: DbPlan[], eventsPlan: DbPlan, from: string, to: string): number {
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
      for (const table of plan.tables) {
        const res = plan.db
          .prepare(`UPDATE ${quoteIdent(table)} SET tenant_id = ? WHERE tenant_id = ?`)
          .run(to, from);
        if (Number(res.changes) !== plan.movedCounts[table]) {
          throw new RekeyError(
            `${plan.label}.${table}: expected to move ${plan.movedCounts[table]} rows, moved ${Number(res.changes)}; rolling back both databases`,
          );
        }
      }
      // Stored local-provider paths embed the tenant segment
      // (workspaces/tenants/<tenant_id>/sessions/...). Rewrite that
      // segment on the session rows moved above so the renamed
      // workspace directory stays reachable.
      if (plan === eventsPlan && plan.tables.includes("sessions")) {
        pathsUpdated = rewriteSessionPaths(plan.db, plan.path, from, to);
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

function runPostChecks(plans: DbPlan[], eventsPlan: DbPlan, from: string, to: string): PostCheckResults {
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
  const stalePaths = eventsPlan.tables.includes("sessions")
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

  const wsDir = opts.workspacesDir !== undefined ? join(opts.workspacesDir, "tenants", opts.from) : null;
  const wsToDir = opts.workspacesDir !== undefined ? join(opts.workspacesDir, "tenants", opts.to) : null;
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
    const eventsPlan = planDb(
      "events",
      opts.eventsDbPath,
      open("events", opts.eventsDbPath),
      EXPECTED_EVENTS_TABLES,
      opts.from,
      opts.to,
    );
    const brokerPlan =
      brokerPath !== null
        ? planDb("broker", brokerPath, open("broker", brokerPath), EXPECTED_BROKER_TABLES, opts.from, opts.to)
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

    const totalFrom = plans.reduce((sum, p) => sum + sumCounts(p.fromCounts), 0);
    const totalTo = plans.reduce((sum, p) => sum + sumCounts(p.toCounts), 0);

    const makeWorkspaces = (moved: boolean, resumed: boolean, pathsUpdated: number): RekeyReport["workspaces"] =>
      opts.workspacesDir === undefined
        ? null
        : {
            dir: join(opts.workspacesDir, "tenants", opts.from),
            present: wsPresent,
            moved,
            resumed,
            pathsUpdated,
          };

    // Resume path: a previous run committed both databases but did not
    // rename the workspace tree. The rows already sit under the target
    // (and stored paths were rewritten inside those transactions), so
    // only the rename remains. moved:false for the rows, with resumed
    // marking that this run completed the rename.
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

    if (canResume) {
      eventsPlan.movedCounts = { ...eventsPlan.toCounts };
      if (brokerPlan !== null) brokerPlan.movedCounts = { ...brokerPlan.toCounts };
      const report: RekeyReport = {
        from: opts.from,
        to: opts.to,
        dryRun: opts.dryRun,
        events: { ...eventsPlan.toCounts },
        broker: brokerPlan !== null ? { ...brokerPlan.toCounts } : null,
        totalRows: totalTo,
        resumed: true,
        workspaces: makeWorkspaces(false, true, 0),
        postChecks: {
          zeroRowsRemainUnderFrom: null,
          targetCountsMatch: null,
          noStaleTenantPaths: null,
          integrityOk: preIntegrityOk,
        },
      };
      if (opts.dryRun) return report;
      try {
        renameWorkspaceDir(wsDir as string, wsToDir as string, opts.to);
        if (report.workspaces !== null) report.workspaces.moved = true;
        const checks = runPostChecks(plans, eventsPlan, opts.from, opts.to);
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
      return report;
    }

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
      return {
        from: opts.from,
        to: opts.to,
        dryRun: true,
        events: { ...eventsPlan.fromCounts },
        broker: brokerPlan !== null ? { ...brokerPlan.fromCounts } : null,
        totalRows: totalFrom,
        resumed: false,
        workspaces: makeWorkspaces(false, false, 0),
        postChecks: {
          zeroRowsRemainUnderFrom: null,
          targetCountsMatch: null,
          noStaleTenantPaths: null,
          integrityOk: preIntegrityOk,
        },
      };
    }

    const pathsUpdated = executePlans(plans, eventsPlan, opts.from, opts.to);
    const movedEvents = { ...eventsPlan.movedCounts };
    const movedBroker = brokerPlan !== null ? { ...brokerPlan.movedCounts } : null;
    const totalRows = sumCounts(movedEvents) + (movedBroker !== null ? sumCounts(movedBroker) : 0);
    const report: RekeyReport = {
      from: opts.from,
      to: opts.to,
      dryRun: false,
      events: movedEvents,
      broker: movedBroker,
      totalRows,
      resumed: false,
      workspaces: makeWorkspaces(false, false, pathsUpdated),
      postChecks: {
        zeroRowsRemainUnderFrom: null,
        targetCountsMatch: null,
        noStaleTenantPaths: null,
        integrityOk: preIntegrityOk,
      },
    };

    try {
      // Both databases have committed; move the workspace tree to match
      // next, then run the post-checks. If the rename fails or the
      // process dies here, the databases already name the new tenant
      // while tenants/<from> still exists on disk, and a re-run resumes
      // by completing the rename (see the resume path above).
      if (wsPresent && wsDir !== null && wsToDir !== null) {
        renameWorkspaceDir(wsDir, wsToDir, opts.to);
        if (report.workspaces !== null) report.workspaces.moved = true;
      }
      const checks = runPostChecks(plans, eventsPlan, opts.from, opts.to);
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

    return report;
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




