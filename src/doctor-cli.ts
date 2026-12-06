#!/usr/bin/env node
// `cac doctor`: read-only health check across Sprites, Cloudflare Queues, and
// the live CAC daemon. Prints PASS/FAIL + plain-language fix hints, and exits
// nonzero if any check fails.

import { runDoctor } from "./doctor.js";

function usage(): string {
  return (
    "usage: cac-doctor [--url <dashboard-url>] [--cf-api-url <url>] [--sprites-api-url <url>] [--json]\n" +
    "env: CAC_CONFIG, CAC_DASHBOARD_URL, CAC_DASHBOARD_PASSWORD, CAC_MCP_PASSWORD,\n" +
    "     SPRITES_TOKEN, CAC_CF_ACCOUNT_ID, CAC_CF_API_TOKEN\n"
  );
}

interface CliArgs {
  dashboardUrl?: string;
  cfBaseUrl?: string;
  spritesBaseUrl?: string;
  json: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--url") args.dashboardUrl = argv[++i];
    else if (a === "--cf-api-url") args.cfBaseUrl = argv[++i];
    else if (a === "--sprites-api-url") args.spritesBaseUrl = argv[++i];
    else if (a === "--json") args.json = true;
    else if (a === "--help" || a === "-h") {
      process.stdout.write(usage());
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const results = await runDoctor({
    dashboardUrl: args.dashboardUrl,
    cfBaseUrl: args.cfBaseUrl,
    spritesBaseUrl: args.spritesBaseUrl,
  });

  if (args.json) {
    process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  } else {
    for (const r of results) {
      process.stdout.write(`${r.pass ? "PASS" : "FAIL"} ${r.name}: ${r.detail}\n`);
      if (!r.pass && r.hint) {
        process.stdout.write(`  hint: ${r.hint}\n`);
      }
    }
  }

  const failed = results.some((r) => !r.pass);
  process.exit(failed ? 1 : 0);
}

try {
  await main();
} catch (err) {
  process.stderr.write(`[cac-doctor] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
