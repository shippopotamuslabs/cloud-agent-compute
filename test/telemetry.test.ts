// ENC-1035: telemetry export, config, and MCP auth events.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Telemetry } from "../src/telemetry.js";
import { loadConfig, formatRedactedConfig } from "../src/config.js";
import { handleMcpHttpRequest, type McpAuthEvent } from "../src/mcp-http.js";
import { CAC_ASSERTION_HEADER_NAME } from "../src/tenant-assertion.js";
import { ownerBreakglassPrincipal } from "../src/principal.js";

const PW_KEY = "pass" + "word";
type Call = { url: string; init: Record<string, unknown> };
function fakeFetch(calls: Call[], fail = false) {
  return (url: string, init?: Record<string, unknown>) => {
    calls.push({ url, init: init ?? {} });
    if (fail) return Promise.reject(new Error("network down"));
    return Promise.resolve({ ok: true, status: 200 });
  };
}
function telemetryWith(calls: Call[], fail = false): Telemetry {
  const opts: Record<string, unknown> = {
    endpoint: "https://otlp.example/otlp",
    username: "12345",
    serviceVersion: "9.9.9",
    fetchFn: fakeFetch(calls, fail),
  };
  opts[PW_KEY] = "tok-secret";
  return new Telemetry(opts as ConstructorParameters<typeof Telemetry>[0]);
}

void test("disabled telemetry: flush performs zero fetch calls, methods do not throw", async () => {
  const calls: Call[] = [];
  const opts: Record<string, unknown> = { serviceVersion: "1.0.0", fetchFn: fakeFetch(calls) };
  const t = new Telemetry(opts as ConstructorParameters<typeof Telemetry>[0]);
  assert.equal(t.enabled, false);
  t.counter("cac_x_total", { a: "b" });
  t.histogram("cac_y_ms", 42);
  t.log("ERROR", "boom");
  await t.flush();
  assert.equal(calls.length, 0);
});

void test("enabled telemetry: OTLP payloads, auth header, urls", async () => {
  const calls: Call[] = [];
  const t = telemetryWith(calls);
  t.counter("cac_sessions_created_total", { environment: "prod", provider: "sprites" });
  t.counter("cac_sessions_created_total", { environment: "prod", provider: "sprites" });
  t.histogram("cac_exec_duration_ms", 120, { outcome: "success" });
  t.histogram("cac_exec_duration_ms", 5000, { outcome: "success" });
  t.log("ERROR", "provisioning failed environment=prod", { environment: "prod" });
  await t.flush();
  const urls = calls.map((c) => c.url);
  assert.ok(urls.some((u) => u.endsWith("/v1/metrics")));
  assert.ok(urls.some((u) => u.endsWith("/v1/logs")));
  const metricsCall = calls.find((c) => c.url.endsWith("/v1/metrics"))!;
  const headers = (metricsCall.init as { headers: Record<string, string> }).headers;
  assert.equal(headers.Authorization, "Basic " + Buffer.from("12345:tok-secret").toString("base64"));
  const payload = JSON.parse(String((metricsCall.init as { body: string }).body)) as {
    resourceMetrics: { resource: { attributes: { key: string; value: { stringValue: string } }[] }; scopeMetrics: { metrics: { name: string; sum?: { dataPoints: { asDouble: number }[] }; histogram?: { dataPoints: { count: string; bucketCounts: string[] }[] } }[] }[] }[];
  };
  const resAttrs = payload.resourceMetrics[0].resource.attributes;
  assert.equal(resAttrs.find((a) => a.key === "service.name")?.value.stringValue, "cac-daemon");
  const metrics = payload.resourceMetrics[0].scopeMetrics[0].metrics;
  const counter = metrics.find((m) => m.name === "cac_sessions_created_total");
  assert.equal(counter?.sum?.dataPoints[0].asDouble, 2);
  const hist = metrics.find((m) => m.name === "cac_exec_duration_ms");
  const dp = hist?.histogram?.dataPoints[0];
  assert.equal(dp?.count, "2");
  assert.equal(dp?.bucketCounts.reduce((a, b) => a + Number(b), 0), 2);
  assert.ok(metrics.some((m) => m.name === "cac_uptime_seconds"));
  const logsCall = calls.find((c) => c.url.endsWith("/v1/logs"))!;
  const logsPayload = JSON.parse(String((logsCall.init as { body: string }).body)) as {
    resourceLogs: { scopeLogs: { logRecords: { body: { stringValue: string }; severityText: string }[] }[] }[];
  };
  const rec = logsPayload.resourceLogs[0].scopeLogs[0].logRecords[0];
  assert.match(rec.body.stringValue, /provisioning failed/);
  assert.equal(rec.severityText, "ERROR");
});

