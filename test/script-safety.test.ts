// Tests for Workstream 2:
//  - Static secret rejection at env.set_script and env.request_approval
//  - Error message NEVER echoes the secret value
//  - Conservative byte cap (MAX_SETUP_SCRIPT_BYTES = 48 * 1024) + serialized JSON cap under 128 KB

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/principal.js";
import { McpServer } from "../src/mcp.js";
import {
  MAX_SETUP_SCRIPT_BYTES,
  assertScriptHasNoSecrets,
} from "../src/script-safety.js";

function callTool(mcp: McpServer, name: string, args: Record<string, unknown>) {
  return mcp.callTool(name, args);
}

test("env.set_script and env.request_approval reject literal secrets without echoing them", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-sec-script-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  const mcp = new McpServer(daemon);
  try {
    const setupRes: any = await callTool(mcp, "env.setup_start", { environment: "secret-env" });
    const sid = JSON.parse(setupRes.content[0].text).session_id as string;

    const secretSamples: Array<{ label: string; script: string; leakToken: string }> = [
      {
        label: "Authorization Bearer header",
        script: '#!/bin/bash\ncurl -H "Authorization: Bearer fake-secret-bearer-token-9999" https://example.com\n',
        leakToken: "fake-secret-bearer-token-9999",
      },
      {
        label: "standalone Bearer token",
        script: "#!/bin/bash\necho Bearer TestFakeBearerToken123456\n",
        leakToken: "TestFakeBearerToken123456",
      },
      {
        label: "ghp_ token",
        script: "#!/bin/bash\n# ghp_FakeTestGitHubToken0123456789abcdef\n",
        leakToken: "ghp_FakeTestGitHubToken0123456789abcdef",
      },
      {
        label: "github_pat_ token",
        script: "#!/bin/bash\nURL=https://github_pat_FakeFineGrainedPat0123456789abcdef@github.com\n",
        leakToken: "github_pat_FakeFineGrainedPat0123456789abcdef",
      },
      {
        label: "sk- API key",
        script: "#!/bin/bash\necho sk-proj-FakeTestSecretKey0123456789abcdef\n",
        leakToken: "sk-proj-FakeTestSecretKey0123456789abcdef",
      },
      {
        label: "flyv1 token",
        script: "#!/bin/bash\nexport FLY_TOK='FlyV1 fakeTestFlyV1TokenPayload123456789'\n",
        leakToken: "fakeTestFlyV1TokenPayload123456789",
      },
      {
        label: "FM2_ token",
        script: "#!/bin/bash\necho FM2_FakeFlyMachineToken0123456789abcdef\n",
        leakToken: "FM2_FakeFlyMachineToken0123456789abcdef",
      },
      {
        label: "PEM private key",
        script: "#!/bin/bash\ncat <<'EOF'\n-----BEGIN OPENSSH PRIVATE KEY-----\nFAKEKEYDATA\n-----END OPENSSH PRIVATE KEY-----\nEOF\n",
        leakToken: "FAKEKEYDATA",
      },
      {
        label: "credential assignment",
        script: "#!/bin/bash\nexport SPRITES_TOKEN=fake_sprites_literal_token_123\n",
        leakToken: "fake_sprites_literal_token_123",
      },
      {
        label: "password assignment",
        script: "#!/bin/bash\npassword: fake_literal_password_123\n",
        leakToken: "fake_literal_password_123",
      },
    ];

    for (const sample of secretSamples) {
      const res: any = await callTool(mcp, "env.set_script", { session_id: sid, script: sample.script });
      assert.equal(res.isError, true, `${sample.label}: set_script must reject`);
      const errText = String(res.content[0].text);
      assert.match(errText, /rejected/i, `${sample.label}: clear rejection error`);
      assert.equal(errText.includes(sample.leakToken), false, `${sample.label}: error never echoes secret`);
      assert.equal(
        errText.includes("BEGIN OPENSSH PRIVATE KEY"),
        false,
        `${sample.label}: error never echoes PEM header`,
      );
    }

    // Verify zero env.script_updated events persisted from rejected calls
    const scriptEvents = daemon.store
      .getEnvironmentEvents("test-tenant")
      .filter((e) => e.payload.environment === "secret-env" && e.type === "env.script_updated");
    assert.equal(scriptEvents.length, 0, "rejected scripts must not persist events");

    // Defense in depth: even if an env.script_updated with a secret somehow existed in the log,
    // env.request_approval rejects it before emitting env.approval_requested.
    const dirtyScript = "#!/bin/bash\necho sk-ant-FakeDefenseInDepth0123456789abcdef\n";
    const agent = await daemon.agentFor(sid, ownerBreakglassPrincipal(daemon.tenantId));
    agent.emitEvent("env.script_updated", {
      environment: "secret-env",
      script: dirtyScript,
      script_revision: 1,
      script_sha256: "f".repeat(64),
    });
    await agent.flushEvents();
    await daemon.flushEvents();

    const reqRes: any = await callTool(mcp, "env.request_approval", { session_id: sid });
    assert.equal(reqRes.isError, true, "request_approval must also reject scripts with secrets");
    assert.equal(
      String(reqRes.content[0].text).includes("sk-ant-FakeDefenseInDepth0123456789abcdef"),
      false,
      "request_approval error never echoes secret",
    );
    const reqEvents = daemon.store
      .getEnvironmentEvents("test-tenant")
      .filter((e) => e.payload.environment === "secret-env" && e.type === "env.approval_requested");
    assert.equal(reqEvents.length, 0, "rejected request_approval must not emit event");

    // Clean scripts with shell variable expansions and benign prose pass
    const cleanScript = [
      "#!/bin/bash",
      "set -euo pipefail",
      "export DEBIAN_FRONTEND=noninteractive",
      'export HOME="${HOME:-/root}"',
      'export SOME_TOKEN="$EXISTING_VAR"',
      "# the bearer of this note installs jq",
      "mkdir -p bin",
      "echo ok > marker.txt",
    ].join("\n");
    assertScriptHasNoSecrets(cleanScript);
    const okRes: any = await callTool(mcp, "env.set_script", { session_id: sid, script: cleanScript });
    assert.equal(okRes.isError, undefined, "clean script is accepted");

    await mcp.callTool("session.stop", { session_id: sid });
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("env.set_script enforces MAX_SETUP_SCRIPT_BYTES and serialized JSON cap under 128 KB", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-byte-cap-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  const mcp = new McpServer(daemon);
  try {
    const setupRes: any = await callTool(mcp, "env.setup_start", { environment: "cap-env" });
    const sid = JSON.parse(setupRes.content[0].text).session_id as string;

    // 1. Exactly 48 KB ASCII passes
    const exactOk = "a".repeat(MAX_SETUP_SCRIPT_BYTES);
    const rOk: any = await callTool(mcp, "env.set_script", { session_id: sid, script: exactOk });
    assert.equal(rOk.isError, undefined, "48 KB script is accepted");

    // 2. 48 KB + 1 byte fails
    const overRaw = "a".repeat(MAX_SETUP_SCRIPT_BYTES + 1);
    const rOverRaw: any = await callTool(mcp, "env.set_script", { session_id: sid, script: overRaw });
    assert.equal(rOverRaw.isError, true, "48 KB + 1 byte is rejected");
    assert.match(String(rOverRaw.content[0].text), /too large/i);

    // 3. Multi-byte UTF-8: fewer than 48k chars, but > 48 KB UTF-8 bytes -> fails
    const multiByte = "\u00e9".repeat(30_000); // 30k chars, 60 KB UTF-8
    assert.ok(multiByte.length < MAX_SETUP_SCRIPT_BYTES);
    const rUtf8: any = await callTool(mcp, "env.set_script", { session_id: sid, script: multiByte });
    assert.equal(rUtf8.isError, true, "multi-byte UTF-8 script over 48 KB is rejected");
    assert.match(String(rUtf8.content[0].text), /too large/i);

    // 4. JSON-escape expansion: 25 KB of control chars (\x01 -> \u0001 = 6x expansion -> ~150 KB JSON!)
    const escapeHeavy = "\x01".repeat(25_000);
    assert.ok(Buffer.byteLength(escapeHeavy, "utf8") < MAX_SETUP_SCRIPT_BYTES);
    const rJsonCap: any = await callTool(mcp, "env.set_script", { session_id: sid, script: escapeHeavy });
    assert.equal(rJsonCap.isError, true, "JSON-escape-expanded script exceeding broker headroom is rejected");
    assert.match(String(rJsonCap.content[0].text), /serialized event cap/i);

    await mcp.callTool("session.stop", { session_id: sid });
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
