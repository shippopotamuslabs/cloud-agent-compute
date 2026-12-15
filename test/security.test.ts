// Security regression tests for the 2026-12-05 audit fixes:
//  F1  local provider gate + local-child env scrub
//  F2  auth failure throttle math
//  F6  secret redaction in persisted tool-call targets

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/firebase-auth.js";
import { LocalProvider } from "../src/providers/local.js";
import { LocalExecChannel } from "../src/channel.js";
import { AuthThrottle } from "../src/auth-throttle.js";
import { redactSecrets } from "../src/agent.js";

test("F2: throttle is silent under the threshold, backs off exponentially, caps, and resets on success", () => {
  const t = new AuthThrottle({ threshold: 3, baseMs: 100, maxMs: 250 });
  assert.equal(t.recordFailure("k"), 0);
  assert.equal(t.recordFailure("k"), 0);
  assert.equal(t.recordFailure("k"), 100);
  assert.equal(t.recordFailure("k"), 200);
  assert.equal(t.recordFailure("k"), 250); // 400 capped
  assert.equal(t.recordFailure("other"), 0); // per-client isolation
  t.recordSuccess("k");
  assert.equal(t.recordFailure("k"), 0);
});

test("F1: a disabled local provider reports unavailable and refuses to create sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-sec-"));
  try {
    const p = new LocalProvider(join(dir, "ws"), false);
    assert.equal(p.available(), false);
    assert.match(p.unavailableReason() ?? "", /disabled/);
    await assert.rejects(
      () => p.createSession({ tenant_id: "t", session_id: "s", environment: "default", project: "p" }),
      /disabled/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F1: a daemon with the local provider disabled refuses local sessions but still lists the provider", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-sec-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant", localProviderEnabled: false });
  daemon.start();
  try {
    const status = daemon.providerStatus().find((s) => s.name === "local");
    assert.equal(status?.available, false);
    await assert.rejects(() => daemon.createSession({ principal: ownerBreakglassPrincipal(daemon.tenantId), provider: "local", project: "x" }), /disabled/);
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("F1: local session children get a scrubbed environment (no daemon credentials, HOME is the workspace)", async () => {
  process.env.CAC_AUDIT_MARKER = "must-not-leak";
  const dir = mkdtempSync(join(tmpdir(), "cac-sec-"));
  try {
    const ch = new LocalExecChannel(dir);
    const res = await ch.run("env");
    assert.equal(res.exit_code, 0);
    assert.ok(!res.stdout.includes("CAC_AUDIT_MARKER"), "daemon env leaked into a local session child");
    assert.ok(res.stdout.includes(`HOME=${dir}`), "HOME should be the session workspace");
    assert.ok(res.stdout.includes("PATH="), "PATH is part of the minimal allowlist");
  } finally {
    delete process.env.CAC_AUDIT_MARKER;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F6: redactSecrets strips credential shapes and leaves ordinary text alone", () => {
  assert.equal(
    redactSecrets('curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz" https://x'),
    'curl -H "Authorization: Bearer <redacted>" https://x',
  );
  assert.equal(redactSecrets("export API_KEY=supersecretvalue"), "export API_KEY=<redacted>");
  assert.equal(redactSecrets("password: hunter2"), "password: <redacted>");
  assert.equal(redactSecrets("npm run build && git log --oneline"), "npm run build && git log --oneline");
  assert.equal(redactSecrets("the bearer of this note"), "the bearer of this note");
  assert.equal(redactSecrets("tok=ghp_FakeGitHubToken0123456789abcdef"), "tok=<redacted>");
  assert.equal(redactSecrets("sk-proj-FakeOpenAIKey0123456789abcdef"), "<redacted>");
  assert.equal(redactSecrets("FlyV1 fakeFlyTokenPayload123456789"), "<redacted>");
  assert.equal(redactSecrets("FM2_FakeFlyMachineToken0123456789abcdef"), "<redacted>");
  assert.equal(
    redactSecrets("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----"),
    "<redacted-private-key>",
  );
  assert.equal(redactSecrets('export SPRITES_TOKEN="$OTHER_VAR"'), 'export SPRITES_TOKEN="$OTHER_VAR"');
});
