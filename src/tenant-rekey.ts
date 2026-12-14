// One-shot tenant re-key (ENC-802): rewrite every tenant_id row from an
// old tenant name to a new one, directly on the SQLite files.
//
// The daemon must be stopped while this runs (see README, "Re-keying the
// tenant id"). The CLI checks that events.db exists before calling in,
// and this module never constructs an EventStore on a possibly missing
// file. Tables are discovered from the live schema, so a future table
// with a tenant_id column is rewritten too; the tables the current
// schema must have are asserted explicitly.
//
// Dry runs open the databases read-only and write nothing. Real runs
// update each database file in a single transaction (BEGIN IMMEDIATE,
// COMMIT, ROLLBACK on error), refuse on an empty source tenant or any
// rows already present under the target tenant, and verify afterwards
// that zero rows remain under the source tenant.

import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export class RekeyError extends Error {}

/** Tables events.db must carry (each with a tenant_id column) today. */
export const EXPECTED_EVENTS_TABLES = [
  "environments",
  "sessions",
  "events",
  "session_vault_credentials",
  "wake_records",
] as const;

/** Tables broker.db must carry (each with a tenant_id column) today. */
export const EXPECTED_BROKER_TABLES = ["queue", "dlq"] as const;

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
  totalMoved: number;
  workspaces: {
    /** tenants/<from> directory, or null when no workspaces root was given. */
    dir: string | null;
    present: boolean;
    moved: boolean;
    /** Session rows whose stored workspace path was rewritten. */
    pathsUpdated: number;
  } | null;
  postChecks: {
    /** Null on a dry run (nothing moved yet). */
    zeroRowsRemainUnderFrom: boolean | null;
    targetCountsMatch: boolean | null;
    integrityOk: boolean;
  };
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new RekeyError(`unsafe table name in schema: ${JSON.stringify(name)}`);
  }
  return `"${name}"`;
}

function validateTenantId(label: "source" | "target", value: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RekeyError(`${label} tenant id must be a non-empty string`);
  }
  if (value.includes("/") || value.includes("\\") || value.includes("\0") || value === "." || value === "..") {
    throw new RekeyError(`${label} tenant id must not contain path separators: ${JSON.stringify(value)}`);
  }
}

