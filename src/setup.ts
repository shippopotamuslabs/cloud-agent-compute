// Setup helpers for `cac setup`: idempotent Cloudflare Queues provisioning,
// CSPRNG password generation, fly.toml.template rendering, and human-runnable
// Fly command formatting. Never holds Fly credentials or invokes `fly`.

import { randomBytes } from "node:crypto";

export const MAIN_QUEUE_NAME = "cac-events";
export const DLQ_QUEUE_NAME = "cac-events-dlq";
export const DEFAULT_IMAGE = "ghcr.io/shippopotamuslabs/cloud-agent-compute:latest";

export const REQUIRED_CONSUMER_SETTINGS = {
  batch_size: 100,
  max_retries: 3,
  retry_delay: 0,
  visibility_timeout_ms: 30_000,
} as const;

export interface EnsureQueuesOptions {
  accountId: string;
  apiToken: string;
  baseUrl?: string;
  timeoutMs?: number;
}

export interface EnsureQueuesResult {
  queueId: string;
  dlqId: string;
  queueAction: "created" | "reused";
  dlqAction: "created" | "reused";
  consumerAction: "created" | "reused";
}

interface CfQueue {
  queue_id?: string;
  id?: string;
  queue_name?: string;
  name?: string;
}

interface CfConsumer {
  consumer_id?: string;
  type?: string;
  dead_letter_queue?: string;
  settings?: {
    batch_size?: number;
    max_retries?: number;
    retry_delay?: number;
    visibility_timeout_ms?: number;
  };
}

