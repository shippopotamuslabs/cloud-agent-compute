#!/usr/bin/env node
// `cac-rekey-tenant`: one-shot tenant_id re-key (ENC-802). Rewrites every
// tenant_id row in the local events.db (and broker.db when present) from
// --from to --to, renames workspaces/tenants/<from> when present, and
// prints a JSON report of per-table counts. The daemon must be stopped
// for a real run. Row contents are never printed; counts and paths only.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "./config.js";
import { RekeyError, rekeyTenant } from "./tenant-rekey.js";

function usage(): string {
  return (
    "usage: cac-rekey-tenant --from <tenant> --to <tenant> [--data-dir <dir>] [--dry-run]\n" +
    "  --from <tenant>     source tenant id (required)\n" +
    "  --to <tenant>       target tenant id (required; must hold no rows yet)\n" +
    "  --data-dir <dir>    data directory holding events.db [default: CAC_DATA_DIR, else cac.json dataDir, else ./.data]\n" +
    "  --dry-run           print the rows that would move; move no rows\n" +
    "Stop the daemon before a real run, take a backup first, and flip\n" +
    "CAC_TENANT_ID to the new tenant id in the same change.\n"
  );
}

interface CliArgs {
  dataDir?: string;
  from?: string;
  to?: string;
  dryRun: boolean;
}

function valueFlag(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined) throw new Error(`${flag} needs a value`);
  if (value.startsWith("--")) throw new Error(`${flag} needs a value, got ${JSON.stringify(value)}`);
  return value;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data-dir") {
      args.dataDir = valueFlag(argv, i, "--data-dir");
      i++;
    } else if (a === "--from") {
      args.from = valueFlag(argv, i, "--from");
      i++;
    } else if (a === "--to") {
      args.to = valueFlag(argv, i, "--to");
      i++;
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

  const dataDir = resolve(args.dataDir ?? loadConfig().dataDir);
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
  if (err instanceof RekeyError && err.report !== undefined) {
    process.stdout.write(JSON.stringify(err.report, null, 2) + "\n");
  }
  process.stderr.write(`[cac-rekey-tenant] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
