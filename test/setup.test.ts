// Workstream 3: `cac setup` CLI and Cloudflare Queues provisioning tests against a mock HTTP API.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureCloudflareQueues, REQUIRED_CONSUMER_SETTINGS } from "../src/setup.js";

const execFileAsync = promisify(execFile);
const SETUP_CLI = fileURLToPath(new URL("../src/setup-cli.js", import.meta.url));
const REPO_FLY_TOML = fileURLToPath(new URL("../../fly.toml", import.meta.url));

interface FakeQueueRecord {
  queue_id: string;
  queue_name: string;
}

interface FakeConsumerRecord {
  consumer_id: string;
  type: string;
  dead_letter_queue: string;
  settings: Record<string, unknown>;
}

async function startMockCfApi(): Promise<{
  server: Server;
  baseUrl: string;
  queues: FakeQueueRecord[];
  consumers: Map<string, FakeConsumerRecord[]>;
  requests: { method: string; path: string; auth: string | undefined; body: unknown }[];
}> {
  const queues: FakeQueueRecord[] = [];
  const consumers = new Map<string, FakeConsumerRecord[]>();
  const requests: { method: string; path: string; auth: string | undefined; body: unknown }[] = [];
  let seq = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push({ method: req.method!, path: url.pathname, auth: req.headers.authorization, body });

      const reply = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      const queuesMatch = url.pathname.match(/^\/client\/v4\/accounts\/([^/]+)\/queues$/);
      if (queuesMatch) {
        if (req.method === "GET") {
          reply(200, { success: true, errors: [], result: queues });
          return;
        }
        if (req.method === "POST") {
          const name = String((body as { queue_name?: string }).queue_name ?? "");
          const rec: FakeQueueRecord = { queue_id: `qid-${++seq}-${name}`, queue_name: name };
          queues.push(rec);
          consumers.set(rec.queue_id, []);
          reply(200, { success: true, errors: [], result: rec });
          return;
        }
      }

      const consumersMatch = url.pathname.match(/^\/client\/v4\/accounts\/([^/]+)\/queues\/([^/]+)\/consumers$/);
      if (consumersMatch) {
        const qid = decodeURIComponent(consumersMatch[2]);
        const list = consumers.get(qid) ?? [];
        if (req.method === "GET") {
          reply(200, { success: true, errors: [], result: list });
          return;
        }
        if (req.method === "POST") {
          const b = body as FakeConsumerRecord;
          const rec: FakeConsumerRecord = {
            consumer_id: `cid-${++seq}`,
            type: b.type,
            dead_letter_queue: b.dead_letter_queue,
            settings: b.settings,
          };
          list.push(rec);
          consumers.set(qid, list);
          reply(200, { success: true, errors: [], result: rec });
          return;
        }
      }

      reply(404, { success: false, errors: [{ code: 7003, message: "not found" }] });
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { server, baseUrl: `http://127.0.0.1:${port}/client/v4`, queues, consumers, requests };
}

test("ensureCloudflareQueues creates DLQ, main queue, and http_pull consumer, then reuses idempotently", async () => {
  const cf = await startMockCfApi();
  try {
    const first = await ensureCloudflareQueues({
      accountId: "acct-test",
      apiToken: "cf-tok-test",
      baseUrl: cf.baseUrl,
    });
    assert.equal(first.dlqAction, "created");
    assert.equal(first.queueAction, "created");
    assert.equal(first.consumerAction, "created");
    assert.deepEqual(
      cf.queues.map((q) => q.queue_name),
      ["cac-events-dlq", "cac-events"],
    );
    const mainConsumers = cf.consumers.get(first.queueId)!;
    assert.equal(mainConsumers.length, 1);
    assert.equal(mainConsumers[0].type, "http_pull");
    assert.equal(mainConsumers[0].dead_letter_queue, "cac-events-dlq");
    assert.deepEqual(mainConsumers[0].settings, REQUIRED_CONSUMER_SETTINGS);

    const postCountAfterFirst = cf.requests.filter((r) => r.method === "POST").length;
    assert.equal(postCountAfterFirst, 3);

    // Second run must reuse everything with zero POSTs.
    const second = await ensureCloudflareQueues({
      accountId: "acct-test",
      apiToken: "cf-tok-test",
      baseUrl: cf.baseUrl,
    });
    assert.equal(second.dlqAction, "reused");
    assert.equal(second.queueAction, "reused");
    assert.equal(second.consumerAction, "reused");
    assert.equal(second.queueId, first.queueId);
    assert.equal(second.dlqId, first.dlqId);
    assert.equal(cf.requests.filter((r) => r.method === "POST").length, postCountAfterFirst);

    // Mismatched existing consumer must fail loudly.
    mainConsumers[0].settings = { ...mainConsumers[0].settings, max_retries: 1 };
    await assert.rejects(
      () => ensureCloudflareQueues({ accountId: "acct-test", apiToken: "cf-tok-test", baseUrl: cf.baseUrl }),
      /does not match expected settings/,
    );
  } finally {
    cf.server.close();
  }
});

