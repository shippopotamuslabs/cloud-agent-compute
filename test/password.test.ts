// Dashboard hashed-password auth (2026-12-05 redesign): scrypt hash +
// login form + server-side session cookies replace the ?token= link flow
// that kept locking the owner out. The plaintext password also works as a
// Bearer credential (hash-verified) so scripts and the wake hook are
// unaffected.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword, verifyPassword, isPasswordHash } from "../src/password.js";

test("password: hash/verify round trip, wrong password and malformed hashes rejected", async () => {
  const hash = await hashPassword("correct horse battery staple");
  assert.ok(isPasswordHash(hash));
  assert.equal(await verifyPassword("correct horse battery staple", hash), true);
  assert.equal(await verifyPassword("wrong horse", hash), false);
  assert.equal(await verifyPassword("correct horse battery staple", "not-a-hash"), false);
  assert.equal(await verifyPassword("correct horse battery staple", ""), false);
  const hash2 = await hashPassword("correct horse battery staple");
  assert.notEqual(hash, hash2, "salted: two hashes of one password differ");
  await assert.rejects(() => hashPassword(""), /must not be empty/);
});

test("dashboard wake token: unlocks only the wake feed, never the dashboard", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-wake-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const password = "owner-password-123";
    const wakeToken = "wake-machine-token-abc";
    dash = await startDashboard(daemon, {
      passwordHash: await hashPassword(password),
      wakeToken,
      port: 0,
    });
    const base = `http://127.0.0.1:${dash.port}`;
    const wake = { authorization: `Bearer ${wakeToken}` };

    const feed = await fetch(base + "/api/wake", { headers: wake });
    assert.equal(feed.status, 200, "wake token reads the wake feed");
    assert.deepEqual(await feed.json(), []);

    const mark = await fetch(base + "/api/wake/999/delivered", { method: "POST", headers: wake });
    assert.equal(mark.status, 404, "wake token reaches the delivered route (404 = no such record, not 401)");
    await mark.text();

    const sessions = await fetch(base + "/api/sessions", { headers: wake });
    assert.equal(sessions.status, 401, "wake token must NOT unlock the dashboard API");
    await sessions.text();

    const page = await fetch(base + "/", { headers: wake, redirect: "manual" });
    assert.equal(page.status, 302, "wake token must NOT unlock the dashboard page");
    await page.text();

    const wrong = await fetch(base + "/api/wake", { headers: { authorization: "Bearer wrong-token" } });
    assert.equal(wrong.status, 401);
    await wrong.text();

    const byPassword = await fetch(base + "/api/wake", {
      headers: { authorization: `Bearer ${password}` },
    });
    assert.equal(byPassword.status, 200, "dashboard password still reads the wake feed");
    await byPassword.text();
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard hash mode: login form, session cookie, bearer-by-password, no ?token= flow", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-pass-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const password = "sean-sets-this-one";
    dash = await startDashboard(daemon, { passwordHash: await hashPassword(password), port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;

    // API without auth -> 401; browser page without auth -> login form redirect.
    const apiNoAuth = await fetch(base + "/api/sessions");
    assert.equal(apiNoAuth.status, 401);
    await apiNoAuth.text();
    const pageNoAuth = await fetch(base + "/", { redirect: "manual" });
    assert.equal(pageNoAuth.status, 302);
    assert.equal(pageNoAuth.headers.get("location"), "/login");
    await pageNoAuth.text();

    // The login form itself is the one unauthenticated page.
    const form = await fetch(base + "/login");
    assert.equal(form.status, 200);
    assert.match(await form.text(), /<form method="post" action="\/login"/);

    // Wrong password -> 401, no cookie.
    const wrong = await fetch(base + "/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=nope-nope",
      redirect: "manual",
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers.get("set-cookie"), null);
    await wrong.text();

    // Right password -> 302 to / with a session cookie; the cookie unlocks the API.
    const right = await fetch(base + "/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `password=${encodeURIComponent(password)}`,
      redirect: "manual",
    });
    assert.equal(right.status, 302);
    const setCookie = right.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /cac_token=[a-f0-9]{64}/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = setCookie.split(";")[0];
    const withCookie = await fetch(base + "/api/sessions", { headers: { cookie } });
    assert.equal(withCookie.status, 200);
    await withCookie.text();

    // The password itself still works as a Bearer credential (wake hook / scripts).
    const withBearer = await fetch(base + "/api/sessions", {
      headers: { authorization: `Bearer ${password}` },
    });
    assert.equal(withBearer.status, 200);
    await withBearer.text();

    // The old ?token= link flow is gone in hash mode.
    const withQuery = await fetch(base + `/api/sessions?token=${encodeURIComponent(password)}`);
    assert.equal(withQuery.status, 401);
    await withQuery.text();

    // Logout kills the session.
    const logout = await fetch(base + "/logout", { method: "POST", headers: { cookie }, redirect: "manual" });
    assert.equal(logout.status, 302);
    await logout.text();
    const afterLogout = await fetch(base + "/api/sessions", { headers: { cookie } });
    assert.equal(afterLogout.status, 401);
    await afterLogout.text();
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
