// Daemon entrypoint: `node dist/index.js` serves the MCP tool surface on
// stdio. Data lives under CAC_DATA_DIR (default: ./.data in the cwd).
// Providers: local is always available; sprites activates only when
// SPRITES_TOKEN is present in the environment.
//
// Dashboard (Phase 2): if CAC_DASHBOARD_PASSWORD (or deprecated
// CAC_DASHBOARD_TOKEN) is set, a read-only HTTP dashboard is served on
// CAC_DASHBOARD_PORT (default 8734, loopback only). No password => no
// dashboard listener at all. Open it in a browser via
//   http://127.0.0.1:8734/?token=<CAC_DASHBOARD_PASSWORD>
// (the password is exchanged for an HttpOnly cookie and stripped from the URL).

import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Daemon } from "./daemon.js";
import { McpServer } from "./mcp.js";
import { startDashboard, type RunningDashboard } from "./dashboard.js";
import { CloudflareQueuesBroker } from "./cf-broker.js";
import { resolveEnvWithDeprecation } from "./env.js";
import type { Broker } from "./broker.js";

// Broker selection (step 4): CAC_BROKER=cloudflare routes the event bus
// through Cloudflare Queues; anything else keeps the local SQLite broker.
// Cloudflare config comes from the environment; the token may also be
// read from a file (CAC_CF_TOKEN_FILE) like the Sprites credential.
function buildBroker(): { broker: Broker | undefined; label: string } {
  if (process.env.CAC_BROKER !== "cloudflare") return { broker: undefined, label: "local" };
  const token =
    process.env.CAC_CF_API_TOKEN ??
    (process.env.CAC_CF_TOKEN_FILE ? readFileSync(process.env.CAC_CF_TOKEN_FILE, "utf8").trim() : undefined);
  const accountId = process.env.CAC_CF_ACCOUNT_ID;
  const queueId = process.env.CAC_CF_QUEUE_ID;
  if (!token || !accountId || !queueId) {
    throw new Error(
      "CAC_BROKER=cloudflare requires CAC_CF_API_TOKEN (or CAC_CF_TOKEN_FILE), CAC_CF_ACCOUNT_ID and CAC_CF_QUEUE_ID",
    );
  }
  return {
    broker: new CloudflareQueuesBroker({
      accountId,
      queueId,
      dlqId: process.env.CAC_CF_DLQ_ID,
      token,
    }),
    label: "cloudflare-queues",
  };
}

const dataDir = process.env.CAC_DATA_DIR ?? join(process.cwd(), ".data");
const { broker, label: brokerLabel } = buildBroker();
const daemon = new Daemon({ dataDir, broker });
daemon.start();
process.stderr.write(`[cac] broker: ${brokerLabel}\n`);

for (const p of daemon.providerStatus()) {
  process.stderr.write(
    `[cac] provider ${p.name}: ${p.available ? "available" : `unavailable (${p.reason})`}\n`,
  );
}
process.stderr.write(`[cac] data dir: ${dataDir}\n`);

const mcpServer = new McpServer(daemon);

let dashboard: RunningDashboard | null = null;
const dashboardPassword = resolveEnvWithDeprecation(
  process.env,
  "CAC_DASHBOARD_PASSWORD",
  "CAC_DASHBOARD_TOKEN",
);
if (dashboardPassword) {
  const port = Number.parseInt(process.env.CAC_DASHBOARD_PORT ?? "8734", 10);
  // Default bind stays loopback. CAC_DASHBOARD_HOST=0.0.0.0 is for hosts
  // whose ingress proxy reaches the process over a private interface
  // (Fly Machines): the proxy is then the only public door, and the token
  // gate still applies to every request.
  const host = process.env.CAC_DASHBOARD_HOST;
  // MCP-over-HTTP mounts on the same HTTP server when CAC_MCP_PASSWORD is set;
  // it carries its own bearer credential, separate from the dashboard's.
  const mcpPassword = resolveEnvWithDeprecation(process.env, "CAC_MCP_PASSWORD", "CAC_MCP_TOKEN");
  dashboard = await startDashboard(daemon, {
    token: dashboardPassword,
    port,
    host,
    mcp: mcpPassword ? { server: mcpServer, token: mcpPassword } : undefined,
  });
  process.stderr.write(`[cac] dashboard: http://${host ?? "127.0.0.1"}:${dashboard.port}/ (password auth, read-only)\n`);
  process.stderr.write(
    mcpPassword
      ? `[cac] mcp http: http://${host ?? "127.0.0.1"}:${dashboard.port}/mcp (bearer auth)\n`
      : "[cac] mcp http: disabled (CAC_MCP_PASSWORD not set)\n",
  );
} else {
  process.stderr.write("[cac] dashboard: disabled (CAC_DASHBOARD_PASSWORD not set)\n");
}

if (process.env.CAC_NO_STDIO === "1") {
  // Service mode (e.g. running as a Sprites service): no stdio client will
  // ever attach, and serveStdio() resolves the moment stdin hits EOF, which
  // would shut the daemon down immediately. Park forever instead; the
  // dashboard server and the wake pump keep the event loop busy, and the
  // process ends only when the service is stopped.
  process.stderr.write("[cac] stdio MCP: disabled (CAC_NO_STDIO=1, service mode)\n");
  await new Promise(() => {});
} else {
  await mcpServer.serveStdio();
}
if (dashboard) await dashboard.close();
await daemon.shutdown();