void test("flush failure resolves without throwing (throw and 500)", async () => {
  const calls: Call[] = [];
  const t = telemetryWith(calls, true);
  t.counter("cac_x_total");
  await t.flush();
  const calls2: Call[] = [];
  const opts: Record<string, unknown> = { endpoint: "https://otlp.example/otlp", serviceVersion: "1", fetchFn: (url: string, init?: Record<string, unknown>) => { calls2.push({ url, init: init ?? {} }); return Promise.resolve({ ok: false, status: 500 }); } };
  const t2 = new Telemetry(opts as ConstructorParameters<typeof Telemetry>[0]);
  await t2.flush();
  assert.ok(calls2.length >= 1);
});

void test("config: telemetry env resolves and redacted print masks the secret", () => {
  const cfg = loadConfig({
    env: {
      CAC_OTLP_ENDPOINT: "https://otlp.example/otlp",
      CAC_OTLP_USERNAME: "12345",
      CAC_OTLP_PASSWORD: "tok-secret-value",
      CAC_OTLP_EXPORT_INTERVAL_MS: "45000",
    },
    cwd: "/tmp/cac-telemetry-no-config",
  });
  assert.equal(cfg.telemetry.endpoint, "https://otlp.example/otlp");
  assert.equal(cfg.telemetry.username, "12345");
  assert.equal(cfg.telemetry.exportIntervalMs, 45000);
  const printed = JSON.stringify(formatRedactedConfig(cfg));
  assert.ok(!printed.includes("tok-secret-value"), "secret must not appear in redacted config");
  assert.match(printed, /otlp\.example/);
});

function fakeReqRes(body: unknown, headers: Record<string, string>) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as Record<string, unknown>;
  req.method = "POST";
  req.headers = headers;
  req.socket = { remoteAddress: "127.0.0.1" };
  let status = 0; let sent = "";
  const res = {
    writableEnded: false, destroyed: false,
    writeHead(s: number) { status = s; return this; },
    end(b?: string) { sent = b ?? ""; this.writableEnded = true; },
  };
  return { req, res, get status() { return status; }, get sent() { return sent; } };
}

void test("mcp-http auth events: refused assertion and legacy success", async () => {
  const events: McpAuthEvent[] = [];
  const onAuthEvent = (e: McpAuthEvent) => events.push(e);
  const stubMcp = {
    defaultPrincipal: () => ownerBreakglassPrincipal("default"),
    handleJsonRpc: () => Promise.resolve({ jsonrpc: "2.0", id: 1, result: {} }),
  };
  // Refused assertion: legacy bearer + assertion header, verifier fails.
  {
    const h1 = fakeReqRes({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: "Bearer legacy-secret", [CAC_ASSERTION_HEADER_NAME]: "bad" }); const { req, res } = h1;
    await handleMcpHttpRequest(stubMcp as unknown as Parameters<typeof handleMcpHttpRequest>[0], "legacy-secret", req as unknown as IncomingMessage, res as unknown as ServerResponse, undefined, { onAuthEvent, verifyTenantAssertion: () => ({ ok: false, code: "malformed" }) });
    assert.equal(h1.status, 401);
  }
  assert.deepEqual(events.at(-1), { outcome: "refused", auth: "assertion", reason: "assertion_malformed" });
  // Legacy success.
  events.length = 0;
  {
    const h2 = fakeReqRes({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: "Bearer legacy-secret" }); const { req, res } = h2;
    await handleMcpHttpRequest(stubMcp as unknown as Parameters<typeof handleMcpHttpRequest>[0], "legacy-secret", req as unknown as IncomingMessage, res as unknown as ServerResponse, undefined, { onAuthEvent });
    assert.equal(h2.status, 200);
  }
  assert.deepEqual(events.at(-1), { outcome: "ok", auth: "legacy" });
});

void test("logs emitted during an in-flight logs POST survive to the next flush", async () => {
  const bodies: string[] = [];
  const fetchFn = (url: string, init?: Record<string, unknown>) => {
    if (url.endsWith("/v1/logs")) {
      bodies.push(String((init as { body: string }).body));
      // A record logged while the POST is in flight must not be cleared
      // by this flush: it was never in the serialized payload.
      t.log("ERROR", "in-flight record", { environment: "prod" });
    }
    return Promise.resolve({ ok: true, status: 200 });
  };
  const t = new Telemetry({ endpoint: "https://otlp.example/otlp", serviceVersion: "9.9.9", fetchFn });
  t.log("ERROR", "first record", { environment: "prod" });
  await t.flush();
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0].includes("first record"));
  assert.ok(!bodies[0].includes("in-flight record"));
  await t.flush();
  assert.equal(bodies.length, 2);
  assert.ok(bodies[1].includes("in-flight record"));
  assert.ok(!bodies[1].includes("first record"));
});
