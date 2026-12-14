#!/usr/bin/env node
// `cac-rekey-tenant`: one-shot tenant_id re-key (ENC-802). Rewrites every
// row from --from to --to in <data-dir>/events.db (and broker.db when
// present), renames workspaces/tenants/<from> when present, and prints a
// JSON report of per-table counts. The daemon must be stopped for a real
// run. Row contents are never printed; counts and paths only.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { rekeyTenant } from "./tenant-rekey.js";

function usage(): string {
  return (
    "usage: cac-rekey-tenant --from <tenant> --to <tenant> [--data-dir <dir>] [--dry-run]\n" +
    "  --from <tenant>     source tenant id (required)\n" +
    "  --to <tenant>       target tenant id (required; must hold no rows yet)\n" +
    "  --data-dir <dir>    data directory holding events.db [CAC_DATA_DIR, default ./.data]\n" +
    "  --dry-run           print the rows that would move; write nothing\n" +
    "Stop the daemon before a real run, take a backup first, and flip\n" +
    "CAC_TENANT_ID to the new tenant id in the same change.\n"
  );
}

interface CliArgs {
  dataDir: string;
  from?: string;
  to?: string;
  dryRun: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    dataDir: process.env.CAC_DATA_DIR?.trim() ? process.env.CAC_DATA_DIR.trim() : "./.data",
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data-dir") {
      const v = argv[++i];
      if (v === undefined) throw new Error("--data-dir needs a value");
      args.dataDir = v;
    } else if (a === "--from") {
      args.from = argv[++i];
    } else if (a === "--to") {
      args.to = argv[++i];
    } else if (a === "--dry-run") {
      args.dryRun = true;
    } else if (a === "--help" || a === "-h") {
      process.stdout.write(usage());
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return args;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (!args.from) throw new Error("--from is required (no silent default for a one-shot re-key)");
  if (!args.to) throw new Error("--to is required (no silent default for a one-shot re-key)");

  const dataDir = resolve(args.dataDir);
  const eventsDbPath = join(dataDir, "events.db");
  if (!existsSync(eventsDbPath)) {
    throw new Error(`events database not found: ${eventsDbPath} (check --data-dir)`);
  }

  const report = rekeyTenant({
    eventsDbPath,
    brokerDbPath: join(dataDir, "broker.db"),
    from: args.from,
    to: args.to,
    dryRun: args.dryRun,
    workspacesDir: join(dataDir, "workspaces"),
  });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

try {
  main();
} catch (err) {
  process.stderr.write(`[cac-rekey-tenant] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
