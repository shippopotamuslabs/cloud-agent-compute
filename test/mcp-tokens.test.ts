// ENC-803 per-user MCP tokens: mint/list/revoke lifecycle through the
// dashboard API, digest-only storage, per-tenant resolution on /mcp,
// byte-identical cross-tenant 404s, immediate revocation, last-used
// stamping, the legacy owner break-glass bearer, and rotation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword } from "../src/password.js";
import { FirebaseIdTokenVerifier, type FirebaseJwk } from "../src/firebase-auth.js";
import { ownerBreakglassPrincipal, type Principal } from "../src/principal.js";
import { sha256Hex } from "../src/store.js";
import { EntitlementGate, type EntitlementClient } from "../src/entitlement.js";

const PROJECT = "enclave-497101";
const KID = "test-kid";
const OWNER_TENANT = "owner-tenant";
const PASSWORD = "owner-password-123";
const WAKE_TOKEN = "wake-machine-token-abc";
const MCP_LEGACY = "legacy-mcp-credential";

const A: Principal = { kind: "tenant", tenantId: "tenant-a", uid: "tenant-a" };
const B: Principal = { kind: "tenant", tenantId: "tenant-b", uid: "tenant-b" };

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk: FirebaseJwk = {
  ...(publicKey.export({ format: "jwk", type: "public" }) as unknown as FirebaseJwk),
  kid: KID,
};

function b64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function makeFirebaseToken(sub: string, opts: { key?: KeyObject } = {}): string {
  const nowS = Math.floor(Date.now() / 1000);
  const input = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: KID }))}.${b64url(
    JSON.stringify({
      sub,
      iss: `https://securetoken.google.com/${PROJECT}`,
      aud: PROJECT,
      exp: nowS + 3600,
      iat: nowS - 10,
    }),
  )}`;
  const signer = createSign("RSA-SHA256");
  signer.update(input, "ascii");
  return `${input}.${signer.sign(opts.key ?? privateKey).toString("base64url")}`;
}

interface Harness {
  daemon: Daemon;
  dataDir: string;
  dash: RunningDashboard;
  base: string;
  owner: Principal;
  asA: Record<string, string>;
  asB: Record<string, string>;
  asOwner: Record<string, string>;
}

async function makeHarness(): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-mcp-tokens-"));
  const gate = new EntitlementGate({
    client: { check: async () => "entitled" } satisfies EntitlementClient,
  });
  const daemon = new Daemon({ dataDir, tenantId: OWNER_TENANT, entitlementGate: gate });
  daemon.start();
  const verifier = new FirebaseIdTokenVerifier({
    projectId: PROJECT,
    fetchJwks: async () => ({ keys: [jwk], maxAgeSec: 3600 }),
  });
  const dash = await startDashboard(daemon, {
    passwordHash: await hashPassword(PASSWORD),
    wakeToken: WAKE_TOKEN,
    port: 0,
    firebaseVerifier: verifier,
    mcp: { server: new McpServer(daemon), token: MCP_LEGACY },
  });
  return {
    daemon,
    dataDir,
    dash,
    base: `http://127.0.0.1:${dash.port}`,
    owner: ownerBreakglassPrincipal(daemon.tenantId),
    asA: { authorization: `Bearer ${makeFirebaseToken("tenant-a")}` },
    asB: { authorization: `Bearer ${makeFirebaseToken("tenant-b")}` },
    asOwner: { authorization: `Bearer ${PASSWORD}` },
  };
}

async function cleanup(h: Harness): Promise<void> {
  await h.dash.close();
  await h.daemon.shutdown();
  rmSync(h.dataDir, { recursive: true, force: true });
}

async function mintToken(h: Harness, headers: Record<string, string>, label: string) {
  const res = await fetch(h.base + "/api/mcp-tokens", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ label }),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as any };
}

async function listTokens(h: Harness, headers: Record<string, string>) {
  const res = await fetch(h.base + "/api/mcp-tokens", { headers });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as any };
}

async function revokeToken(h: Harness, headers: Record<string, string>, id: string) {
  const res = await fetch(h.base + `/api/mcp-tokens/${encodeURIComponent(id)}/revoke`, {
    method: "POST",
    headers,
  });
  return { status: res.status, text: await res.text() };
}