async function cfRequest<T>(
  url: string,
  token: string,
  method: "GET" | "POST",
  timeoutMs: number,
  body?: unknown,
): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let parsed: { success?: boolean; errors?: { code?: number; message?: string }[]; result?: T };
  try {
    parsed = text ? (JSON.parse(text) as typeof parsed) : {};
  } catch {
    throw new Error(`Cloudflare API non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok || parsed.success === false) {
    const errs = Array.isArray(parsed.errors)
      ? parsed.errors.map((e) => `${e.code ?? "?"} ${e.message ?? ""}`.trim()).join("; ")
      : "";
    throw new Error(`Cloudflare API HTTP ${res.status}${errs ? ` (${errs})` : ""}`);
  }
  return parsed.result as T;
}

function queueIdOf(q: CfQueue): string | undefined {
  return q.queue_id ?? q.id;
}

function queueNameOf(q: CfQueue): string | undefined {
  return q.queue_name ?? q.name;
}

/**
 * Idempotently ensure `cac-events-dlq`, `cac-events`, and the `http_pull`
 * consumer on `cac-events` exist with the required retry/DLQ settings.
 */
export async function ensureCloudflareQueues(opts: EnsureQueuesOptions): Promise<EnsureQueuesResult> {
  const base = (opts.baseUrl ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const queuesUrl = `${base}/accounts/${encodeURIComponent(opts.accountId)}/queues`;

  const existing = await cfRequest<CfQueue[]>(queuesUrl, opts.apiToken, "GET", timeoutMs);
  const queueList = Array.isArray(existing) ? existing : [];

  let dlq = queueList.find((q) => queueNameOf(q) === DLQ_QUEUE_NAME);
  let dlqAction: "created" | "reused" = "reused";
  if (!dlq) {
    dlq = await cfRequest<CfQueue>(queuesUrl, opts.apiToken, "POST", timeoutMs, {
      queue_name: DLQ_QUEUE_NAME,
    });
    dlqAction = "created";
  }
  const dlqId = queueIdOf(dlq);
  if (!dlqId) throw new Error(`Cloudflare API did not return queue_id for ${DLQ_QUEUE_NAME}`);

  let main = queueList.find((q) => queueNameOf(q) === MAIN_QUEUE_NAME);
  let queueAction: "created" | "reused" = "reused";
  if (!main) {
    main = await cfRequest<CfQueue>(queuesUrl, opts.apiToken, "POST", timeoutMs, {
      queue_name: MAIN_QUEUE_NAME,
    });
    queueAction = "created";
  }
  const queueId = queueIdOf(main);
  if (!queueId) throw new Error(`Cloudflare API did not return queue_id for ${MAIN_QUEUE_NAME}`);

  const consumersUrl = `${queuesUrl}/${encodeURIComponent(queueId)}/consumers`;
  const consumers = await cfRequest<CfConsumer[]>(consumersUrl, opts.apiToken, "GET", timeoutMs);
  const pullConsumer = (Array.isArray(consumers) ? consumers : []).find((c) => c.type === "http_pull");

  let consumerAction: "created" | "reused";
  if (pullConsumer) {
    const s = pullConsumer.settings ?? {};
    const mismatches: string[] = [];
    if (pullConsumer.dead_letter_queue !== DLQ_QUEUE_NAME) {
      mismatches.push(`dead_letter_queue=${JSON.stringify(pullConsumer.dead_letter_queue)} (expected "${DLQ_QUEUE_NAME}")`);
    }
    if (s.batch_size !== REQUIRED_CONSUMER_SETTINGS.batch_size) {
      mismatches.push(`batch_size=${String(s.batch_size)} (expected ${REQUIRED_CONSUMER_SETTINGS.batch_size})`);
    }
    if (s.max_retries !== REQUIRED_CONSUMER_SETTINGS.max_retries) {
      mismatches.push(`max_retries=${String(s.max_retries)} (expected ${REQUIRED_CONSUMER_SETTINGS.max_retries})`);
    }
    if ((s.retry_delay ?? 0) !== REQUIRED_CONSUMER_SETTINGS.retry_delay) {
      mismatches.push(`retry_delay=${String(s.retry_delay)} (expected ${REQUIRED_CONSUMER_SETTINGS.retry_delay})`);
    }
    if (s.visibility_timeout_ms !== REQUIRED_CONSUMER_SETTINGS.visibility_timeout_ms) {
      mismatches.push(
        `visibility_timeout_ms=${String(s.visibility_timeout_ms)} (expected ${REQUIRED_CONSUMER_SETTINGS.visibility_timeout_ms})`,
      );
    }
    if (mismatches.length > 0) {
      throw new Error(
        `existing http_pull consumer on ${MAIN_QUEUE_NAME} does not match expected settings: ${mismatches.join(", ")}`,
      );
    }
    consumerAction = "reused";
  } else {
    await cfRequest<unknown>(consumersUrl, opts.apiToken, "POST", timeoutMs, {
      type: "http_pull",
      dead_letter_queue: DLQ_QUEUE_NAME,
      settings: { ...REQUIRED_CONSUMER_SETTINGS },
    });
    consumerAction = "created";
  }

  return { queueId, dlqId, queueAction, dlqAction, consumerAction };
}

/** Generate a 192-bit hex password using Node's CSPRNG. */
export function generatePassword(): string {
  return randomBytes(24).toString("hex");
}

export interface FlyTomlVars {
  appName: string;
  region: string;
  image: string;
  brokerType: string;
  cfAccountId: string;
  cfQueueId: string;
  cfDlqId: string;
  tenantId: string;
  dataDir: string;
  dashboardPort: number;
}

function assertTomlSafe(label: string, value: string): string {
  if (/[\r\n"\\]/.test(value)) {
    throw new Error(`setup error: ${label} cannot contain quotes, backslashes, or newlines`);
  }
  return value;
}

export function renderFlyToml(template: string, vars: FlyTomlVars): string {
  const replacements: Record<string, string> = {
    APP_NAME: assertTomlSafe("appName", vars.appName),
    REGION: assertTomlSafe("region", vars.region),
    IMAGE: assertTomlSafe("image", vars.image),
    CAC_BROKER: assertTomlSafe("brokerType", vars.brokerType),
    CF_ACCOUNT_ID: assertTomlSafe("cfAccountId", vars.cfAccountId),
    CF_QUEUE_ID: assertTomlSafe("cfQueueId", vars.cfQueueId),
    CF_DLQ_ID: assertTomlSafe("cfDlqId", vars.cfDlqId),
    TENANT_ID: assertTomlSafe("tenantId", vars.tenantId),
    DATA_DIR: assertTomlSafe("dataDir", vars.dataDir),
    DASHBOARD_PORT: String(vars.dashboardPort),
  };
  let rendered = template;
  for (const [key, val] of Object.entries(replacements)) {
    rendered = rendered.replaceAll(`{{${key}}}`, val);
  }
  const leftover = rendered.match(/\{\{[A-Z0-9_]+\}\}/);
  if (leftover) {
    throw new Error(`setup error: unreplaced template placeholder ${leftover[0]}`);
  }
  return rendered;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export interface SetupOutputInput {
  appName: string;
  region: string;
  outPath: string;
  image: string;
  queues: EnsureQueuesResult;
  spritesToken: string;
  cfApiToken: string;
  dashboardPassword: string;
  mcpPassword: string;
}

/**
 * Format setup results and exact Fly CLI commands.
 * Generated passwords appear ONCE each, inside the SAVE IT NOW section.
 */
export function formatSetupOutput(input: SetupOutputInput): string {
  const { appName, region, outPath, image, queues } = input;
  const configFlag = outPath === "fly.toml" ? "" : ` -c ${shellQuote(outPath)}`;
  const lines = [
    `Cloudflare Queues:`,
    `  ${DLQ_QUEUE_NAME}: ${queues.dlqAction} (${queues.dlqId})`,
    `  ${MAIN_QUEUE_NAME}: ${queues.queueAction} (${queues.queueId})`,
    `  http_pull consumer: ${queues.consumerAction}`,
    ``,
    `Wrote Fly config (no secrets) to ${outPath}`,
    ``,
    `Run these commands to provision and deploy on Fly.io:`,
    `  1. Create the Fly app and persistent volume:`,
    `     fly apps create ${shellQuote(appName)}`,
    `     fly volumes create cac_data --size 1 --region ${shellQuote(region)} -a ${shellQuote(appName)}`,
    ``,
    `  2. SAVE IT NOW — the generated CAC_DASHBOARD_PASSWORD and CAC_MCP_PASSWORD`,
    `     below are shown ONCE and are not saved to any file:`,
    `     fly secrets set -a ${shellQuote(appName)} \\`,
    `       SPRITES_TOKEN=${shellQuote(input.spritesToken)} \\`,
    `       CAC_CF_API_TOKEN=${shellQuote(input.cfApiToken)} \\`,
    `       CAC_DASHBOARD_PASSWORD=${shellQuote(input.dashboardPassword)} \\`,
    `       CAC_MCP_PASSWORD=${shellQuote(input.mcpPassword)}`,
    ``,
    `  3. Deploy from the container image:`,
    `     fly deploy -a ${shellQuote(appName)}${configFlag} --image ${shellQuote(image)}`,
    ``,
  ];
  return lines.join("\n");
}
