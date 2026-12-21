// `cac doctor`: strictly read-only preflight and deployment health checks.
// Never creates, modifies, or deletes any remote or local resource.

import { loadConfig, type CacConfig } from "./config.js";
import { SPRITES_API_VERSION } from "./providers/sprites.js";
import { DLQ_QUEUE_NAME, MAIN_QUEUE_NAME } from "./setup.js";

export interface DoctorCheck {
  name: string;
  pass: boolean;
  detail: string;
  hint?: string;
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  dashboardUrl?: string;
  cfBaseUrl?: string;
  spritesBaseUrl?: string;
  timeoutMs?: number;
}

interface CfQueueItem {
  queue_id?: string;
  id?: string;
  queue_name?: string;
  name?: string;
}

interface CfConsumerItem {
  type?: string;
  dead_letter_queue?: string;
}

function resolveDashboardUrl(cfg: CacConfig, env: NodeJS.ProcessEnv, override?: string): string {
  const raw = override ?? env.CAC_DASHBOARD_URL;
  if (raw && raw.trim() !== "") return raw.trim().replace(/\/+$/, "");
  const host = cfg.http.host && cfg.http.host !== "0.0.0.0" ? cfg.http.host : "127.0.0.1";
  return `http://${host}:${cfg.http.port}`;
}

