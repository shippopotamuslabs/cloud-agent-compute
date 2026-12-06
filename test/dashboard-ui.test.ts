import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword } from "../src/password.js";

test("dashboard and login page apply dark/light gospel palette, glass header, and pill-morph buttons", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-ui-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const password = "ui-test-password";
    dash = await startDashboard(daemon, { passwordHash: await hashPassword(password), port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;

    const loginRes = await fetch(`${base}/login`);
    assert.equal(loginRes.status, 200);
    const loginHtml = await loginRes.text();

    const dashRes = await fetch(`${base}/`, {
      headers: { authorization: `Bearer ${password}` },
    });
    assert.equal(dashRes.status, 200);
    const dashHtml = await dashRes.text();

    for (const [name, html] of [
      ["login", loginHtml],
      ["dashboard", dashHtml],
    ] as const) {
      assert.match(html, /color-scheme:\s*dark light/, `${name}: supports dark & light`);
      // PALETTE.md (dark)
      assert.ok(html.includes("#0D0E11"), `${name}: dark bg-base`);
      assert.ok(html.includes("#181A20"), `${name}: dark surface-1`);
      assert.ok(html.includes("#EDEEF0"), `${name}: dark text-primary`);
      assert.ok(html.includes("#7A7CFF"), `${name}: dark accent-base`);
      assert.ok(html.includes("#7DBE8C"), `${name}: dark success`);
      assert.ok(html.includes("#D9B07A"), `${name}: dark warning`);
      assert.ok(html.includes("#E07A7A"), `${name}: dark danger`);
      // PALETTE-LIGHT.md (light)
      assert.match(html, /@media\s*\(\s*prefers-color-scheme:\s*light\s*\)/, `${name}: prefers-color-scheme light`);
      assert.ok(html.includes("#F4F4F8"), `${name}: light bg-base`);
      assert.ok(html.includes("#1B1C22"), `${name}: light text-primary`);
      assert.ok(html.includes("#5457E8"), `${name}: light accent-base`);
      assert.ok(html.includes("#2E7D43"), `${name}: light success`);
      assert.ok(html.includes("#9C6B10"), `${name}: light warning`);
      assert.ok(html.includes("#C02E3A"), `${name}: light danger`);
      // BUTTON-SHAPE-GOSPEL.md: full pill -> 12px + scale(0.96) on press
      assert.match(html, /border-radius:\s*9999px/, `${name}: pill button shape`);
      assert.match(html, /button:not\(:disabled\):active[\s\S]*border-radius:\s*12px[\s\S]*scale\(0\.96\)/, `${name}: press morph`);
      assert.equal(html.includes("innerHTML"), false, `${name}: never uses innerHTML`);
    }

    // GLASS-BARS-GOSPEL.md: sticky glazed top bar
    assert.match(dashHtml, /position:\s*sticky/);
    assert.match(dashHtml, /backdrop-filter:\s*blur\(24px\)/);
    assert.match(dashHtml, /min-height:\s*64px/);

    // WUMBO-GOSPEL.md: no em dashes, no emojis, no banned hype words, positive copy
    const wrongLoginRes = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=wrong",
    });
    assert.equal(wrongLoginRes.status, 401);
    const wrongLoginHtml = await wrongLoginRes.text();
    assert.ok(wrongLoginHtml.includes("Wrong password. Try again."));

    const banned = /\b(delve|tapestry|seamless|robust|leverage|empower|streamline|holistic|synergy|paradigm|plethora|myriad)\b/i;
    for (const [name, html] of [
      ["login", loginHtml],
      ["login-error", wrongLoginHtml],
      ["dashboard", dashHtml],
    ] as const) {
      assert.equal(html.includes("\u2014"), false, `${name}: no em dashes`);
      assert.equal(html.includes("⏸"), false, `${name}: no emoji`);
      assert.equal(banned.test(html), false, `${name}: no Wumbo banned words`);
    }
    assert.equal(dashHtml.includes("cannot start, stop, or steer"), false, "no negation pivot");
    assert.ok(dashHtml.includes("Appends a note to this session's event log for Tensor to read on its next turn."));

    // UI/UX polish: status pills, live indicator, todos, exit colors, focus rings, skip link, phone responsive
    for (const st of ["running", "waiting", "done", "failed", "stopped"]) {
      assert.ok(dashHtml.includes(`.st-${st}`), `status pill style .st-${st}`);
    }
    assert.ok(dashHtml.includes("live-dot"), "SSE live indicator dot");
    assert.ok(dashHtml.includes("todo-in-progress"), "todo in-progress state");
    assert.ok(dashHtml.includes("exit-ok") && dashHtml.includes("exit-fail"), "tool-call exit status colors");
    assert.ok(loginHtml.includes(":focus-visible") && dashHtml.includes(":focus-visible"), "keyboard focus states");
    assert.match(dashHtml, /@media\s*\(\s*max-width:\s*640px\s*\)/, "phone-width responsive rules");
    assert.ok(dashHtml.includes('class="skip-link"'), "skip to content link");
    assert.ok(dashHtml.includes("aria-current"), "nav aria-current support");
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