test("cac setup CLI renders fly.toml from template, prints passwords once, and leaves repo fly.toml untouched", async () => {
  const cf = await startMockCfApi();
  const dir = mkdtempSync(join(tmpdir(), "cac-setup-cli-"));
  const repoFlyBefore = readFileSync(REPO_FLY_TOML, "utf8");
  try {
    writeFileSync(
      join(dir, "cac.json"),
      JSON.stringify({
        tenantId: "team-alpha",
        dataDir: "/data",
        http: { port: 8799 },
      }),
    );

    const outToml = join(dir, "generated.fly.toml");
    const env = {
      ...process.env,
      CAC_CF_ACCOUNT_ID: "acct-123",
      CAC_CF_API_TOKEN: "secret-cf-token",
      SPRITES_TOKEN: "secret-sprites-token",
    };

    const { stdout } = await execFileAsync(
      process.execPath,
      [SETUP_CLI, "--app", "my-cac-app", "--region", "iad", "--out", outToml, "--cf-api-url", cf.baseUrl],
      { cwd: dir, env },
    );

    // Rendered fly.toml has no placeholders and no secrets.
    const rendered = readFileSync(outToml, "utf8");
    assert.doesNotMatch(rendered, /\{\{/);
    assert.match(rendered, /app = "my-cac-app"/);
    assert.match(rendered, /primary_region = "iad"/);
    assert.match(rendered, /image = "ghcr\.io\/shippopotamuslabs\/cloud-agent-compute:latest"/);
    assert.match(rendered, /CAC_CF_ACCOUNT_ID = "acct-123"/);
    assert.match(rendered, /CAC_TENANT_ID = "team-alpha"/);
    assert.match(rendered, /CAC_DASHBOARD_PORT = "8799"/);
    assert.match(rendered, /internal_port = 8799/);
    assert.doesNotMatch(rendered, /secret-cf-token|secret-sprites-token/);

    // Printed commands use NEW password names and print each generated password ONCE, labeled SAVE IT NOW.
    assert.match(stdout, /SAVE IT NOW/i);
    assert.match(stdout, /fly apps create 'my-cac-app'/);
    assert.match(stdout, /fly volumes create cac_data --size 1 --region 'iad' -a 'my-cac-app'/);
    assert.match(stdout, /fly secrets set -a 'my-cac-app'/);
    assert.match(stdout, /fly deploy -a 'my-cac-app'/);

    const dashMatch = stdout.match(/CAC_DASHBOARD_PASSWORD='([a-f0-9]{48})'/);
    const mcpMatch = stdout.match(/CAC_MCP_PASSWORD='([a-f0-9]{48})'/);
    assert.ok(dashMatch, `expected 48-hex CAC_DASHBOARD_PASSWORD in stdout:\n${stdout}`);
    assert.ok(mcpMatch, `expected 48-hex CAC_MCP_PASSWORD in stdout:\n${stdout}`);
    const dashPw = dashMatch[1];
    const mcpPw = mcpMatch[1];
    assert.notEqual(dashPw, mcpPw);
    assert.equal(stdout.split(dashPw).length - 1, 1, "dashboard password must appear exactly once");
    assert.equal(stdout.split(mcpPw).length - 1, 1, "MCP password must appear exactly once");
    assert.equal(rendered.includes(dashPw), false, "dashboard password must not be written to fly.toml");
    assert.equal(rendered.includes(mcpPw), false, "MCP password must not be written to fly.toml");

    // Refuses to overwrite existing target file without --force.
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [SETUP_CLI, "--app", "my-cac-app", "--region", "iad", "--out", outToml, "--cf-api-url", cf.baseUrl],
          { cwd: dir, env },
        ),
      /already exists/,
    );

    assert.equal(readFileSync(REPO_FLY_TOML, "utf8"), repoFlyBefore, "committed fly.toml must not be modified");
  } finally {
    cf.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
