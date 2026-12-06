#!/usr/bin/env node
// `cac setup`: provisions Cloudflare Queues idempotently, generates CSPRNG
// dashboard & MCP passwords (printed once, never written to tracked files),
// renders fly.toml from fly.toml.template, and prints the Fly CLI commands
// for a human to run. Never holds Fly credentials or invokes `fly`.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import {
  DEFAULT_IMAGE,
  ensureCloudflareQueues,
  formatSetupOutput,
  generatePassword,
  renderFlyToml,
} from "./setup.js";

interface CliArgs {
  app?: string;
  region?: string;
  out: string;
  force: boolean;
  tenant?: string;
  port?: number;
  dataDir?: string;
  image?: string;
  cfApiUrl?: string;
}

function usage(): string {
  return (
    "usage: cac-setup [--app <name>] [--region <region>] [--out <path>] [--force]\n" +
    "                 [--tenant <id>] [--port <n>] [--data-dir <dir>] [--image <ref>]\n" +
    "env: CAC_CF_ACCOUNT_ID, CAC_CF_API_TOKEN (or CAC_CF_TOKEN_FILE),\n" +
    "     SPRITES_TOKEN (or CAC_SPRITES_TOKEN / CAC_SPRITES_TOKEN_FILE)\n"
  );
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { out: "fly.toml", force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--app") out.app = argv[++i];
    else if (a === "--region") out.region = argv[++i];
    else if (a === "--out") out.out = argv[++i] ?? out.out;
    else if (a === "--force") out.force = true;
    else if (a === "--tenant") out.tenant = argv[++i];
    else if (a === "--port") {
      const n = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        throw new Error(`invalid --port value`);
      }
      out.port = n;
    } else if (a === "--data-dir") out.dataDir = argv[++i];
    else if (a === "--image") out.image = argv[++i];
    else if (a === "--cf-api-url") out.cfApiUrl = argv[++i];
    else if (a === "--help" || a === "-h") {
      process.stdout.write(usage());
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return out;
}

function findTemplatePath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "../../fly.toml.template"), join(here, "../fly.toml.template")]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("fly.toml.template not found");
}

async function promptMissing(
  values: { app?: string; region?: string; accountId?: string; cfApiToken?: string; spritesToken?: string },
): Promise<{ app: string; region: string; accountId: string; cfApiToken: string; spritesToken: string }> {
  const canPrompt = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = canPrompt ? createInterface({ input: process.stdin, output: process.stderr }) : null;
  const ask = async (label: string, fallback?: string): Promise<string> => {
    if (!rl) return "";
    const suffix = fallback ? ` [${fallback}]` : "";
    const ans = (await rl.question(`${label}${suffix}: `)).trim();
    return ans || fallback || "";
  };
  try {
    const app = values.app || (await ask("Fly app name"));
    const region = values.region || (canPrompt ? await ask("Fly region", "iad") : "iad");
    const accountId = values.accountId || (await ask("Cloudflare account ID"));
    const cfApiToken = values.cfApiToken || (await ask("Cloudflare API token (Queues Edit)"));
    const spritesToken = values.spritesToken || (await ask("Sprites API token"));
    const missing: string[] = [];
    if (!app) missing.push("--app (Fly app name)");
    if (!accountId) missing.push("CAC_CF_ACCOUNT_ID");
    if (!cfApiToken) missing.push("CAC_CF_API_TOKEN");
    if (!spritesToken) missing.push("SPRITES_TOKEN");
    if (missing.length > 0) {
      throw new Error(`missing required setup inputs: ${missing.join(", ")}`);
    }
    return { app, region, accountId, cfApiToken, spritesToken };
  } finally {
    rl?.close();
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const outAbs = resolve(process.cwd(), args.out);
  if (existsSync(outAbs) && !args.force) {
    process.stderr.write(
      `[cac-setup] ${args.out} already exists; pass --out <other-path> or --force to overwrite\n`,
    );
    process.exit(2);
  }

  const cfg = loadConfig();
  const inputs = await promptMissing({
    app: args.app ?? process.env.CAC_FLY_APP,
    region: args.region ?? process.env.CAC_FLY_REGION,
    accountId: cfg.broker.cloudflare.accountId,
    cfApiToken: cfg.broker.cloudflare.apiToken,
    spritesToken: cfg.providers.sprites.token,
  });

  const queues = await ensureCloudflareQueues({
    accountId: inputs.accountId,
    apiToken: inputs.cfApiToken,
    baseUrl: args.cfApiUrl,
  });

  const template = readFileSync(findTemplatePath(), "utf8");
  const image = args.image ?? DEFAULT_IMAGE;
  const rendered = renderFlyToml(template, {
    appName: inputs.app,
    region: inputs.region,
    image,
    brokerType: "cloudflare",
    cfAccountId: inputs.accountId,
    cfQueueId: queues.queueId,
    cfDlqId: queues.dlqId,
    tenantId: args.tenant ?? cfg.tenantId,
    dataDir: args.dataDir ?? (cfg.configFile ? cfg.dataDir : "/data"),
    dashboardPort: args.port ?? cfg.http.port,
  });

  writeFileSync(outAbs, rendered, "utf8");

  const dashboardPassword = generatePassword();
  const mcpPassword = generatePassword();
  process.stdout.write(
    formatSetupOutput({
      appName: inputs.app,
      region: inputs.region,
      outPath: args.out,
      image,
      queues,
      spritesToken: inputs.spritesToken,
      cfApiToken: inputs.cfApiToken,
      dashboardPassword,
      mcpPassword,
    }),
  );
}

try {
  await main();
} catch (err) {
  process.stderr.write(`[cac-setup] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(2);
}
