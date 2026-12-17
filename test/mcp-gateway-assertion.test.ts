// Gateway tenant assertions (ENC-1031) on the MCP HTTP transport.
//  - the legacy bearer (service credential) + a valid
//    `x-cac-tenant-assertion` header executes the call as the asserted
//    tenant: its sessions are its own, other tenants' session ids read
//    as nonexistent
//  - an assertion without the service credential is refused; forged,
//    expired, wrong-audience, unknown-kid, malformed, and replayed
//    assertions are refused before any tool executes, each with its
//    typed error code
//  - a failed verification never burns the token's jti
//  - the previous keyring key verifies during rotation
//  - with no assertion secret configured, a presented assertion fails
//    closed while the direct bearer path stays exactly as before
//  - a present-but-empty assertion header fails closed as malformed;
//    it never downgrades the call to the break-glass principal
//  - an assertion presented with a per-user token is refused and
//    logged, never silently ignored
//  - the verifier enforces the documented lifetime: iat not
//    future-dated beyond the skew allowance, window at most the TTL

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { tenantPrincipal } from "../src/principal.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import {
  CAC_ASSERTION_AUDIENCE,
  CAC_ASSERTION_CLOCK_SKEW_MS,
  CAC_ASSERTION_HEADER_NAME,
  CAC_ASSERTION_TTL_MS,
  InMemoryAssertionReplayCache,
  assertionKeyringFromConfig,
  verifyTenantAssertion,
  type AssertionKeyring,
} from "../src/tenant-assertion.js";
import {
  EntitlementGate,
  type EntitlementClient,
  type EntitlementResult,
} from "../src/entitlement.js";

const DASH = "test-dashboard-password";
const MCP = "test-mcp-credential";
const CURRENT_SECRET = "test-assertion-secret-current";
const PREVIOUS_SECRET = "test-assertion-secret-previous";
const KEYRING: AssertionKeyring = {
  current: { kid: "k1", secret: CURRENT_SECRET },
  previous: { kid: "k0", secret: PREVIOUS_SECRET },
};

function fakeGate(answer: EntitlementResult): EntitlementGate {
  const client: EntitlementClient = { check: async () => answer };
  return new EntitlementGate({ client });
}

