// ENC-800: entitlement gate and HTTP client contract, plus the daemon
// session.create gate. Fakes over mocks; no network. The HTTP mapping
// tests use a stub fetchFn against the documented Enclave contract:
// 200 {entitled} definitive, 404 not entitled, everything else unavailable.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EntitlementDeniedError,
  EntitlementGate,
  HttpEntitlementClient,
  type EntitlementClient,
  type EntitlementResult,
} from "../src/entitlement.js";
import type { Principal } from "../src/principal.js";
import { formatRedactedConfig, loadConfig } from "../src/config.js";
import { Daemon } from "../src/daemon.js";
import { alwaysOpenLedgerGate } from "./helpers/usage-ledger.js";

const TENANT: Principal = { kind: "tenant", tenantId: "uid-1", uid: "uid-1" };
const BREAKGLASS: Principal = { kind: "owner-breakglass", tenantId: "owner-tenant" };

function fakeClient(
  answer: EntitlementResult | (() => Promise<EntitlementResult>),
): EntitlementClient & { calls: number } {
  const client: EntitlementClient & { calls: number } = {
    calls: 0,
    check: async () => {
      client.calls += 1;
      return typeof answer === "function" ? answer() : answer;
    },
  };
  return client;
}

async function rejectsGate(promise: Promise<unknown>, reason: string): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof EntitlementDeniedError, `expected EntitlementDeniedError, got ${String(err)}`);
    assert.equal(err.reason, reason);
    return true;
  });
}

function fakeResponse(status: number, body: unknown): Response {
  return {
    status,
    json: async () => {
      if (body instanceof Error) throw body;
      return body;
    },
  } as unknown as Response;
}

test("entitlement gate: entitled allows, not-entitled denies, client throw denies unavailable", async () => {
  await new EntitlementGate({ client: fakeClient("entitled") }).assertEntitled(TENANT);

  await rejectsGate(
    new EntitlementGate({ client: fakeClient("not-entitled") }).assertEntitled(TENANT),
    "not-entitled",
  );

  const throwing: EntitlementClient = {
    check: async () => {
      throw new Error("client down");
    },
  };
  await rejectsGate(new EntitlementGate({ client: throwing }).assertEntitled(TENANT), "unavailable");
});

test("entitlement http client: 200 definitive, 404 not-entitled, 500 and malformed body unavailable", async () => {
  const withFetch = (res: Response) =>
    new HttpEntitlementClient("https://ent.example/check", {
      fetchFn: (async () => res) as unknown as typeof fetch,
    });
  assert.equal(await withFetch(fakeResponse(200, { entitled: true })).check("u", "t"), "entitled");
  assert.equal(await withFetch(fakeResponse(200, { entitled: false })).check("u", "t"), "not-entitled");
  assert.equal(await withFetch(fakeResponse(404, { error: "unknown" })).check("u", "t"), "not-entitled");
  assert.equal(await withFetch(fakeResponse(500, { entitled: true })).check("u", "t"), "unavailable");
  assert.equal(
    await withFetch(fakeResponse(200, new Error("bad json"))).check("u", "t"),
    "unavailable",
    "malformed JSON body is unavailable",
  );
  assert.equal(
    await withFetch(fakeResponse(200, { nope: 1 })).check("u", "t"),
    "unavailable",
    "200 without an entitled boolean is malformed",
  );
});

test("entitlement http client: posts uid and tenantId with bearer token when configured", async () => {
  let seenUrl: unknown;
  let seenInit: { method?: string; headers?: Record<string, string>; body?: string } | undefined;
  const client = new HttpEntitlementClient("https://ent.example/check/", {
    token: "fake-entitlement-token",
    fetchFn: (async (url: unknown, init: unknown) => {
      seenUrl = url;
      seenInit = init as typeof seenInit;
      return fakeResponse(200, { entitled: true });
    }) as unknown as typeof fetch,
  });
  assert.equal(await client.check("uid-9", "uid-9"), "entitled");
  assert.equal(seenUrl, "https://ent.example/check");
  assert.equal(seenInit?.method, "POST");
  assert.equal(seenInit?.headers?.authorization, "Bearer fake-entitlement-token");
  assert.deepEqual(JSON.parse(seenInit?.body ?? "{}"), { uid: "uid-9", tenantId: "uid-9" });
});