async function checkSprites(baseUrl: string, token: string | undefined, timeoutMs: number): Promise<DoctorCheck> {
  if (!token) {
    return {
      name: "sprites-token",
      pass: false,
      detail: "SPRITES_TOKEN is not configured",
      hint: "Create a Sprites token at https://sprites.dev/account and set SPRITES_TOKEN (or providers.sprites.token in cac.json).",
    };
  }
  try {
    const res = await fetch(`${baseUrl}/v1/sprites`, {
      method: "GET",
      // Sprites 2 API version, as on every provider call (ENC-1123).
      headers: { authorization: `Bearer ${token}`, "Sprites-Api-Version": SPRITES_API_VERSION },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      let countLabel = "authenticated";
      try {
        const body = (await res.json()) as { sprites?: unknown[] };
        if (Array.isArray(body.sprites)) countLabel = `${body.sprites.length} sprite(s) visible`;
      } catch {
        /* 2xx is enough */
      }
      return { name: "sprites-token", pass: true, detail: `HTTP ${res.status} (${countLabel})` };
    }
    await res.text().catch(() => undefined);
    if (res.status === 401) {
      return {
        name: "sprites-token",
        pass: false,
        detail: "HTTP 401 Unauthorized",
        hint: "Sprites tokens come from https://sprites.dev/account — a Fly.io API token will not work.",
      };
    }
    return {
      name: "sprites-token",
      pass: false,
      detail: `HTTP ${res.status}`,
      hint: "Verify SPRITES_TOKEN from https://sprites.dev/account and network reachability to api.sprites.dev.",
    };
  } catch (err) {
    return {
      name: "sprites-token",
      pass: false,
      detail: err instanceof Error ? err.message : String(err),
      hint: "Check network access to https://api.sprites.dev.",
    };
  }
}

async function checkCloudflare(
  cfBase: string,
  accountId: string | undefined,
  apiToken: string | undefined,
  timeoutMs: number,
): Promise<{ tokenCheck: DoctorCheck; wiringCheck: DoctorCheck }> {
  if (!accountId || !apiToken) {
    const missing = [!accountId ? "CAC_CF_ACCOUNT_ID" : null, !apiToken ? "CAC_CF_API_TOKEN" : null]
      .filter(Boolean)
      .join(" and ");
    return {
      tokenCheck: {
        name: "cloudflare-token",
        pass: false,
        detail: `missing ${missing}`,
        hint: "Set CAC_CF_ACCOUNT_ID and CAC_CF_API_TOKEN (or broker.cloudflare in cac.json).",
      },
      wiringCheck: {
        name: "queue-wiring",
        pass: false,
        detail: "skipped (Cloudflare credentials missing)",
        hint: "Configure CAC_CF_ACCOUNT_ID and CAC_CF_API_TOKEN, then run `cac setup`.",
      },
    };
  }

  const queuesUrl = `${cfBase}/accounts/${encodeURIComponent(accountId)}/queues`;
  let queues: CfQueueItem[] = [];
  try {
    const res = await fetch(queuesUrl, {
      method: "GET",
      headers: { authorization: `Bearer ${apiToken}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let parsed: { success?: boolean; errors?: { message?: string }[]; result?: CfQueueItem[] } = {};
    try {
      parsed = text ? (JSON.parse(text) as typeof parsed) : {};
    } catch {
      return {
        tokenCheck: {
          name: "cloudflare-token",
          pass: false,
          detail: `non-JSON response (HTTP ${res.status})`,
          hint: "Verify CAC_CF_ACCOUNT_ID and Cloudflare API reachability.",
        },
        wiringCheck: {
          name: "queue-wiring",
          pass: false,
          detail: "skipped (could not list queues)",
          hint: "Fix cloudflare-token first.",
        },
      };
    }

    if (!res.ok || parsed.success === false) {
      const hint =
        res.status === 403
          ? "Token lacks permission — ensure it has Account > Cloudflare Queues > Edit scoped to this account."
          : res.status === 401
            ? "Token rejected (401) — create an API token with Account > Cloudflare Queues > Edit."
            : "Verify CAC_CF_ACCOUNT_ID and CAC_CF_API_TOKEN (Account > Cloudflare Queues > Edit).";
      return {
        tokenCheck: {
          name: "cloudflare-token",
          pass: false,
          detail: `HTTP ${res.status}`,
          hint,
        },
        wiringCheck: {
          name: "queue-wiring",
          pass: false,
          detail: "skipped (could not list queues)",
          hint: "Fix cloudflare-token first.",
        },
      };
    }
    queues = Array.isArray(parsed.result) ? parsed.result : [];
  } catch (err) {
    return {
      tokenCheck: {
        name: "cloudflare-token",
        pass: false,
        detail: err instanceof Error ? err.message : String(err),
        hint: "Check network access to https://api.cloudflare.com.",
      },
      wiringCheck: {
        name: "queue-wiring",
        pass: false,
        detail: "skipped (Cloudflare API unreachable)",
        hint: "Fix cloudflare-token connectivity first.",
      },
    };
  }

  const tokenCheck: DoctorCheck = {
    name: "cloudflare-token",
    pass: true,
    detail: `HTTP 200 (${queues.length} queue(s) on account)`,
  };

  const mainQ = queues.find((q) => (q.queue_name ?? q.name) === MAIN_QUEUE_NAME);
  const dlqQ = queues.find((q) => (q.queue_name ?? q.name) === DLQ_QUEUE_NAME);
  if (!mainQ || !dlqQ) {
    const missing = [!mainQ ? MAIN_QUEUE_NAME : null, !dlqQ ? DLQ_QUEUE_NAME : null].filter(Boolean).join(", ");
    return {
      tokenCheck,
      wiringCheck: {
        name: "queue-wiring",
        pass: false,
        detail: `missing queue(s): ${missing}`,
        hint: "Run `npm run setup` (`cac-setup`) to create cac-events, cac-events-dlq, and the http_pull consumer.",
      },
    };
  }

  const mainId = mainQ.queue_id ?? mainQ.id;
  if (!mainId) {
    return {
      tokenCheck,
      wiringCheck: {
        name: "queue-wiring",
        pass: false,
        detail: `${MAIN_QUEUE_NAME} entry has no queue_id`,
        hint: "Inspect the queue in the Cloudflare dashboard or re-run `cac-setup`.",
      },
    };
  }

  try {
    const res = await fetch(`${queuesUrl}/${encodeURIComponent(mainId)}/consumers`, {
      method: "GET",
      headers: { authorization: `Bearer ${apiToken}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const parsed = (await res.json()) as { success?: boolean; result?: CfConsumerItem[] };
    if (!res.ok || parsed.success === false) {
      return {
        tokenCheck,
        wiringCheck: {
          name: "queue-wiring",
          pass: false,
          detail: `failed to read consumers (HTTP ${res.status})`,
          hint: "Ensure the token has Account > Cloudflare Queues > Edit and re-check the queue.",
        },
      };
    }
    const consumers = Array.isArray(parsed.result) ? parsed.result : [];
    const pull = consumers.find((c) => c.type === "http_pull");
    if (!pull) {
      return {
        tokenCheck,
        wiringCheck: {
          name: "queue-wiring",
          pass: false,
          detail: `${MAIN_QUEUE_NAME} has no http_pull consumer`,
          hint: "Run `npm run setup` (`cac-setup`) to attach the http_pull consumer with dead_letter_queue=cac-events-dlq.",
        },
      };
    }
    if (pull.dead_letter_queue !== DLQ_QUEUE_NAME) {
      return {
        tokenCheck,
        wiringCheck: {
          name: "queue-wiring",
          pass: false,
          detail: `http_pull consumer dead_letter_queue is ${JSON.stringify(pull.dead_letter_queue)} (expected "${DLQ_QUEUE_NAME}")`,
          hint: "Update the http_pull consumer's dead-letter queue to cac-events-dlq in Cloudflare Queues.",
        },
      };
    }
    return {
      tokenCheck,
      wiringCheck: {
        name: "queue-wiring",
        pass: true,
        detail: `${MAIN_QUEUE_NAME} -> http_pull -> ${DLQ_QUEUE_NAME}`,
      },
    };
  } catch (err) {
    return {
      tokenCheck,
      wiringCheck: {
        name: "queue-wiring",
        pass: false,
        detail: err instanceof Error ? err.message : String(err),
        hint: "Check network access to the Cloudflare Queues API.",
      },
    };
  }
}

async function checkDaemon(
  dashboardUrl: string,
  dashboardPassword: string | undefined,
  mcpPassword: string | undefined,
  timeoutMs: number,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  let reachable = false;
  try {
    const res = await fetch(`${dashboardUrl}/`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.text().catch(() => undefined);
    if (res.status < 500) {
      reachable = true;
      checks.push({
        name: "daemon-reachable",
        pass: true,
        detail: `${dashboardUrl} responded (HTTP ${res.status})`,
      });
    } else {
      checks.push({
        name: "daemon-reachable",
        pass: false,
        detail: `${dashboardUrl} returned HTTP ${res.status}`,
        hint: "Check daemon logs (`fly logs`) and ensure the Machine is running.",
      });
    }
  } catch (err) {
    checks.push({
      name: "daemon-reachable",
      pass: false,
      detail: `${dashboardUrl}: ${err instanceof Error ? err.message : String(err)}`,
      hint: "Verify CAC_DASHBOARD_URL and that the CAC daemon is running and reachable.",
    });
  }

  if (!reachable) {
    checks.push(
      {
        name: "daemon-dashboard-auth",
        pass: false,
        detail: "skipped (daemon unreachable)",
        hint: "Fix daemon-reachable first.",
      },
      {
        name: "daemon-mcp-auth",
        pass: false,
        detail: "skipped (daemon unreachable)",
        hint: "Fix daemon-reachable first.",
      },
      {
        name: "daemon-system",
        pass: false,
        detail: "skipped (daemon unreachable)",
        hint: "Fix daemon-reachable first.",
      },
    );
    return checks;
  }

  // Dashboard password check: GET /api/sessions
  if (!dashboardPassword) {
    checks.push({
      name: "daemon-dashboard-auth",
      pass: false,
      detail: "CAC_DASHBOARD_PASSWORD is not configured",
      hint: "Set CAC_DASHBOARD_PASSWORD (or http.dashboardPassword in cac.json) to test dashboard auth.",
    });
  } else {
    try {
      const res = await fetch(`${dashboardUrl}/api/sessions`, {
        method: "GET",
        headers: { authorization: `Bearer ${dashboardPassword}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.text().catch(() => undefined);
      if (res.status === 200) {
        checks.push({ name: "daemon-dashboard-auth", pass: true, detail: "GET /api/sessions -> 200" });
      } else {
        checks.push({
          name: "daemon-dashboard-auth",
          pass: false,
          detail: `GET /api/sessions -> HTTP ${res.status}`,
          hint: "Ensure CAC_DASHBOARD_PASSWORD matches the password set on the daemon (not a Fly or MCP token).",
        });
      }
    } catch (err) {
      checks.push({
        name: "daemon-dashboard-auth",
        pass: false,
        detail: err instanceof Error ? err.message : String(err),
        hint: "Check daemon availability and CAC_DASHBOARD_URL.",
      });
    }
  }

  // MCP password check: POST /mcp tools/list
  if (!mcpPassword) {
    checks.push({
      name: "daemon-mcp-auth",
      pass: false,
      detail: "CAC_MCP_PASSWORD is not configured",
      hint: "Set CAC_MCP_PASSWORD (or http.mcpPassword in cac.json) to test /mcp auth.",
    });
  } else {
    try {
      const res = await fetch(`${dashboardUrl}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${mcpPassword}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (res.status === 200) {
        let toolCount: number | null = null;
        try {
          const parsed = JSON.parse(text) as { result?: { tools?: unknown[] } };
          if (Array.isArray(parsed.result?.tools)) toolCount = parsed.result.tools.length;
        } catch {
          /* ignore */
        }
        if (toolCount !== null) {
          checks.push({ name: "daemon-mcp-auth", pass: true, detail: `POST /mcp tools/list -> 200 (${toolCount} tools)` });
        } else {
          checks.push({
            name: "daemon-mcp-auth",
            pass: false,
            detail: "POST /mcp returned 200 without a valid tools/list result",
            hint: "Verify /mcp is serving CAC Streamable HTTP JSON-RPC.",
          });
        }
      } else {
        checks.push({
          name: "daemon-mcp-auth",
          pass: false,
          detail: `POST /mcp -> HTTP ${res.status}`,
          hint:
            res.status === 404
              ? "Daemon has /mcp disabled — set CAC_MCP_PASSWORD on the daemon and redeploy."
              : "Ensure CAC_MCP_PASSWORD matches the MCP password set on the daemon (separate from CAC_DASHBOARD_PASSWORD).",
        });
      }
    } catch (err) {
      checks.push({
        name: "daemon-mcp-auth",
        pass: false,
        detail: err instanceof Error ? err.message : String(err),
        hint: "Check daemon availability and CAC_DASHBOARD_URL.",
      });
    }
  }

  // /api/system check
  if (!dashboardPassword) {
    checks.push({
      name: "daemon-system",
      pass: false,
      detail: "skipped (CAC_DASHBOARD_PASSWORD not set)",
      hint: "Set CAC_DASHBOARD_PASSWORD to inspect /api/system.",
    });
  } else {
    try {
      const res = await fetch(`${dashboardUrl}/api/system`, {
        method: "GET",
        headers: { authorization: `Bearer ${dashboardPassword}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (res.status === 200) {
        const parsed = JSON.parse(text) as { dlq_count?: unknown };
        checks.push({
          name: "daemon-system",
          pass: true,
          detail: `GET /api/system -> 200 (dlq_count=${String(parsed.dlq_count ?? "?")})`,
        });
      } else {
        checks.push({
          name: "daemon-system",
          pass: false,
          detail: `GET /api/system -> HTTP ${res.status}`,
          hint: "Check CAC_DASHBOARD_PASSWORD and Cloudflare DLQ configuration (CAC_CF_DLQ_ID).",
        });
      }
    } catch (err) {
      checks.push({
        name: "daemon-system",
        pass: false,
        detail: err instanceof Error ? err.message : String(err),
        hint: "Check daemon logs (`fly logs`) — /api/system queries the broker DLQ.",
      });
    }
  }

  return checks;
}

/** Run all read-only health checks and return structured PASS/FAIL results. */
export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorCheck[]> {
  const env = opts.env ?? process.env;
  const cfg = loadConfig({ env, cwd: opts.cwd });
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const cfBase = (opts.cfBaseUrl ?? env.CAC_CF_API_URL ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
  const spritesBase = (opts.spritesBaseUrl ?? cfg.providers.sprites.apiUrl).replace(/\/+$/, "");
  const dashboardUrl = resolveDashboardUrl(cfg, env, opts.dashboardUrl);

  const [spritesCheck, cfChecks, daemonChecks] = await Promise.all([
    checkSprites(spritesBase, cfg.providers.sprites.token, timeoutMs),
    checkCloudflare(cfBase, cfg.broker.cloudflare.accountId, cfg.broker.cloudflare.apiToken, timeoutMs),
    checkDaemon(dashboardUrl, cfg.http.dashboardPassword, cfg.http.mcpPassword, timeoutMs),
  ]);

  return [spritesCheck, cfChecks.tokenCheck, cfChecks.wiringCheck, ...daemonChecks];
}
