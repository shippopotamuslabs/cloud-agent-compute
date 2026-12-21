// ENC-1125: SpritesProvider.writeBootstrapFile delivers through the
// exec channel, so the delivered file belongs to the exec user with
// exactly the requested mode on both Sprites generations. Exercised
// end to end here with a real local shell standing in for the sprite
// exec channel: content round-trips byte-identical across the chunk
// boundary, the mode lands exactly, and a failed chunk fails the
// delivery instead of leaving a partial file looking done.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalExecChannel } from "../src/channel.js";
import type { ExecResult } from "../src/types.js";
import { SpritesProvider } from "../src/providers/sprites.js";

test("sprites writeBootstrapFile delivers via exec: chunked content, exact mode, failure surfaces", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-sp-deliver-"));
  try {
    const p = new SpritesProvider({ token: "test-token", baseUrl: "http://127.0.0.1:1" });
    const channel = new LocalExecChannel(dir);
    const session = { provider_ref: "spr_test", channel };
    // ~6 KB of content: past the 4096-char base64 chunk size, so the
    // delivery must span multiple chunks and reassemble in order.
    const content = Array.from({ length: 200 }, (_, i) => `echo line-${i} # padding padding padding`).join("\n") + "\n";
    const target = join(dir, "sub", ".cac-bootstrap-big.sh");
    const written = await p.writeBootstrapFile(session, { path: target, content, mode: "0700" });
    assert.equal(written, target);
    assert.equal(readFileSync(target, "utf8"), content);
    assert.equal(statSync(target).mode & 0o777, 0o700);

    // The vault token shape: mode 0400 lands exactly too.
    const tokenPath = join(dir, ".cac-vault-test");
    await p.writeBootstrapFile(session, { path: tokenPath, content: "token-value", mode: "0400" });
    assert.equal(readFileSync(tokenPath, "utf8"), "token-value");
    assert.equal(statSync(tokenPath).mode & 0o777, 0o400);

    // A failing exec channel fails the delivery with the path named.
    const failing = {
      provider_ref: "spr_test",
      channel: {
        workdir: dir,
        run(): Promise<ExecResult> {
          return Promise.resolve({ stdout: "", stderr: "guest is gone", exit_code: 1 });
        },
      },
    };
    await assert.rejects(
      p.writeBootstrapFile(failing, { path: join(dir, "never.sh"), content: "x", mode: "0700" }),
      /writeBootstrapFile .*never\.sh.*guest is gone/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