function base64UrlEncode(data: string | Buffer): string {
  const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Crafts an assertion token the way the gateway's signer does (test fixtures only). */
function craftAssertion(opts: {
  kid?: string;
  secret?: string;
  sub: string;
  aud?: string;
  iat?: number;
  exp?: number;
  jti?: string;
}): string {
  const now = Date.now();
  const header = base64UrlEncode(
    JSON.stringify({ alg: "HS256", typ: "cac-assertion", kid: opts.kid ?? "k1" }),
  );
  const payload = base64UrlEncode(
    JSON.stringify({
      sub: opts.sub,
      aud: opts.aud ?? CAC_ASSERTION_AUDIENCE,
      iat: opts.iat ?? now,
      exp: opts.exp ?? now + CAC_ASSERTION_TTL_MS,
      jti: opts.jti ?? randomUUID(),
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = createHmac("sha256", opts.secret ?? CURRENT_SECRET)
    .update(signingInput, "utf8")
    .digest();
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

interface Rig {
  base: string;
  daemon: Daemon;
  dash: RunningDashboard;
  cleanup: () => Promise<void>;
}

async function startRig(withKeyring: boolean): Promise<Rig> {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-gateway-assertion-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    entitlementGate: fakeGate("entitled"),
  });
  daemon.start();
  const dash = await startDashboard(daemon, {
    token: DASH,
    port: 0,
    mcp: {
      server: new McpServer(daemon),
      token: MCP,
      assertionKeyring: withKeyring ? KEYRING : null,
    },
  });
  return {
    base: `http://127.0.0.1:${dash.port}`,
    daemon,
    dash,
    cleanup: async () => {
      await dash.close();
      await daemon.shutdown();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function rpc(rig: Rig, body: unknown, opts: { credential?: string; assertion?: string } = {}) {
  return fetch(rig.base + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(opts.credential ? { authorization: `Bearer ${opts.credential}` } : {}),
      ...(opts.assertion ? { [CAC_ASSERTION_HEADER_NAME]: opts.assertion } : {}),
    },
    body: JSON.stringify(body),
  });
}

/** A gateway call: service credential + a freshly minted assertion for the tenant. */
function gateway(rig: Rig, body: unknown, tenant: string) {
  return rpc(rig, body, { credential: MCP, assertion: craftAssertion({ sub: tenant }) });
}

/**
 * POSTs with an exact assertion header value, including values the
 * `rpc` helper cannot express (empty, whitespace-only). Goes through
 * node:http so the value reaches the server exactly as written.
 */
function rpcRawAssertion(
  rig: Rig,
  body: unknown,
  opts: { credential?: string; assertionValue: string },
): Promise<{ status: number; json: any }> {
  const url = new URL(rig.base + "/mcp");
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": Buffer.byteLength(payload),
          ...(opts.credential ? { authorization: `Bearer ${opts.credential}` } : {}),
          [CAC_ASSERTION_HEADER_NAME]: opts.assertionValue,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          let json: any = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            /* non-JSON body */
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

async function toolCall(
  rig: Rig,
  id: number,
  name: string,
  args: Record<string, unknown>,
  tenant: string,
): Promise<{ text: string; isError: boolean; json: any }> {
  const r = await gateway(
    rig,
    { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
    tenant,
  );
  assert.equal(r.status, 200, `${name} http 200 for ${tenant}`);
  const b = (await r.json()) as { result: { content: { text: string }[]; isError?: boolean } };
  const text = String(b.result.content?.[0]?.text ?? "");
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* plain-text result */
  }
  return { text, isError: b.result.isError === true, json };
}

test(
  "gateway assertion: valid assertion executes as the asserted tenant, cross-tenant ids fail",
  { timeout: 120_000 },
  async () => {
    const rig = await startRig(true);
    try {
      // Tenant A creates and drives a session through the gateway.
      const created = await toolCall(rig, 1, "session.create", { project: "gateway-proof" }, "tenant-a");
      assert.equal(created.isError, false, created.text);
      const sid = String(created.json.session_id);
      assert.ok(sid.length > 0);
      const execd = await toolCall(
        rig,
        2,
        "session.exec",
        { session_id: sid, command: "echo as-tenant-a" },
        "tenant-a",
      );
      assert.equal(execd.isError, false, execd.text);
      assert.match(String(execd.json.stdout), /as-tenant-a/);

      // Lists are scoped: A sees the session, B sees nothing.
      const listA = await toolCall(rig, 3, "session.list", {}, "tenant-a");
      assert.equal(listA.isError, false, listA.text);
      assert.ok(
        (listA.json as { session_id: string }[]).some((s) => s.session_id === sid),
        "tenant A lists its own session",
      );
      const listB = await toolCall(rig, 4, "session.list", {}, "tenant-b");
      assert.equal(listB.isError, false, listB.text);
      assert.ok(
        !(listB.json as { session_id: string }[]).some((s) => s.session_id === sid),
        "tenant B does not list tenant A's session",
      );

      // Cross-tenant object access fails on the ownership check: B's
      // call against A's session id reads as nonexistence.
      const foreign = await toolCall(
        rig,
        5,
        "session.exec",
        { session_id: sid, command: "echo as-tenant-b" },
        "tenant-b",
      );
      assert.equal(foreign.isError, true, "cross-tenant exec must fail");
      assert.match(foreign.text, /no live session/);

      await toolCall(rig, 6, "session.stop", { session_id: sid }, "tenant-a");
    } finally {
      await rig.cleanup();
    }
  },
);

test("gateway assertion: refusals carry typed codes and burn no jti", { timeout: 60_000 }, async () => {
  const rig = await startRig(true);
  try {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error;

    // Assertion without the service credential: refused, never consulted.
    const noCredential = await rpc(rig, list, { assertion: craftAssertion({ sub: "tenant-a" }) });
    assert.equal(noCredential.status, 401);
    assert.equal(await errorOf(noCredential), "unauthorized: mcp token required");
    const wrongCredential = await rpc(rig, list, {
      credential: DASH,
      assertion: craftAssertion({ sub: "tenant-a" }),
    });
    assert.equal(wrongCredential.status, 401, "dashboard password plus assertion must not drive MCP");
    await wrongCredential.text();

    // Forged signature.
    const forged = await rpc(rig, list, {
      credential: MCP,
      assertion: craftAssertion({ sub: "tenant-a", secret: "forged-secret" }),
    });
    assert.equal(forged.status, 401);
    assert.equal(await errorOf(forged), "assertion_bad_signature");

    // Expired (window fully in the past).
    const past = Date.now() - CAC_ASSERTION_TTL_MS - 1000;
    const expired = await rpc(rig, list, {
      credential: MCP,
      assertion: craftAssertion({ sub: "tenant-a", iat: past, exp: past + CAC_ASSERTION_TTL_MS }),
    });
    assert.equal(expired.status, 401);
    assert.equal(await errorOf(expired), "assertion_expired");

    // Wrong audience.
    const wrongAud = await rpc(rig, list, {
      credential: MCP,
      assertion: craftAssertion({ sub: "tenant-a", aud: "someone-else" }),
    });
    assert.equal(wrongAud.status, 401);
    assert.equal(await errorOf(wrongAud), "assertion_wrong_audience");

    // Unknown kid.
    const unknownKid = await rpc(rig, list, {
      credential: MCP,
      assertion: craftAssertion({ sub: "tenant-a", kid: "k9" }),
    });
    assert.equal(unknownKid.status, 401);
    assert.equal(await errorOf(unknownKid), "assertion_unknown_kid");

    // Malformed.
    const malformed = await rpc(rig, list, { credential: MCP, assertion: "not-a-token" });
    assert.equal(malformed.status, 401);
    assert.equal(await errorOf(malformed), "assertion_malformed");

    // A failed verification does not burn the jti: the same jti on a
    // correctly signed token still verifies.
    const jti = randomUUID();
    const badFirst = await rpc(rig, list, {
      credential: MCP,
      assertion: craftAssertion({ sub: "tenant-a", secret: "forged-secret", jti }),
    });
    assert.equal(badFirst.status, 401);
    await badFirst.text();
    const goodSecond = await rpc(rig, list, {
      credential: MCP,
      assertion: craftAssertion({ sub: "tenant-a", jti }),
    });
    assert.equal(goodSecond.status, 200, "jti survives an earlier failed verification");
    await goodSecond.text();

    // Replay: one assertion, exactly one use.
    const once = craftAssertion({ sub: "tenant-a" });
    const first = await rpc(rig, list, { credential: MCP, assertion: once });
    assert.equal(first.status, 200);
    await first.text();
    const second = await rpc(rig, list, { credential: MCP, assertion: once });
    assert.equal(second.status, 401);
    assert.equal(await errorOf(second), "assertion_replayed");

    // Rotation: a token under the previous key verifies.
    const rotated = await rpc(rig, list, {
      credential: MCP,
      assertion: craftAssertion({ sub: "tenant-a", kid: "k0", secret: PREVIOUS_SECRET }),
    });
    assert.equal(rotated.status, 200, "previous key verifies during rotation");
    await rotated.text();
  } finally {
    await rig.cleanup();
  }
});

test(
  "gateway assertion: unconfigured keyring fails closed, direct path unaffected",
  { timeout: 60_000 },
  async () => {
    const rig = await startRig(false);
    try {
      const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
      const presented = await rpc(rig, list, {
        credential: MCP,
        assertion: craftAssertion({ sub: "tenant-a" }),
      });
      assert.equal(presented.status, 401);
      assert.equal(((await presented.json()) as { error: string }).error, "assertion_unconfigured");

      // Sean's direct path: service credential, no assertion, full surface.
      const direct = await rpc(rig, list, { credential: MCP });
      assert.equal(direct.status, 200);
      const body = (await direct.json()) as { result: { tools: { name: string }[] } };
      assert.ok(body.result.tools.some((t) => t.name === "session.create"));
    } finally {
      await rig.cleanup();
    }
  },
);

test("tenant assertion verifier: boundary and cache semantics", () => {
  const cache = new InMemoryAssertionReplayCache();
  const now = 1_700_000_000_000;
  const token = craftAssertion({ sub: "tenant-a", iat: now, exp: now + 1000, jti: "jti-1" });
  // exp == now is expired (the window is half-open).
  assert.deepEqual(verifyTenantAssertion(token, KEYRING, cache, now + 1000), {
    ok: false,
    code: "expired",
  });
  // The expired attempt burned nothing: inside the window it verifies,
  // and exactly once.
  assert.deepEqual(verifyTenantAssertion(token, KEYRING, cache, now + 999), {
    ok: true,
    tenantUid: "tenant-a",
    jti: "jti-1",
  });
  assert.deepEqual(verifyTenantAssertion(token, KEYRING, cache, now + 999), {
    ok: false,
    code: "replayed",
  });
  // Keyring construction: no current secret, no keyring.
  assert.equal(
    assertionKeyringFromConfig({ assertionKid: "k1", assertionKidPrevious: "k0" }),
    null,
  );
  assert.deepEqual(
    assertionKeyringFromConfig({
      assertionSecret: "s1",
      assertionSecretPrevious: "s0",
      assertionKid: "k1",
      assertionKidPrevious: "k0",
    }),
    { current: { kid: "k1", secret: "s1" }, previous: { kid: "k0", secret: "s0" } },
  );
});

test(
  "gateway assertion: present-but-empty assertion header fails closed",
  { timeout: 60_000 },
  async () => {
    const rig = await startRig(true);
    try {
      const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

      // Empty header value with the service credential: the header is
      // present, so this is a presented assertion and the verifier
      // refuses it as malformed. It must never fall through to the
      // owner break-glass principal (which would answer 200).
      const empty = await rpcRawAssertion(rig, list, { credential: MCP, assertionValue: "" });
      assert.equal(empty.status, 401);
      assert.equal(empty.json?.error, "assertion_malformed");

      // Whitespace-only value: Node trims it to the empty string on
      // the way in; presence, not the value, decides the branch.
      const whitespace = await rpcRawAssertion(rig, list, {
        credential: MCP,
        assertionValue: "   ",
      });
      assert.equal(whitespace.status, 401);
      assert.equal(whitespace.json?.error, "assertion_malformed");

      // The direct path still works when the header is truly absent.
      const direct = await rpc(rig, list, { credential: MCP });
      assert.equal(direct.status, 200);
      await direct.text();
    } finally {
      await rig.cleanup();
    }
  },
);

test(
  "gateway assertion: assertion presented with a per-user token is refused and logged",
  { timeout: 60_000 },
  async () => {
    const rig = await startRig(true);
    try {
      const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
      const minted = rig.daemon.createMcpToken(tenantPrincipal("tenant-a"), "gateway regression");

      // The per-user token alone still drives its owner's surface.
      const alone = await rpc(rig, list, { credential: minted.token });
      assert.equal(alone.status, 200);
      await alone.text();

      // The same token plus an assertion header: the assertion is
      // honored only behind the service credential, so the call is
      // refused with a security event instead of silently running as
      // the token owner's tenant.
      const captured: string[] = [];
      const originalWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
        captured.push(String(chunk));
        return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stderr.write;
      let withAssertion: Response;
      try {
        withAssertion = await rpc(rig, list, {
          credential: minted.token,
          assertion: craftAssertion({ sub: "tenant-b" }),
        });
      } finally {
        process.stderr.write = originalWrite;
      }
      assert.equal(withAssertion.status, 401);
      assert.equal(
        ((await withAssertion.json()) as { error: string }).error,
        "assertion_without_service_credential",
      );
      assert.ok(
        captured.some((line) => line.includes("assertion_without_service_credential")),
        "the refusal logs a security event",
      );
    } finally {
      await rig.cleanup();
    }
  },
);

test("tenant assertion verifier: lifetime bounds are enforced", () => {
  const cache = new InMemoryAssertionReplayCache();
  const now = 1_700_000_000_000;

  // Future-dated iat beyond the skew allowance: refused as malformed.
  const future = craftAssertion({
    sub: "tenant-a",
    iat: now + CAC_ASSERTION_CLOCK_SKEW_MS + 1,
    exp: now + CAC_ASSERTION_CLOCK_SKEW_MS + 1 + CAC_ASSERTION_TTL_MS,
    jti: "jti-future",
  });
  assert.deepEqual(verifyTenantAssertion(future, KEYRING, cache, now), {
    ok: false,
    code: "malformed",
  });

  // iat inside the skew allowance verifies (ordinary clock drift
  // between the gateway host and the daemon host).
  const drifted = craftAssertion({
    sub: "tenant-a",
    iat: now + CAC_ASSERTION_CLOCK_SKEW_MS,
    exp: now + CAC_ASSERTION_CLOCK_SKEW_MS + 1000,
    jti: "jti-drift",
  });
  assert.deepEqual(verifyTenantAssertion(drifted, KEYRING, cache, now), {
    ok: true,
    tenantUid: "tenant-a",
    jti: "jti-drift",
  });

  // Over-long window: a correctly signed token living past the TTL is
  // refused as malformed, and the refusal burns no jti, so a
  // well-formed token carrying the same jti still verifies.
  const overLong = craftAssertion({
    sub: "tenant-a",
    iat: now,
    exp: now + CAC_ASSERTION_TTL_MS + 1,
    jti: "jti-long",
  });
  assert.deepEqual(verifyTenantAssertion(overLong, KEYRING, cache, now), {
    ok: false,
    code: "malformed",
  });
  const wellFormed = craftAssertion({
    sub: "tenant-a",
    iat: now,
    exp: now + CAC_ASSERTION_TTL_MS,
    jti: "jti-long",
  });
  assert.deepEqual(verifyTenantAssertion(wellFormed, KEYRING, cache, now), {
    ok: true,
    tenantUid: "tenant-a",
    jti: "jti-long",
  });
});