function openDb(path: string, readOnly: boolean): DatabaseSync {
  if (readOnly) {
    try {
      return new DatabaseSync(path, { readOnly: true });
    } catch {
      // Older node:sqlite builds may not accept the option. A dry run
      // still writes nothing because no UPDATE path runs in that mode.
    }
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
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

function assertExpectedTables(label: string, discovered: string[], expected: readonly string[]): void {
  for (const table of expected) {
    if (!discovered.includes(table)) {
      throw new RekeyError(
        `${label} database is missing expected tenant table "${table}" (found tenant tables: ${discovered.join(", ") || "none"}); refusing to guess at this schema`,
      );
    }
  }
}

function countFor(db: DatabaseSync, table: string, tenant: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)} WHERE tenant_id = ?`).get(tenant) as {
    n: number;
  };
  return Number(row.n);
}

function integrityOk(db: DatabaseSync): boolean {
  const rows = db.prepare(`PRAGMA integrity_check`).all() as unknown as Record<string, unknown>[];
  return rows.length > 0 && rows.every((r) => Object.values(r)[0] === "ok");
}

interface DbPlan {
  label: "events" | "broker";
  path: string;
  db: DatabaseSync;
  tables: string[];
  fromCounts: Record<string, number>;
  toCounts: Record<string, number>;
}

function planDb(label: "events" | "broker", path: string, db: DatabaseSync, expected: readonly string[], from: string, to: string): DbPlan {
  const tables = discoverTenantTables(db);
  assertExpectedTables(label, tables, expected);
  const fromCounts: Record<string, number> = {};
  const toCounts: Record<string, number> = {};
  for (const table of tables) {
    fromCounts[table] = countFor(db, table, from);
    toCounts[table] = countFor(db, table, to);
  }
  return { label, path, db, tables, fromCounts, toCounts };
}

/**
 * Rewrite tenant_id `from` to `to` on every tenant-bearing table in the
 * events DB (and the local broker DB when present). Throws RekeyError
 * for every refusal; a real run that fails mid-transaction rolls that
 * database file back before the error propagates.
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
  if (wsPresent && wsToDir !== null && existsSync(wsToDir)) {
    throw new RekeyError(
      `target workspace directory already exists: ${wsToDir} (source: ${wsDir}); refusing to merge tenant workspaces`,
    );
  }

  const opened: DatabaseSync[] = [];
  const open = (path: string): DatabaseSync => {
    const db = openDb(path, opts.dryRun);
    opened.push(db);
    return db;
  };

  try {
    const plans: DbPlan[] = [planDb("events", opts.eventsDbPath, open(opts.eventsDbPath), EXPECTED_EVENTS_TABLES, opts.from, opts.to)];
    if (brokerPath !== null) {
      plans.push(planDb("broker", brokerPath, open(brokerPath), EXPECTED_BROKER_TABLES, opts.from, opts.to));
    }

    for (const plan of plans) {
      if (!integrityOk(plan.db)) {
        throw new RekeyError(`${plan.label} database failed PRAGMA integrity_check: ${plan.path}; refusing to re-key a corrupt database`);
      }
    }

    const totalFrom = plans.reduce((sum, p) => sum + Object.values(p.fromCounts).reduce((a, b) => a + b, 0), 0);
    if (totalFrom === 0) {
      throw new RekeyError(
        `tenant ${JSON.stringify(opts.from)} has no rows in any table; nothing to re-key (wrong names, or already re-keyed)`,
      );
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

    const eventsPlan = plans[0];
    const brokerPlan = plans.length > 1 ? plans[1] : null;
    const movedEvents = { ...eventsPlan.fromCounts };
    const movedBroker = brokerPlan ? { ...brokerPlan.fromCounts } : null;
    const workspaces: RekeyReport["workspaces"] = opts.workspacesDir === undefined
      ? null
      : { dir: wsDir, present: wsPresent, moved: false, pathsUpdated: 0 };

    if (opts.dryRun) {
      return {
        from: opts.from,
        to: opts.to,
        dryRun: true,
        events: movedEvents,
        broker: movedBroker,
        totalMoved: totalFrom,
        workspaces,
        postChecks: { zeroRowsRemainUnderFrom: null, targetCountsMatch: null, integrityOk: true },
      };
    }

    let pathsUpdated = 0;
    for (const plan of plans) {
      plan.db.exec("BEGIN IMMEDIATE");
      try {
        for (const table of plan.tables) {
          const res = plan.db
            .prepare(`UPDATE ${quoteIdent(table)} SET tenant_id = ? WHERE tenant_id = ?`)
            .run(opts.to, opts.from);
          if (Number(res.changes) !== plan.fromCounts[table]) {
            throw new RekeyError(
              `${plan.label}.${table}: expected to move ${plan.fromCounts[table]} rows, moved ${Number(res.changes)}; rolling back`,
            );
          }
        }
        // Stored local-provider paths embed the tenant segment
        // (workspaces/tenants/<tenant_id>/sessions/...). Rewrite that
        // segment on the session rows moved above so the renamed
        // workspace directory stays reachable.
        if (plan.label === "events" && wsPresent && plan.tables.includes("sessions")) {
          const res = plan.db
            .prepare(
              `UPDATE sessions
               SET workdir = replace(workdir, '/tenants/' || ? || '/', '/tenants/' || ? || '/'),
                   provider_ref = replace(provider_ref, '/tenants/' || ? || '/', '/tenants/' || ? || '/')
               WHERE tenant_id = ?
                 AND (instr(workdir, '/tenants/' || ? || '/') > 0
                      OR instr(provider_ref, '/tenants/' || ? || '/') > 0)`,
            )
            .run(opts.from, opts.to, opts.from, opts.to, opts.to, opts.from, opts.from);
          pathsUpdated = Number(res.changes);
        }
        plan.db.exec("COMMIT");
      } catch (err) {
        try {
          plan.db.exec("ROLLBACK");
        } catch {
          // No transaction was active (failure at BEGIN or COMMIT).
        }
        throw err;
      }
    }

    // Databases are committed; move the workspace tree to match before
    // the post-checks, so a crash here still leaves one consistent name.
    let wsMoved = false;
    if (wsPresent && wsDir !== null && wsToDir !== null) {
      try {
        renameSync(wsDir, wsToDir);
        wsMoved = true;
      } catch (err) {
        throw new RekeyError(
          `database rows were re-keyed to ${JSON.stringify(opts.to)}, but renaming the workspace directory failed: ${wsDir} -> ${wsToDir} (${err instanceof Error ? err.message : String(err)}); rename it manually with the daemon stopped`,
        );
      }
    }
    if (workspaces !== null) {
      workspaces.moved = wsMoved;
      workspaces.pathsUpdated = pathsUpdated;
    }

    let zeroRowsRemainUnderFrom = true;
    let targetCountsMatch = true;
    let allIntegrityOk = true;
    for (const plan of plans) {
      for (const table of plan.tables) {
        if (countFor(plan.db, table, opts.from) !== 0) zeroRowsRemainUnderFrom = false;
        if (countFor(plan.db, table, opts.to) !== plan.fromCounts[table]) targetCountsMatch = false;
      }
      if (!integrityOk(plan.db)) allIntegrityOk = false;
    }
    if (!zeroRowsRemainUnderFrom || !targetCountsMatch || !allIntegrityOk) {
      throw new RekeyError(
        `re-key post-checks failed (zeroRowsRemainUnderFrom=${zeroRowsRemainUnderFrom}, targetCountsMatch=${targetCountsMatch}, integrityOk=${allIntegrityOk}); the databases were already committed, restore from backup and investigate before restarting the daemon`,
      );
    }

    return {
      from: opts.from,
      to: opts.to,
      dryRun: false,
      events: movedEvents,
      broker: movedBroker,
      totalMoved: totalFrom,
      workspaces,
      postChecks: { zeroRowsRemainUnderFrom, targetCountsMatch, integrityOk: allIntegrityOk },
    };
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
