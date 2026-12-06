// Daemon entrypoint: `node dist/index.js` serves the MCP tool surface on
// stdio. Data lives under CAC_DATA_DIR (default: ./.data in the cwd).
// Providers: local is always available; sprites activates only when
// SPRITES_TOKEN is present in the environment.
//
// Dashboard (Phase 2): if CAC_DASHBOARD_TOKEN is set, a read-only HTTP
// dashboard is served on CAC_DASHBOARD_PORT (default 8734, loopback only).
// No token => no dashboard listener at all. Open it in a browser via
//   http://127.0.0.1:8734/?token=<CAC_DASHBOARD_TOKEN>
// (the token is exchanged for an HttpOnly cookie and stripped from the URL).

import { join } from "node:path";
import { Daemon } from "./daemon.js";
import { McpServer } from "./mcp.js";
import { startDashboard, type RunningDashboard } from "./dashboard.js";

const dataDir = process.env.CAC_DATA_DIR ?? join(process.cwd(), ".data");
const daemon = new Daemon({ dataDir });
daemon.start();

for (const p of daemon.providerStatus()) {
  process.stderr.write(
    `[cac] provider ${p.name}: ${p.available ? "available" : `unavailable (${p.reason})`}\n`,
  );
}
process.stderr.write(`[cac] data dir: ${dataDir}\n`);

const mcpServer = new McpServer(daemon);

let dashboard: RunningDashboard | null = null;
const dashboardToken = process.env.CAC_DASHBOARD_TOKEN;
if (dashboardToken) {
  const port = Number.parseInt(process.env.CAC_DASHBOARD_PORT ?? "8734", 10);
  // Default bind stays loopback. CAC_DASHBOARD_HOST=0.0.0.0 is for hosts
  // whose ingress proxy reaches the process over a private interface
  // (Fly Machines): the proxy is then the only public door, and the token
  // gate still applies to every request.
  const host = process.env.CAC_DASHBOARD_HOST;
  // MCP-over-HTTP mounts on the same HTTP server when CAC_MCP_TOKEN is set;
  // it carries its own bearer credential, separate from the dashboard's.
  const mcpToken = process.env.CAC_MCP_TOKEN;
  dashboard = await startDashboard(daemon, {
    token: dashboardToken,
    port,
    host,
    mcp: mcpToken ? { server: mcpServer, token: mcpToken } : undefined,
  });
  process.stderr.write(`[cac] dashboard: http://${host ?? "127.0.0.1"}:${dashboard.port}/ (token auth, read-only)\n`);
  process.stderr.write(
    mcpToken
      ? `[cac] mcp http: http://${host ?? "127.0.0.1"}:${dashboard.port}/mcp (bearer auth)\n`
      : "[cac] mcp http: disabled (CAC_MCP_TOKEN not set)\n",
  );
} else {
  process.stderr.write("[cac] dashboard: disabled (CAC_DASHBOARD_TOKEN not set)\n");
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