test("entitlement http client: abort timeout maps to unavailable", async () => {
  const client = new HttpEntitlementClient("https://ent.example/check", {
    timeoutMs: 10,
    fetchFn: ((_url: unknown, init: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch,
  });
  assert.equal(await client.check("u", "t"), "unavailable");
});

test("entitlement gate: override uid and break-glass pass with the client down", async () => {
  const down = fakeClient("unavailable");
  const gate = new EntitlementGate({ client: down, overrideUids: ["uid-1"] });
  await gate.assertEntitled(TENANT);
  assert.equal(down.calls, 0, "override is consulted before the client");

  const throwing: EntitlementClient & { calls: number } = {
    calls: 0,
    check: async () => {
      throwing.calls += 1;
      throw new Error("down");
    },
  };
  await new EntitlementGate({ client: throwing }).assertEntitled(BREAKGLASS);
  assert.equal(throwing.calls, 0, "break-glass bypasses the client");
});

test("entitlement gate: no client configured denies tenants (fail closed) and allows break-glass", async () => {
  const gate = new EntitlementGate({});
  await rejectsGate(gate.assertEntitled(TENANT), "unavailable");
  await gate.assertEntitled(BREAKGLASS);
});

test("entitlement gate: definitive answers cache within TTL; unavailable is never cached", async () => {
  let nowMs = 1_000_000;
  const entitled = fakeClient("entitled");
  const gate = new EntitlementGate({ client: entitled, cacheTtlMs: 1000, now: () => nowMs });
  await gate.assertEntitled(TENANT);
  await gate.assertEntitled(TENANT);
  assert.equal(entitled.calls, 1, "second check within TTL uses the cache");
  nowMs += 1001;
  await gate.assertEntitled(TENANT);
  assert.equal(entitled.calls, 2, "check after TTL expiry re-asks the client");

  const denied = fakeClient("not-entitled");
  const denyGate = new EntitlementGate({ client: denied, cacheTtlMs: 1000, now: () => nowMs });
  await rejectsGate(denyGate.assertEntitled(TENANT), "not-entitled");
  await rejectsGate(denyGate.assertEntitled(TENANT), "not-entitled");
  assert.equal(denied.calls, 1, "not-entitled is a definitive answer and caches");

  let attempts = 0;
  const flaky: EntitlementClient = {
    check: async () => {
      attempts += 1;
      return attempts === 1 ? "unavailable" : "entitled";
    },
  };
  const flakyGate = new EntitlementGate({ client: flaky, cacheTtlMs: 60_000, now: () => nowMs });
  await rejectsGate(flakyGate.assertEntitled(TENANT), "unavailable");
  await flakyGate.assertEntitled(TENANT);
  assert.equal(attempts, 2, "unavailable denies now and retries on the next call");
});

test("entitlement config: defaults, env and cac.json loading, redacted print", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cac-ent-cfg-"));
  try {
    const defaults = loadConfig({ cwd, env: {} });
    assert.equal(defaults.firebase.projectId, "enclave-497101");
    assert.equal(defaults.entitlement.url, undefined);
    assert.equal(defaults.entitlement.token, undefined);
    assert.deepEqual(defaults.entitlement.overrideUids, []);
    assert.equal(defaults.entitlement.timeoutMs, 2000);
    assert.equal(defaults.entitlement.cacheTtlMs, 60_000);

    const fromEnv = loadConfig({
      cwd,
      env: {
        CAC_FIREBASE_PROJECT_ID: "my-project",
        CAC_ENTITLEMENT_URL: "https://ent.example/check",
        CAC_ENTITLEMENT_TOKEN: "SUPER-SECRET-ENT",
        CAC_ENTITLEMENT_OVERRIDE_UIDS: " uid-a, uid-b ,, uid-c ",
        CAC_ENTITLEMENT_TIMEOUT_MS: "3500",
        CAC_ENTITLEMENT_CACHE_TTL_MS: "45000",
      },
    });
    assert.equal(fromEnv.firebase.projectId, "my-project");
    assert.equal(fromEnv.entitlement.url, "https://ent.example/check");
    assert.equal(fromEnv.entitlement.token, "SUPER-SECRET-ENT");
    assert.deepEqual(fromEnv.entitlement.overrideUids, ["uid-a", "uid-b", "uid-c"]);
    assert.equal(fromEnv.entitlement.timeoutMs, 3500);
    assert.equal(fromEnv.entitlement.cacheTtlMs, 45000);

    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({
        firebase: { projectId: "file-project" },
        entitlement: {
          url: "https://file.example/check",
          token: "SUPER-SECRET-FILE",
          overrideUids: [" uid-file "],
          timeoutMs: 1234,
          cacheTtlMs: 2345,
        },
      }),
    );
    const fromFile = loadConfig({ cwd, env: {} });
    assert.equal(fromFile.firebase.projectId, "file-project");
    assert.equal(fromFile.entitlement.url, "https://file.example/check");
    assert.deepEqual(fromFile.entitlement.overrideUids, ["uid-file"]);
    assert.equal(fromFile.entitlement.timeoutMs, 1234);
    assert.equal(fromFile.entitlement.cacheTtlMs, 2345);

    const redacted = formatRedactedConfig(fromEnv);
    const serialized = JSON.stringify(redacted);
    assert.doesNotMatch(serialized, /SUPER-SECRET-ENT/);
    assert.doesNotMatch(serialized, /uid-a/);
    assert.equal((redacted.entitlement as any).token, "***");
    assert.equal((redacted.entitlement as any).overrideUids, "set (n=3)");
    assert.equal((redacted.entitlement as any).url, "https://ent.example/check");
    assert.equal((redacted.firebase as any).projectId, "my-project");

    assert.throws(
      () => loadConfig({ cwd, env: { CAC_ENTITLEMENT_TIMEOUT_MS: "abc" } }),
      /CAC_ENTITLEMENT_TIMEOUT_MS/,
    );
    // The project id binds the Firebase verifier's audience and
    // issuer checks, so separators in it are a config error, not a
    // value to sanitize downstream.
    assert.throws(
      () => loadConfig({ cwd, env: { CAC_FIREBASE_PROJECT_ID: "evil; script-src *" } }),
      /firebase projectId/,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("daemon gate: tenant principal with a denying gate rejects before provider work; break-glass proceeds", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-ent-deny-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    entitlementGate: new EntitlementGate({ client: fakeClient("unavailable") }),
  });
  daemon.start();
  try {
    await rejectsGate(daemon.createSession({ principal: TENANT }), "unavailable");
    assert.equal(daemon.listSessionStates(BREAKGLASS).length, 0, "no session and no provider work happened");

    // Break-glass bypasses the spend gate by design, even with the same denying gate.
    const created = await daemon.createSession({ principal: BREAKGLASS, project: "gate-bg" });
    assert.ok(created.session_id);
    await daemon.stopSession(created.session_id, BREAKGLASS);
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("daemon gate: tenant principal with an entitled gate proceeds to session creation", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-ent-ok-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    entitlementGate: new EntitlementGate({ client: fakeClient("entitled") }),
    usageLedgerGate: alwaysOpenLedgerGate(),
  });
  daemon.start();
  try {
    const created = await daemon.createSession({ principal: TENANT, project: "gate-ok" });
    assert.ok(created.session_id);
    await daemon.stopSession(created.session_id, TENANT);
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