async function mcpCall(h: Harness, credential: string | undefined, name: string) {
  const res = await fetch(h.base + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(credential ? { authorization: `Bearer ${credential}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: {} },
    }),
  });
  const text = await res.text();
  return { status: res.status, text, body: text ? (JSON.parse(text) as any) : null };
}

function listedSessionIds(result: { body: any }): string[] {
  const parsed = JSON.parse(result.body.result.content[0].text) as any[];
  return parsed.map((s) => s.session_id);
}

test("mcp tokens dashboard: lifecycle, digest-only storage, validation, cross-tenant 404", { timeout: 120_000 }, async () => {
  const h = await makeHarness();
  try {
    // ---- mint: 201, plaintext shown once, digest only at rest ----
    const minted = await mintToken(h, h.asA, "laptop harness");
    assert.equal(minted.status, 201);
    assert.equal(minted.body.label, "laptop harness");
    assert.ok(minted.body.id);
    assert.equal(typeof minted.body.createdAt, "string");
    const plaintext = String(minted.body.token);
    assert.match(plaintext, /^cac_mcp_[A-Za-z0-9_-]{43}$/);

    const dbPath = join(h.dataDir, "events.db");
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = raw.prepare("SELECT tenant_id, token_id, digest, label FROM mcp_tokens").all() as any[];
      assert.equal(rows.length, 1);
      assert.equal(rows[0].tenant_id, "tenant-a");
      assert.equal(rows[0].token_id, minted.body.id);
      assert.equal(rows[0].digest, sha256Hex(plaintext), "stored digest equals sha256Hex(plaintext)");
      assert.notEqual(rows[0].digest, plaintext);
    } finally {
      raw.close();
    }
    // The plaintext appears nowhere in the on-disk database bytes.
    for (const suffix of ["", "-wal"]) {
      const p = dbPath + suffix;
      if (existsSync(p)) {
        assert.equal(readFileSync(p).includes(Buffer.from(plaintext)), false, `plaintext absent from ${p}`);
      }
    }

    // ---- list: no token or digest fields, last_used_at null before first use ----
    const listed = await listTokens(h, h.asA);
    assert.equal(listed.status, 200);
    assert.equal(listed.text.includes(plaintext), false);
    assert.equal(listed.text.includes(sha256Hex(plaintext)), false);
    assert.deepEqual(
      listed.body.tokens.map((t: any) => ({
        id: t.id,
        label: t.label,
        createdAt: t.createdAt,
        lastUsedAt: t.lastUsedAt,
        revokedAt: t.revokedAt,
      })),
      [
        {
          id: minted.body.id,
          label: "laptop harness",
          createdAt: minted.body.createdAt,
          lastUsedAt: null,
          revokedAt: null,
        },
      ],
    );
    assert.equal("token" in listed.body.tokens[0], false);
    assert.equal("digest" in listed.body.tokens[0], false);

    // ---- validation: 400 in the existing {error} shape ----
    for (const bad of [{}, { label: "" }, { label: "   " }, { label: "x".repeat(81) }, { label: 42 }]) {
      const res = await fetch(h.base + "/api/mcp-tokens", {
        method: "POST",
        headers: { "content-type": "application/json", ...h.asA },
        body: JSON.stringify(bad),
      });
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal(typeof ((await res.json()) as any).error, "string");
    }
    const notJson = await fetch(h.base + "/api/mcp-tokens", {
      method: "POST",
      headers: { "content-type": "application/json", ...h.asA },
      body: "not json",
    });
    assert.equal(notJson.status, 400);
    await notJson.text();

    // ---- credential domains: the wake token and the per-user token stay off ----
    const wakeList = await fetch(h.base + "/api/mcp-tokens", {
      headers: { authorization: `Bearer ${WAKE_TOKEN}` },
    });
    assert.equal(wakeList.status, 401, "wake token must not reach token routes");
    await wakeList.text();
    const tokenAsDash = await fetch(h.base + "/api/mcp-tokens", {
      headers: { authorization: `Bearer ${plaintext}` },
    });
    assert.equal(tokenAsDash.status, 401, "per-user MCP token must not unlock the dashboard");
    await tokenAsDash.text();

    // ---- cross-tenant: B sees none of A's tokens; revoke 404 is byte-identical ----
    const bList = await listTokens(h, h.asB);
    assert.equal(bList.status, 200);
    assert.deepEqual(bList.body, { tokens: [] });

    const crossRevoke = await revokeToken(h, h.asB, minted.body.id);
    const fakeRevoke = await revokeToken(h, h.asB, "0123456789abcdef");
    assert.equal(crossRevoke.status, 404);
    assert.equal(fakeRevoke.status, 404);
    assert.equal(crossRevoke.text, fakeRevoke.text, "cross-tenant and nonexistent revoke bodies are byte-identical");
    assert.deepEqual(JSON.parse(crossRevoke.text), { error: "unknown mcp token" });

    // A's token survives B's attempt and still resolves at the store layer.
    assert.deepEqual(h.daemon.listMcpTokens(A).map((t) => t.revokedAt), [null]);
    assert.deepEqual(h.daemon.resolveMcpTokenPrincipal(plaintext), A);

    // ---- revoke lifecycle: 200 once, then the same 404 as absent ----
    const revoked = await revokeToken(h, h.asA, minted.body.id);
    assert.equal(revoked.status, 200);
    const again = await revokeToken(h, h.asA, minted.body.id);
    assert.equal(again.status, 404);
    assert.equal(again.text, fakeRevoke.text);
    assert.equal(h.daemon.store.revokeMcpToken("tenant-a", minted.body.id), false, "already revoked yields false");

    const afterRevoke = await listTokens(h, h.asA);
    assert.equal(afterRevoke.body.tokens[0].label, "laptop harness");
    assert.equal(typeof afterRevoke.body.tokens[0].revokedAt, "string");
  } finally {
    await cleanup(h);
  }
});

test("mcp tokens transport: per-tenant resolution, last-used, revocation, legacy bearer, rotation", { timeout: 120_000 }, async () => {
  const h = await makeHarness();
  const createdSessions: Array<{ principal: Principal; sessionId: string }> = [];
  try {
    const sidA = (await h.daemon.createSession({ principal: A, project: "tok-a" })).session_id;
    createdSessions.push({ principal: A, sessionId: sidA });
    const sidOwner = (await h.daemon.createSession({ principal: h.owner, project: "tok-owner" })).session_id;
    createdSessions.push({ principal: h.owner, sessionId: sidOwner });

    const mintA = await mintToken(h, h.asA, "a-token");
    const plaintextA = String(mintA.body.token);
    const mintB = await mintToken(h, h.asB, "b-token");
    const plaintextB = String(mintB.body.token);

    // Last-used starts null for A.
    const before = await listTokens(h, h.asA);
    assert.equal(before.body.tokens[0].lastUsedAt, null);

    // A's token on /mcp acts as A: it sees A's session only, never B or owner rows.
    const asAList = await mcpCall(h, plaintextA, "session.list");
    assert.equal(asAList.status, 200);
    assert.deepEqual(listedSessionIds(asAList), [sidA]);

    // B's token sees B's world (empty), never A's session.
    const asBList = await mcpCall(h, plaintextB, "session.list");
    assert.equal(asBList.status, 200);
    assert.deepEqual(listedSessionIds(asBList), []);

    // Last-used stamped after the successful /mcp call.
    const afterUse = await listTokens(h, h.asA);
    assert.equal(typeof afterUse.body.tokens[0].lastUsedAt, "string");

    // Legacy bearer still resolves to the owner break-glass tenant.
    const legacy = await mcpCall(h, MCP_LEGACY, "session.list");
    assert.equal(legacy.status, 200);
    assert.deepEqual(listedSessionIds(legacy), [sidOwner]);

    // Rotation: mint a second token, revoke the first, the second still resolves.
    const mintA2 = await mintToken(h, h.asA, "a-rotated");
    const plaintextA2 = String(mintA2.body.token);
    assert.equal((await revokeToken(h, h.asA, mintA.body.id)).status, 200);

    const rotated = await mcpCall(h, plaintextA2, "session.list");
    assert.equal(rotated.status, 200);
    assert.deepEqual(listedSessionIds(rotated), [sidA], "rotated token resolves as A");

    // Revoked token dies immediately: 401 byte-identical to an unknown token.
    const revokedCall = await mcpCall(h, plaintextA, "session.list");
    const unknownCall = await mcpCall(h, "cac_mcp_unknown-token-value", "session.list");
    assert.equal(revokedCall.status, 401);
    assert.equal(unknownCall.status, 401);
    assert.equal(revokedCall.text, unknownCall.text);

    // A merely Firebase-shaped or garbage bearer still 401s with the same body.
    const firebaseCall = await mcpCall(h, makeFirebaseToken("tenant-a"), "session.list");
    assert.equal(firebaseCall.status, 401);
    assert.equal(firebaseCall.text, unknownCall.text);
    const garbageCall = await mcpCall(h, "garbage-bearer", "session.list");
    assert.equal(garbageCall.status, 401);
    assert.equal(garbageCall.text, unknownCall.text);
  } finally {
    for (const s of createdSessions) {
      await h.daemon.stopSession(s.sessionId, s.principal).catch(() => undefined);
    }
    await cleanup(h);
  }
});
