#!/usr/bin/env node
// cac-hook (Phase 4): the client half of the wake loop — the artifact a
// Muse hook runs.
//
// It polls the dashboard server's wake feed (GET /api/wake, token auth),
// prints each undelivered wake record to stdout as one JSON line, and then
// marks it delivered (POST /api/wake/<id>/delivered) so it is surfaced
// exactly once. Printing happens BEFORE the delivered-mark: if the mark
// fails, the record stays undelivered and is printed again on the next
// poll (at-least-once surfacing, never silent loss).
//
// Usage:
//   node dist/src/hook-cli.js --once            # one poll, then exit
//   node dist/src/hook-cli.js                   # poll forever (default 60s)
//   node dist/src/hook-cli.js --interval 30     # poll every 30s
//
// Configuration (flags override env, env overrides defaults):
//   --url <url>        dashboard base URL   [CAC_DASHBOARD_URL, default http://127.0.0.1:8734]
//   --password <pw>    dashboard password   [CAC_DASHBOARD_PASSWORD, required; --token also accepted]
//   --interval <sec>   poll interval        [CAC_HOOK_INTERVAL_S, default 60]
//   --once             single poll and exit (exit 1 on fetch failure)
//
// How a Muse hook would invoke this (documentation only — wiring a real
// hook into Sean's Muse runtime happens at deploy time, with his
// go-ahead; nothing here registers anything):
//   A hook that fires on session start / on a timer runs
//     CAC_DASHBOARD_PASSWORD=<pw> node /path/to/dist/src/hook-cli.js --once
//   and feeds the printed JSON lines to Tensor as wake notifications.
//   Alternatively a supervisor keeps the long-poll mode running and
//   forwards its stdout lines the same way.

import { resolveEnvWithDeprecation } from "./env.js";

interface WakeRecordJson {
  id: number;
  session_id: string;
  condition: string;
  event_seq: number;
  detail: Record<string, unknown>;
  created_at: string;
}

function parseArgs(argv: string[]): { once: boolean; intervalS: number; url: string; token: string | null } {
  let once = false;
  let intervalS = Number.parseInt(process.env.CAC_HOOK_INTERVAL_S ?? "60", 10);
  let url = process.env.CAC_DASHBOARD_URL ?? "http://127.0.0.1:8734";
  let cliPassword: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--once") once = true;
    else if (a === "--interval") intervalS = Number.parseInt(argv[++i] ?? "", 10);
    else if (a === "--url") url = argv[++i] ?? url;
    else if (a === "--password" || a === "--token") cliPassword = argv[++i] ?? cliPassword;
    else if (a === "--help" || a === "-h") {
      process.stdout.write(
        "usage: cac-hook [--once] [--interval <sec>] [--url <url>] [--password <pw>]\n" +
          "env: CAC_DASHBOARD_URL, CAC_DASHBOARD_PASSWORD (or deprecated CAC_DASHBOARD_TOKEN), CAC_HOOK_INTERVAL_S\n",
      );
      process.exit(0);
    } else {
      process.stderr.write(`[cac-hook] unknown argument: ${a}\n`);
      process.exit(2);
    }
  }
  const token =
    cliPassword ?? resolveEnvWithDeprecation(process.env, "CAC_DASHBOARD_PASSWORD", "CAC_DASHBOARD_TOKEN") ?? null;
  if (!Number.isFinite(intervalS) || intervalS < 1) intervalS = 60;
  return { once, intervalS, url: url.replace(/\/+$/, ""), token };
}

async function pollOnce(url: string, token: string): Promise<number> {
  const headers = { authorization: `Bearer ${token}` };
  const res = await fetch(`${url}/api/wake`, { headers });
  if (!res.ok) throw new Error(`GET /api/wake -> ${res.status}`);
  const records = (await res.json()) as WakeRecordJson[];
  let printed = 0;
  for (const rec of records) {
    process.stdout.write(JSON.stringify(rec) + "\n");
    printed += 1;
    const ack = await fetch(`${url}/api/wake/${rec.id}/delivered`, { method: "POST", headers });
    if (!ack.ok) {
      process.stderr.write(
        `[cac-hook] warning: could not mark wake ${rec.id} delivered (HTTP ${ack.status}); it will be printed again on the next poll\n`,
      );
      await ack.text().catch(() => undefined);
    }
  }
  return printed;
}

async function main(): Promise<void> {
  const { once, intervalS, url, token } = parseArgs(process.argv.slice(2));
  if (!token) {
    process.stderr.write("[cac-hook] CAC_DASHBOARD_PASSWORD is not set (or pass --password)\n");
    process.exit(2);
  }
  if (once) {
    try {
      await pollOnce(url, token);
    } catch (err) {
      process.stderr.write(`[cac-hook] poll failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
    return;
  }
  process.stderr.write(`[cac-hook] polling ${url}/api/wake every ${intervalS}s (Ctrl-C to stop)\n`);
  for (;;) {
    try {
      await pollOnce(url, token);
    } catch (err) {
      process.stderr.write(`[cac-hook] poll failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
    await new Promise((r) => setTimeout(r, intervalS * 1000));
  }
}

await main();
