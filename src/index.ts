// Daemon entrypoint: `node dist/index.js` serves the MCP tool surface on
// stdio. Data lives under CAC_DATA_DIR (default: ./.data in the cwd).
// Providers: local is always available; sprites activates only when
// SPRITES_TOKEN is present in the environment.

import { join } from "node:path";
import { Daemon } from "./daemon.js";
import { McpServer } from "./mcp.js";

const dataDir = process.env.CAC_DATA_DIR ?? join(process.cwd(), ".data");
const daemon = new Daemon({ dataDir });
daemon.start();

for (const p of daemon.providerStatus()) {
  process.stderr.write(
    `[cac] provider ${p.name}: ${p.available ? "available" : `unavailable (${p.reason})`}\n`,
  );
}
process.stderr.write(`[cac] data dir: ${dataDir}\n`);

const server = new McpServer(daemon);
await server.serveStdio();
await daemon.shutdown();
