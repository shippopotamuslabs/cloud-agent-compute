import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import React from "react";
import { Daemon } from "../src/daemon.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword } from "../src/password.js";
import { App } from "../src/web/App.js";
import { setupReactDomEnv } from "./helpers/react-dom-env.js";

function collectWebSources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectWebSources(full));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) files.push(full);
  }
  return files;
}

test("dashboard and login page apply dark/light gospel palette, glass sidebar, pill-morph buttons, wide layout, and gated bundle", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-ui-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const password = "ui-test-password";
    const wakeToken = "ui-wake-token";
    dash = await startDashboard(daemon, { passwordHash: await hashPassword(password), wakeToken, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;

    const loginRes = await fetch(`${base}/login`);
    assert.equal(loginRes.status, 200);
    const loginHtml = await loginRes.text();

    const dashRes = await fetch(`${base}/`, {
      headers: { authorization: `Bearer ${password}` },
    });
    assert.equal(dashRes.status, 200);
    const dashHtml = await dashRes.text();

    // /assets/dashboard.js auth gate & method guard
    const unauthJs = await fetch(`${base}/assets/dashboard.js`);
    assert.equal(unauthJs.status, 401, "unauthenticated /assets/dashboard.js -> 401");
    await unauthJs.text();

    const wakeJs = await fetch(`${base}/assets/dashboard.js`, {
      headers: { authorization: `Bearer ${wakeToken}` },
    });
    assert.equal(wakeJs.status, 401, "wake token must not unlock /assets/dashboard.js");
    await wakeJs.text();

    const postJs = await fetch(`${base}/assets/dashboard.js`, {
      method: "POST",
      headers: { authorization: `Bearer ${password}` },
    });
    assert.equal(postJs.status, 405, "POST /assets/dashboard.js -> 405");
    await postJs.text();

    const jsRes = await fetch(`${base}/assets/dashboard.js`, {
      headers: { authorization: `Bearer ${password}` },
    });
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /application\/javascript/);
    const bundleJs = await jsRes.text();
    new vm.Script(bundleJs);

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

    // Zero innerHTML / dangerouslySetInnerHTML in React sources
    const webRoot = new URL("../../src/web", import.meta.url).pathname;
    for (const file of collectWebSources(webRoot)) {
      const src = readFileSync(file, "utf8");
      assert.equal(src.includes("innerHTML"), false, `${file}: no innerHTML`);
      assert.equal(src.includes("dangerouslySetInnerHTML"), false, `${file}: no dangerouslySetInnerHTML`);
    }

    // GLASS-BARS-GOSPEL.md: sticky glazed sidebar
    assert.match(dashHtml, /position:\s*sticky/);
    assert.match(dashHtml, /backdrop-filter:\s*blur\(24px\)/);
    assert.match(dashHtml, /min-height:\s*64px/);

    // Layout & density CSS checks: wide container, fixed 5-col + actions Sessions table, detail panel, popup menu, session-detail top bar, System grid
    assert.match(dashHtml, /main\s*\{[^}]*max-width:\s*none/, "full-width main column");
    assert.match(dashHtml, /table\.sessions-table\s*\{\s*table-layout:\s*fixed/, "fixed sessions table layout");
    for (const cls of [
      "col.col-status",
      "col.col-project",
      "col.col-env",
      "col.col-session",
      "col.col-activity",
      "col.col-actions",
      ".session-detail-topbar",
      ".session-pills",
      ".row-menu-popup",
      ".session-detail-panel",
      ".session-detail-layout",
      ".session-detail-rail",
    ]) {
      assert.ok(dashHtml.includes(cls), `sessions/detail CSS includes ${cls}`);
    }
    assert.ok(dashHtml.includes(".stats-grid") && dashHtml.includes("repeat(4, minmax(0, 1fr))"), "responsive System stat grid");
    assert.equal(dashHtml.includes("bootstrap"), false, "no Bootstrap");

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
    for (const [name, text] of [
      ["login", loginHtml],
      ["login-error", wrongLoginHtml],
      ["dashboard", dashHtml],
    ] as const) {
      assert.equal(text.includes("\u2014"), false, `${name}: no em dashes`);
      assert.equal(text.includes("⏸"), false, `${name}: no emoji`);
      assert.equal(banned.test(text), false, `${name}: no Wumbo banned words`);
    }
    for (const file of collectWebSources(webRoot)) {
      const src = readFileSync(file, "utf8");
      assert.equal(src.includes("\u2014"), false, `${file}: no em dashes`);
      assert.equal(src.includes("⏸"), false, `${file}: no emoji`);
      assert.equal(banned.test(src), false, `${file}: no Wumbo banned words`);
    }
    assert.equal(dashHtml.includes("cannot start, stop, or steer"), false, "no negation pivot");
    assert.ok(bundleJs.includes("Appends a note to this session's event log for Tensor to read on its next turn."));

    // UI/UX polish: status pills, live indicator, todos, exit colors, focus rings, skip link, phone responsive
    for (const st of ["provisioning", "running", "waiting", "done", "failed", "stopped", "publishing"]) {
      assert.ok(dashHtml.includes(`.st-${st}`), `status pill style .st-${st}`);
    }
    assert.ok(dashHtml.includes("live-dot"), "SSE live indicator dot");
    assert.ok(dashHtml.includes("todo-in-progress"), "todo in-progress state");
    assert.ok(dashHtml.includes("exit-ok") && dashHtml.includes("exit-fail"), "tool-call exit status colors");
    assert.ok(loginHtml.includes(":focus-visible") && dashHtml.includes(":focus-visible"), "keyboard focus states");
    assert.match(dashHtml, /@media\s*\(\s*max-width:\s*640px\s*\)/, "phone-width responsive rules");
    assert.ok(dashHtml.includes('class="skip-link"'), "skip to content link");
    assert.ok(dashHtml.includes('id="nav-sessions" href="/"'), "nav links to Sessions");
    assert.ok(dashHtml.includes('id="nav-envs" href="/environments"'), "nav links to Environments");
    assert.ok(dashHtml.includes('id="nav-system" href="/system"'), "nav links to System");
    for (const label of ["Sessions", "Environments", "System", "Tokens", "Account"]) {
      assert.ok(dashHtml.includes(`aria-label="${label}" title="${label}"`), `shell nav link ${label} has accessible name and tooltip`);
    }
    assert.ok(dashHtml.includes('cac_sidebar_collapsed'), "pre-paint script applies saved sidebar state");
    assert.ok(dashHtml.includes('data-collapsed","true"'), "pre-paint script sets collapsed before React bundle");
    assert.match(dashHtml, /#live-text\s*\{[^}]*clip:\s*rect\(0, 0, 0, 0\)/, "live text stays in accessibility tree when collapsed");
    assert.match(dashHtml, /\.kpi-pill\s*\{[^}]*border-radius:\s*9999px/, "kpi-pill keeps full-pill resting shape");

    // Hash-mode auth redirects /environments and /system to /login, while /api/* returns 401
    for (const pagePath of ["/environments", "/system"]) {
      const redir = await fetch(`${base}${pagePath}`, { redirect: "manual" });
      assert.equal(redir.status, 302, `unauthenticated GET ${pagePath} -> 302 /login`);
      assert.equal(redir.headers.get("location"), "/login");
      await redir.text();
    }
    for (const apiPath of ["/api/environments", "/api/system"]) {
      const unauth = await fetch(`${base}${apiPath}`);
      assert.equal(unauth.status, 401, `unauthenticated GET ${apiPath} -> 401`);
      await unauth.text();
    }

    // Gospel UI foundation checks: theme overrides, mobile bottom glass nav, toast host, sign out in hash mode
    assert.ok(dashHtml.includes('[data-theme="dark"]'), "explicit dark theme override");
    assert.ok(dashHtml.includes('[data-theme="light"]'), "explicit light theme override");
    assert.ok(dashHtml.includes("bottom-nav") && dashHtml.includes("blur(20px)"), "mobile bottom glass nav bar");
    assert.ok(dashHtml.includes('id="toast-host"'), "toast host container");
    assert.ok(dashHtml.includes('action="/logout"') && dashHtml.includes("Sign out"), "hash mode renders Sign out button");
    assert.ok(dashHtml.includes('<span class="sub sidebar-label-text">Session log</span>'), "clean Wumbo subtitle");

    // Legacy token mode omits Sign out button
    const legacyDash = await startDashboard(daemon, { token: "legacy-ui-tok", port: 0 });
    try {
      const legacyHtml = await (
        await fetch(`http://127.0.0.1:${legacyDash.port}/`, { headers: { authorization: "Bearer legacy-ui-tok" } })
      ).text();
      assert.equal(legacyHtml.includes('action="/logout"'), false, "legacy mode omits Sign out form");
    } finally {
      await legacyDash.close();
    }
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard React client routes isolate pages, support back navigation, dedupe environments, and guard concurrent refreshes", { timeout: 30_000 }, async () => {
  const fetchedPaths: string[] = [];
  let deferFetch = false;
  let pendingResponses: Array<{ path: string; resolve: (val: unknown) => void }> = [];

  const dataForPath = (path: string) => {
    if (path === "/api/sessions") {
      return [
        {
          session_id: "sess-11112222",
          status: "running",
          environment: "default",
          project: "cac",
          provider: "sprites",
          last_activity_at: "2026-12-06T12:00:00Z",
          event_count: 3,
        },
      ];
    }
    if (path === "/api/environments") {
      return [
        {
          name: "default",
          provider: "local",
          status: "published",
          version: 0,
          current_script: null,
          script_revision: 0,
          script_history: [],
          created_at: "2026-12-06T01:00:00Z",
          updated_at: null,
        },
        {
          name: "default",
          provider: "local",
          status: "published",
          version: 0,
          current_script: null,
          script_revision: 0,
          script_history: [],
          created_at: "2026-12-06T01:00:00Z",
          updated_at: null,
        },
        {
          name: "android",
          provider: "sprites",
          status: "draft",
          version: 0,
          current_script: "#!/bin/sh\necho hi\n",
          script_revision: 1,
          script_history: [{ script_revision: 1, script: "#!/bin/sh\necho hi\n", ts: "2026-12-06T02:00:00Z", published_as_version: null }],
          created_at: "2026-12-06T02:00:00Z",
          updated_at: "2026-12-06T02:05:00Z",
        },
        {
          name: "android",
          provider: "sprites",
          status: "published",
          version: 1,
          current_script: "#!/bin/sh\necho v1\n",
          script_revision: 2,
          script_history: [{ script_revision: 2, script: "#!/bin/sh\necho v1\n", ts: "2026-12-06T02:10:00Z", published_as_version: 1 }],
          created_at: "2026-12-06T02:00:00Z",
          updated_at: "2026-12-06T02:10:00Z",
        },
        {
          name: "verifying-env",
          provider: "sprites",
          status: "publishing",
          version: 0,
          current_script: "#!/bin/sh\napt-get update\n",
          script_revision: 1,
          script_sha256: "c".repeat(64),
          publishing: {
            script_revision: 1,
            script_sha256: "c".repeat(64),
            target_version: 1,
            provider: "sprites",
            verify_session_id: "verify-1234",
            started_at: "2026-12-06T02:15:00Z",
          },
          script_history: [{ script_revision: 1, script: "#!/bin/sh\napt-get update\n", ts: "2026-12-06T02:14:00Z", published_as_version: null }],
          created_at: "2026-12-06T02:14:00Z",
          updated_at: "2026-12-06T02:15:00Z",
        },
      ];
    }
    if (path === "/api/system") {
      return { dlq_count: 0, dlq: [] };
    }
    if (path === "/api/sessions/sess-11112222") {
      return {
        session_id: "sess-11112222",
        status: "running",
        environment: "default",
        project: "cac",
        provider: "sprites",
        created_at: "2026-12-06T11:50:00Z",
        last_activity_at: "2026-12-06T12:00:00Z",
        event_count: 3,
        todos: [],
        messages: [],
        tool_calls: [],
        processes: [],
        intent_notes: [],
      };
    }
    throw new Error(`unexpected fetch: ${path}`);
  };

  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: (path: string) => {
      fetchedPaths.push(path);
      if (deferFetch) {
        return new Promise((resolve) => {
          pendingResponses.push({
            path,
            resolve: (val: unknown) => resolve({ ok: true, json: async () => val }),
          });
        });
      }
      return Promise.resolve({ ok: true, json: async () => dataForPath(path) });
    },
  });

  try {
    const view = dom.render(React.createElement(App, { hashMode: false }));
    await dom.flush(25);

    const sectionTitles = () =>
      Array.from(view.container.querySelectorAll("main section > h2")).map((el) => el.textContent || "");
    const navSessions = view.container.querySelector("#nav-sessions")!;
    const navEnvs = view.container.querySelector("#nav-envs")!;
    const navSystem = view.container.querySelector("#nav-system")!;

    // 1. Initial route "/" renders ONLY Sessions (account fetched once at app level, ENC-804)
    assert.deepEqual(fetchedPaths, ["/api/sessions", "/api/account"]);
    assert.deepEqual(sectionTitles(), ["Sessions"]);
    assert.equal(navSessions.classList.contains("active"), true);
    assert.equal(navSessions.getAttribute("aria-current"), "page");
    assert.equal(navEnvs.classList.contains("active"), false);
    assert.equal(navSystem.classList.contains("active"), false);

    // 2. Click "Environments" nav link -> client-side route to /environments, deduped cards
    fetchedPaths.length = 0;
    dom.fireEvent.click(navEnvs);
    await dom.flush(25);
    assert.equal(dom.win.location.pathname, "/environments");
    assert.deepEqual(fetchedPaths, ["/api/environments"]);
    assert.deepEqual(sectionTitles(), ["Environments"]);
    assert.equal(navEnvs.classList.contains("active"), true);
    assert.equal(navEnvs.getAttribute("aria-current"), "page");
    assert.equal(navSessions.classList.contains("active"), false);

    const envCards = Array.from(view.container.querySelectorAll(".env-card"));
    assert.equal(envCards.length, 3, "three unique environments rendered once each");
    assert.deepEqual(
      envCards.map((c) => c.querySelector(".env-card-title a.env-card-name")?.textContent),
      ["default", "android", "verifying-env"],
    );
    assert.ok((envCards[1].textContent || "").includes("v1 published"), "dedupe picks higher version");
    const pubCardText = envCards[2].textContent || "";
    assert.ok(pubCardText.includes("publishing"), "renders publishing status badge");
    assert.ok(pubCardText.includes("Publish (verify)"), "renders the publish stepper with Publish (verify) current");
    assert.equal(pubCardText.includes("Clean-room verification running"), false, "stepper replaces the publishing banner");
    assert.equal(pubCardText.includes("Verifying script"), false, "no script rendering on list rows (ENC-1003)");
    assert.equal(
      Array.from(envCards[2].querySelectorAll("button")).some((b) => (b.textContent || "").trim() === "Approve"),
      false,
      "no Approve button while publishing (stepper step label is not a button)",
    );

    // 3. Click "System" nav link -> client-side route to /system, renders ONLY System
    fetchedPaths.length = 0;
    dom.fireEvent.click(navSystem);
    await dom.flush(25);
    assert.equal(dom.win.location.pathname, "/system");
    assert.deepEqual(fetchedPaths, ["/api/system"]);
    assert.deepEqual(sectionTitles(), ["System"]);
    assert.equal(navSystem.classList.contains("active"), true);
    assert.equal(navSystem.getAttribute("aria-current"), "page");

    // Ctrl+click is NOT intercepted by client router
    let ctrlDefaultPrevented: boolean | null = null;
    const ctrlSpy = (e: { defaultPrevented: boolean; preventDefault: () => void }) => {
      ctrlDefaultPrevented = e.defaultPrevented;
      e.preventDefault();
    };
    document.addEventListener("click", ctrlSpy);
    dom.fireEvent.click(navSessions, { ctrlKey: true });
    document.removeEventListener("click", ctrlSpy);
    assert.equal(ctrlDefaultPrevented, false);
    assert.equal(dom.win.location.pathname, "/system");

    // 4. Browser back button (popstate) returns to /environments, then /
    dom.win.history.back();
    await dom.flush(25);
    assert.equal(dom.win.location.pathname, "/environments");
    assert.deepEqual(sectionTitles(), ["Environments"]);
    assert.equal(navEnvs.classList.contains("active"), true);

    dom.win.history.back();
    await dom.flush(25);
    assert.equal(dom.win.location.pathname, "/");
    assert.deepEqual(sectionTitles(), ["Sessions"]);
    assert.equal(navSessions.classList.contains("active"), true);

    // 5. Session detail route /sessions/<id> renders detail and keeps Sessions nav active
    fetchedPaths.length = 0;
    const sessLink = view.container.querySelector('a[href="/sessions/sess-11112222"]')!;
    assert.ok(sessLink);
    dom.fireEvent.click(sessLink);
    await dom.flush(25);
    // Detail fetch plus the one-time event-log preload that feeds the rail recent-events tail.
    assert.deepEqual(fetchedPaths, ["/api/sessions/sess-11112222", "/api/sessions/sess-11112222/events"]);
    assert.equal(navSessions.classList.contains("active"), true);
    assert.equal(sectionTitles().includes("Environments"), false);
    assert.equal(sectionTitles().includes("System"), false);

    // 6. Draft intent note survives live SSE refresh() on session detail
    const ta = view.container.querySelector("textarea") as HTMLTextAreaElement;
    assert.ok(ta, "expected note textarea");
    dom.fireEvent.change(ta, { target: { value: "unsent draft note" } });
    assert.equal(ta.value, "unsent draft note");
    dom.act(() => {
      dom.emitSseMessage({ type: "session.heartbeat" });
    });
    await dom.flush(220);
    const taAfter = view.container.querySelector("textarea") as HTMLTextAreaElement;
    assert.equal(taAfter.value, "unsent draft note", "draft note preserved across SSE refresh");

    // 7. Concurrent refresh race guard: resolve newest SSE refresh first, stale second
    deferFetch = true;
    pendingResponses = [];
    dom.fireEvent.click(navEnvs);
    await dom.flush(10);
    dom.act(() => {
      dom.emitSseMessage({ type: "env.script_updated" });
    });
    await dom.flush(200);
    assert.equal(pendingResponses.length, 2);
    pendingResponses[1].resolve(dataForPath("/api/environments"));
    await dom.flush(20);
    pendingResponses[0].resolve(dataForPath("/api/environments"));
    await dom.flush(20);
    assert.deepEqual(sectionTitles(), ["Environments"]);
    assert.equal(view.container.querySelectorAll(".env-card").length, 3);

    // 8. Stale cross-route fetch does not overwrite new route
    pendingResponses = [];
    dom.fireEvent.click(navSessions);
    await dom.flush(10);
    dom.fireEvent.click(navSystem);
    await dom.flush(10);
    assert.equal(pendingResponses.length, 2);
    pendingResponses[1].resolve(dataForPath("/api/system"));
    await dom.flush(20);
    pendingResponses[0].resolve(dataForPath("/api/sessions"));
    await dom.flush(20);
    assert.equal(dom.win.location.pathname, "/system");
    assert.deepEqual(sectionTitles(), ["System"]);
  } finally {
    await dom.cleanup();
  }
});

test("dashboard sessions discovery, live SSE consistency while filtering, management actions, detail event log, and quick-jump", { timeout: 30_000 }, async () => {
  const posts: string[] = [];
  let liveSessionState: "waiting" | "done" = "waiting";

  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string, opts?: RequestInit) => {
      if (opts?.method === "POST") {
        posts.push(url);
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (url === "/api/sessions") {
        return {
          ok: true,
          json: async () => [
            {
              session_id: "run-live-1111",
              kind: "run",
              status: liveSessionState,
              live: liveSessionState === "waiting",
              archived: false,
              environment: "android",
              project: "stratum",
              provider: "sprites",
              last_activity_at: "2026-12-06T12:00:00Z",
              event_count: 8,
              waiting_question: liveSessionState === "waiting" ? "Ship release?" : null,
              todo_progress: { done: 1, total: 2 },
            },
            {
              session_id: "done-old-2222",
              kind: "run",
              status: "done",
              live: false,
              archived: false,
              environment: "default",
              project: "bloviate",
              provider: "local",
              last_activity_at: "2026-12-06T11:00:00Z",
              event_count: 4,
            },
            {
              session_id: "arch-old-3333",
              kind: "run",
              status: "stopped",
              live: false,
              archived: true,
              environment: "default",
              project: "old-proj",
              provider: "local",
              last_activity_at: "2026-12-06T10:00:00Z",
              event_count: 2,
            },
            {
              session_id: "zombie-4444",
              kind: "run",
              status: "running",
              live: false,
              archived: false,
              environment: "android",
              project: "zombie-proj",
              provider: "sprites",
              last_activity_at: "2026-12-01T10:00:00Z",
              event_count: 3,
            },
            {
              // Folded running but not live and not yet zombie-stale: Stop
              // must still be offered (the daemon answers was_live: false).
              session_id: "folded-5555",
              kind: "run",
              status: "running",
              live: false,
              archived: false,
              environment: "default",
              project: "folded-proj",
              provider: "sprites",
              last_activity_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
              event_count: 2,
            },
          ],
        };
      }
      if (url === "/api/environments") {
        return {
          ok: true,
          json: async () => [{ name: "android", provider: "sprites", status: "published", version: 1, script_history: [] }],
        };
      }
      if (url === "/api/environments/android") {
        return {
          ok: true,
          json: async () => ({ name: "android", provider: "sprites", status: "published", version: 1, script_history: [] }),
        };
      }
      if (url === "/api/sessions/run-live-1111") {
        return {
          ok: true,
          json: async () => ({
            session_id: "run-live-1111",
            kind: "run",
            status: "waiting",
            live: true,
            archived: false,
            environment: "android",
            project: "stratum",
            provider: "sprites",
            created_at: "2026-12-06T11:50:00Z",
            last_activity_at: "2026-12-06T12:00:00Z",
            event_count: 3,
            waiting: { question: "Ship release?", since: "2026-12-06T12:00:00Z" },
            todos: [{ text: "Build", status: "done" }, { text: "Deploy", status: "in_progress" }],
            messages: [],
            tool_calls: [
              { call_id: "c1", tool: "session.read", target: "README.md", started_at: "2026-12-06T11:51:00Z", finished_at: "2026-12-06T11:51:01Z", exit_status: 0 },
              { call_id: "c2", tool: "session.exec", target: "npm test", started_at: "2026-12-06T11:52:00Z", finished_at: "2026-12-06T11:52:02Z", exit_status: 1, error: "boom" },
            ],
            processes: [],
            intent_notes: [],
          }),
        };
      }
      if (url === "/api/sessions/zombie-4444") {
        return {
          ok: true,
          json: async () => ({
            session_id: "zombie-4444",
            kind: "run",
            status: "running",
            live: false,
            archived: false,
            environment: "android",
            project: "zombie-proj",
            provider: "sprites",
            created_at: "2026-12-01T10:00:00Z",
            last_activity_at: "2026-12-01T10:05:00Z",
            event_count: 2,
            todos: [],
            messages: [],
            tool_calls: [],
            processes: [],
            intent_notes: [],
          }),
        };
      }
      if (url === "/api/sessions/zombie-4444/events") {
        return {
          ok: true,
          json: async () => ({
            session_id: "zombie-4444",
            events: [
              { seq: 1, type: "session.created", ts: "2026-12-01T10:00:00Z", payload: {} },
              { seq: 2, type: "tool_call.started", ts: "2026-12-01T10:05:00Z", payload: {} },
            ],
          }),
        };
      }
      if (url === "/api/sessions/run-live-1111/events") {
        return {
          ok: true,
          json: async () => ({
            session_id: "run-live-1111",
            events: [{ seq: 1, type: "session.created", ts: "2026-12-06T11:50:00Z", payload: { project: "stratum" } }],
          }),
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });

  try {
    const view = dom.render(React.createElement(App, { hashMode: false }));
    await dom.flush(30);

    // Sessions page renders unarchived sessions + waiting banner + KPI pills
    const mainEl = view.container.querySelector("main")!;
    assert.ok((mainEl.textContent || "").includes("stratum"));
    assert.ok((mainEl.textContent || "").includes("bloviate"));
    assert.equal((mainEl.textContent || "").includes("old-proj"), false, "archived hidden by default");
    assert.ok((mainEl.textContent || "").includes("Ship release?"), "waiting banner shown");

    // Copy session ID from Actions popup menu
    const menuTriggers = await view.findAllByRole("button", { name: /^Actions for session / });
    dom.fireEvent.click(menuTriggers.find((b) => b.getAttribute("aria-label") === "Actions for session run-live")!);
    const copyMenuItem = await view.findByRole("menuitem", { name: "Copy ID" });
    dom.fireEvent.click(copyMenuItem);
    await dom.flush(15);
    assert.deepEqual(dom.copiedTexts, ["run-live-1111"]);
    assert.equal(view.container.querySelector('[role="menu"]'), null, "menu closes on selection");

    // Search filter + live SSE state change keeps counts, banner, rows, and search focus consistent
    const searchInput = view.container.querySelector("#sess-search") as HTMLInputElement;
    searchInput.focus();
    dom.fireEvent.change(searchInput, { target: { value: "stratum" } });
    await dom.flush(15);
    assert.equal((view.container.querySelector("table")?.textContent || "").includes("bloviate"), false);
    assert.ok((view.container.querySelector("table")?.textContent || "").includes("stratum"));

    liveSessionState = "done";
    dom.act(() => {
      dom.emitSseMessage({ type: "session.completed", session_id: "run-live-1111" });
    });
    await dom.flush(220);
    assert.equal(dom.win.document.activeElement, searchInput, "search input keeps focus across SSE refresh");
    assert.equal(searchInput.value, "stratum", "search input value preserved");
    assert.equal(view.container.querySelector(".kpi-pill"), null, "filter chip row is gone");
    assert.equal(view.container.querySelector("#sess-env-filter"), null, "environment select is gone");
    assert.equal(view.container.querySelector("#sess-prov-filter"), null, "provider select is gone");
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    assert.ok(view.getByRole("checkbox", { name: "Waiting (0)" }), "status menu counts stay consistent with live SSE");
    assert.ok(view.getByRole("checkbox", { name: "Done (1)" }), "done count increments in the status menu (search-respecting counts)");
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    assert.equal(view.container.querySelector('[aria-label="Filter by status"]')?.getAttribute("aria-expanded"), "false");
    assert.equal((mainEl.textContent || "").includes("Ship release?"), false, "waiting banner clears");

    dom.fireEvent.click(view.getByRole("button", { name: "Clear filters" }));
    await dom.flush(15);
    assert.equal(searchInput.value, "");
    liveSessionState = "waiting";
    dom.act(() => {
      dom.emitSseMessage({ type: "session.waiting", session_id: "run-live-1111" });
    });
    await dom.flush(220);

    // Zombie row shows honest treatment, never the live tag
    const mainTextNow = mainEl.textContent || "";
    assert.ok(mainTextNow.includes("No live VM"), "zombie row is marked as having no live VM");
    assert.ok(mainTextNow.includes("zombie-proj"));

    // Environment funnel menu lists distinct environments with counts
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by environment" }));
    assert.ok(view.getByRole("checkbox", { name: "android (2)" }), "environment menu counts android sessions");
    assert.ok(view.getByRole("checkbox", { name: "default (3)" }), "environment menu counts default sessions");
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by environment" }));

    // Archived-only via the status funnel shows only old-proj in the table
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: "Archived (1)" }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: "All" }));
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    const archTable = view.container.querySelector("table")!;
    assert.ok(archTable);
    assert.ok((archTable.textContent || "").includes("old-proj"));
    assert.equal((archTable.textContent || "").includes("stratum"), false);

    // Switch back to all statuses with archived excluded
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: "All" }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: "Archived (1)" }));
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    assert.ok((view.container.querySelector("table")?.textContent || "").includes("stratum"), "back to the default view");

    // Project header sorts ascending
    dom.fireEvent.click(view.getByRole("button", { name: "Sort by project" }));
    const sortedTable = view.container.querySelector("table")!;
    assert.ok((sortedTable.textContent || "").indexOf("bloviate") < (sortedTable.textContent || "").indexOf("stratum"), "project sort ascending");
    dom.fireEvent.click(view.getByRole("button", { name: "Sort by last activity" }));

    // Folded-running non-live (not zombie-stale) row exposes Stop, no Reap
    dom.fireEvent.click(view.getByRole("button", { name: "Actions for session folded-5" }));
    assert.ok(view.getByRole("menuitem", { name: "Stop" }), "non-live non-terminal row offers Stop");
    assert.equal(
      Array.from(view.container.querySelectorAll('[role="menuitem"]')).some((b) => b.textContent === "Reap"),
      false,
      "non-zombie row does not offer Reap",
    );
    dom.fireEvent.click(view.getByRole("button", { name: "Actions for session folded-5" }));
    await dom.flush(15);

    // Terminal rows do not offer Stop
    dom.fireEvent.click(view.getByRole("button", { name: "Actions for session done-old" }));
    assert.equal(
      Array.from(view.container.querySelectorAll('[role="menuitem"]')).some((b) => b.textContent === "Stop"),
      false,
      "terminal row hides Stop",
    );
    dom.fireEvent.click(view.getByRole("button", { name: "Actions for session done-old" }));
    await dom.flush(15);

    // Reap the zombie via its Actions menu -> Confirm reap
    dom.fireEvent.click(view.getByRole("button", { name: "Actions for session zombie-4" }));
    dom.fireEvent.click(view.getByRole("menuitem", { name: "Reap" }));
    dom.fireEvent.click(view.getByRole("button", { name: "Confirm reap" }));
    await dom.flush(30);
    assert.ok(posts.includes("/api/sessions/zombie-4444/reap"));

    // Trigger Stop via Actions menu -> Confirm stop
    dom.fireEvent.click(view.getByRole("button", { name: "Actions for session run-live" }));
    dom.fireEvent.click(view.getByRole("menuitem", { name: "Stop" }));
    dom.fireEvent.click(view.getByRole("button", { name: "Confirm stop" }));
    await dom.flush(30);
    assert.ok(posts.includes("/api/sessions/run-live-1111/stop"));

    // Navigate to detail, filter tool calls to Failed, load event log
    const detailLink = view.container.querySelector('a[href="/sessions/run-live-1111"]')!;
    dom.fireEvent.click(detailLink);
    await dom.flush(30);

    dom.fireEvent.click(view.getByRole("button", { name: /^Failed \(/ }));
    const tcText = mainEl.textContent || "";
    assert.ok(tcText.includes("npm test"));
    assert.equal(tcText.includes("README.md"), false, "passed tool call filtered out");

    dom.fireEvent.click(view.getByRole("button", { name: "Load event log" }));
    await dom.flush(30);
    assert.ok((mainEl.textContent || "").includes("session.created"));

    // Zombie detail: No live VM pill, Reap and Stop in the header, rail recent-events tail
    dom.fireEvent.click(mainEl.querySelector('.session-detail-topbar a[href="/"]')!);
    await dom.flush(30);
    dom.fireEvent.click(view.container.querySelector('a[href="/sessions/zombie-4444"]')!);
    await dom.flush(30);
    const zombieHeader = mainEl.querySelector(".session-header")!;
    assert.ok((zombieHeader.textContent || "").includes("No live VM"), "zombie detail shows the No live VM tag");
    assert.ok(view.getByRole("button", { name: "Reap session" }), "zombie detail offers Reap session");
    const buttonLabels = Array.from(view.container.querySelectorAll("button")).map((b) => b.textContent || "");
    assert.equal(buttonLabels.includes("Stop session"), true, "zombie detail offers Stop session for its non-terminal status");
    const zombieRail = mainEl.querySelector(".session-detail-rail")!;
    assert.ok((zombieRail.textContent || "").includes("tool_call.started"), "rail tail shows the newest event type");
    dom.fireEvent.click(view.getByRole("link", { name: "Open full event log" }));
    await dom.flush(30);
    assert.ok(view.getByRole("button", { name: "Hide event log" }), "rail link opens the full event log");
    dom.fireEvent.click(view.getByRole("button", { name: "Reap session" }));
    dom.fireEvent.click(view.getByRole("button", { name: "Confirm reap" }));
    await dom.flush(30);
    assert.ok(posts.includes("/api/sessions/zombie-4444/reap"), "detail Reap posts to /reap");

    // Quick-jump modal opens, loads sessions & environments, and navigates
    dom.fireEvent.click(view.container.querySelector("#qj-open")!);
    await dom.flush(30);
    const qjRoot = view.container.querySelector("#qj-root")!;
    assert.ok((qjRoot.textContent || "").includes("android") && (qjRoot.textContent || "").includes("stratum"));
    const envBtn = Array.from(qjRoot.querySelectorAll("button.qj-item")).find((b) =>
      (b.textContent || "").includes("android"),
    )!;
    assert.ok(envBtn);
    dom.fireEvent.click(envBtn);
    await dom.flush(30);
    assert.equal(dom.win.location.pathname, "/environments/android");
  } finally {
    await dom.cleanup();
  }
});

test("dashboard environments management, detail page history, and system overview/providers/wakes", { timeout: 30_000 }, async () => {
  const posts: Array<{ url: string; body: unknown }> = [];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/environments",
    fetchImpl: async (url: string, opts?: RequestInit) => {
      if (opts?.method === "POST") {
        posts.push({ url, body: opts.body ? JSON.parse(String(opts.body)) : null });
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (url === "/api/environments") {
        return {
          ok: true,
          json: async () => [
            {
              name: "approved-env",
              provider: "sprites",
              status: "approved",
              archived: false,
              version: 0,
              current_script: "echo approved",
              script_revision: 1,
              script_sha256: "d".repeat(64),
              approved_script_revision: 1,
              approved_script_sha256: "d".repeat(64),
              setup_session_id: "setup-1111",
              setup_session_live: false,
              session_count: 2,
              live_session_count: 1,
              script_history: [{ script_revision: 1, script: "echo approved", script_sha256: "d".repeat(64), ts: "2026-12-06T01:00:00Z", published_as_version: null }],
              created_at: "2026-12-06T01:00:00Z",
              updated_at: "2026-12-06T01:05:00Z",
            },
            {
              name: "archived-env",
              provider: "local",
              status: "published",
              archived: true,
              version: 1,
              published_script: "echo old",
              published_script_revision: 1,
              published_script_sha256: "e".repeat(64),
              current_script: "echo old",
              script_revision: 1,
              script_sha256: "e".repeat(64),
              setup_session_id: "setup-2222",
              setup_session_live: false,
              session_count: 0,
              live_session_count: 0,
              script_history: [{ script_revision: 1, script: "echo old", script_sha256: "e".repeat(64), ts: "2026-12-05T01:00:00Z", published_as_version: 1 }],
              created_at: "2026-12-05T01:00:00Z",
              updated_at: "2026-12-05T01:05:00Z",
            },
          ],
        };
      }
      if (url === "/api/environments/approved-env") {
        return {
          ok: true,
          json: async () => ({
            name: "approved-env",
            provider: "sprites",
            status: "approved",
            archived: false,
            version: 0,
            current_script: "echo approved",
            script_revision: 1,
            script_sha256: "d".repeat(64),
            approved_script_revision: 1,
            approved_script_sha256: "d".repeat(64),
            setup_session_id: "setup-1111",
            setup_session_live: false,
            session_count: 1,
            live_session_count: 0,
            script_history: [{ script_revision: 1, script: "echo approved", script_sha256: "d".repeat(64), ts: "2026-12-06T01:00:00Z", published_as_version: null }],
            created_at: "2026-12-06T01:00:00Z",
            updated_at: "2026-12-06T01:05:00Z",
          }),
        };
      }
      if (url === "/api/sessions") {
        return {
          ok: true,
          json: async () => [{ session_id: "run-9999", status: "done", environment: "approved-env", project: "demo", provider: "sprites", last_activity_at: "2026-12-06T02:00:00Z", event_count: 5 }],
        };
      }
      if (url === "/api/system") {
        return {
          ok: true,
          json: async () => ({
            version: "0.9.9",
            broker: "cloudflare-queues",
            uptime_ms: 45_000,
            sse_clients: 2,
            providers: [{ name: "sprites", available: true, reason: null }, { name: "local", available: false, reason: "disabled in service mode" }],
            counts: { sessions_total: 4, sessions_live: 1, sessions_waiting: 1, environments_pending_approval: 1 },
            wakes: { pending: 1, total: 2, recent: [{ id: 1, condition: "session.waiting", session_id: "run-9999", event_seq: 4, created_at: "2026-12-06T02:00:00Z", delivered: false }] },
            dlq_count: 0,
            dlq: [],
          }),
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });

  try {
    const view = dom.render(React.createElement(App, { hashMode: false }));
    await dom.flush(30);

    const mainEl = view.container.querySelector("main")!;
    const envText = mainEl.textContent || "";
    assert.ok(envText.includes("approved-env"));
    assert.ok(envText.includes("2 sessions (1 live)"));
    assert.equal(envText.includes("archived-env"), false);

    dom.fireEvent.click(view.getByRole("button", { name: "Publish" }));
    await dom.flush(30);
    assert.deepEqual(posts[0], {
      url: "/api/environments/approved-env/publish",
      body: { script_revision: 1, script_sha256: "d".repeat(64) },
    });

    // Click Archived (1) -> Restore button sends /unarchive
    dom.fireEvent.click(view.getByRole("button", { name: "Archived (1)" }));
    assert.ok((mainEl.textContent || "").includes("archived-env"));
    dom.fireEvent.click(view.getByRole("button", { name: "Restore" }));
    await dom.flush(30);
    assert.equal(posts[1].url, "/api/environments/archived-env/unarchive");

    // Switch back to All (1) and navigate to /environments/approved-env detail page
    dom.fireEvent.click(view.getByRole("button", { name: "All (1)" }));
    dom.fireEvent.click(view.container.querySelector('a[href="/environments/approved-env"]')!);
    await dom.flush(30);
    const detailText = mainEl.textContent || "";
    assert.ok(detailText.includes("Environment summary"));
    assert.ok(detailText.includes("Script revision history"));
    assert.ok(detailText.includes("rev 1"));
    assert.ok(detailText.includes("demo"));

    // Navigate to /system -> Overview (.stats-grid), Compute providers, Wake feed, DLQ
    dom.fireEvent.click(view.container.querySelector("#nav-system")!);
    await dom.flush(30);
    const sysText = mainEl.textContent || "";
    assert.ok(view.container.querySelector(".stats-grid"), "renders .stats-grid on System page");
    assert.ok(sysText.includes("Cloudflare Queues"));
    assert.ok(sysText.includes("sprites") && sysText.includes("disabled in service mode"));
    assert.ok(sysText.includes("session.waiting"));
    assert.ok(sysText.includes("Dead-letter queue is empty. Every published event landed in the log."));
  } finally {
    await dom.cleanup();
  }
});

test("environments list partitions curated defaults, hides script bodies, shows steppers, and keeps approve/publish flows (ENC-1003)", { timeout: 30_000 }, async () => {
  const posts: Array<{ url: string; body: unknown }> = [];
  const curatedEnv = {
    name: "python-documents-data",
    provider: "sprites",
    status: "published",
    archived: false,
    curated: false,
    curated_default: true,
    display_name: "Python (documents & data)",
    version: 2,
    published_script: "echo CURATED_BODY_MARKER",
    published_script_revision: 1,
    published_script_sha256: "c".repeat(64),
    published_verification_duration_ms: 42_000,
    current_script: "echo CURATED_BODY_MARKER",
    script_revision: 1,
    script_sha256: "c".repeat(64),
    session_count: 3,
    live_session_count: 0,
    script_history: [
      { script_revision: 1, script: "echo CURATED_BODY_MARKER", script_sha256: "c".repeat(64), ts: "2026-12-06T01:00:00Z", published_as_version: 2 },
    ],
    created_at: "2026-12-06T01:00:00Z",
    updated_at: "2026-12-06T01:05:00Z",
  };
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/environments",
    fetchImpl: async (url: string, opts?: RequestInit) => {
      if (opts?.method === "POST") {
        posts.push({ url, body: opts.body ? JSON.parse(String(opts.body)) : null });
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (url === "/api/environments") {
        return {
          ok: true,
          json: async () => [
            {
              name: "enclave",
              provider: "sprites",
              status: "pending_approval",
              archived: false,
              curated: false,
              curated_default: false,
              display_name: null,
              version: 0,
              current_script: "echo ENCLAVE_BODY_MARKER",
              script_revision: 5,
              script_sha256: "f".repeat(64),
              pending_script_revision: 5,
              pending_script_sha256: "f".repeat(64),
              setup_session_id: "setup-3333",
              setup_session_live: false,
              session_count: 0,
              live_session_count: 0,
              script_history: [
                { script_revision: 5, script: "echo ENCLAVE_BODY_MARKER", script_sha256: "f".repeat(64), ts: "2026-12-06T01:00:00Z", published_as_version: null },
              ],
              created_at: "2026-12-06T01:00:00Z",
              updated_at: "2026-12-06T01:05:00Z",
            },
            curatedEnv,
            {
              name: "quota-env",
              provider: "sprites",
              status: "approved",
              archived: false,
              curated_default: false,
              version: 0,
              current_script: "echo QUOTA_BODY_MARKER",
              script_revision: 1,
              script_sha256: "a".repeat(64),
              approved_script_revision: 1,
              approved_script_sha256: "a".repeat(64),
              last_publish_error: {
                message: '{"status":402,"code":"free_plan_limit","error":"sprite quota exceeded"}',
                script_revision: 1,
                script_sha256: "a".repeat(64),
                exit_code: null,
                duration_ms: 1000,
                at: "2026-12-06T02:00:00Z",
              },
              session_count: 0,
              live_session_count: 0,
              script_history: [
                { script_revision: 1, script: "echo QUOTA_BODY_MARKER", script_sha256: "a".repeat(64), ts: "2026-12-06T01:00:00Z", published_as_version: null },
              ],
              created_at: "2026-12-06T01:00:00Z",
              updated_at: "2026-12-06T02:00:00Z",
            },
            {
              name: "stratum",
              provider: "local",
              status: "draft",
              archived: false,
              curated_default: false,
              version: 0,
              current_script: null,
              script_revision: 0,
              script_sha256: null,
              session_count: 0,
              live_session_count: 0,
              script_history: [],
              created_at: "2026-12-06T01:00:00Z",
              updated_at: "2026-12-06T01:00:00Z",
            },
          ],
        };
      }
      if (url === "/api/environments/python-documents-data") {
        return { ok: true, json: async () => curatedEnv };
      }
      if (url === "/api/sessions") {
        return { ok: true, json: async () => [] };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });

  try {
    const view = dom.render(React.createElement(App, { hashMode: false }));
    await dom.flush(30);
    const mainEl = view.container.querySelector("main")!;
    const listText = mainEl.textContent || "";

    // Two sections, curated first, operator-private envs never curated.
    assert.ok(listText.includes("Curated defaults"), "list shows Curated defaults heading");
    assert.ok(listText.includes("Your environments"), "list shows Your environments heading");
    assert.ok(listText.indexOf("Curated defaults") < listText.indexOf("Python (documents & data)"), "curated env sits under Curated defaults");
    assert.ok(listText.indexOf("Python (documents & data)") < listText.indexOf("Your environments"), "Your environments follows the curated section");
    assert.ok(listText.indexOf("Your environments") < listText.indexOf("enclave"), "enclave sits under Your environments");
    assert.ok(listText.includes("v2 published"), "published version rendered");
    assert.ok(listText.includes("verified in 42s"), "verified duration rendered");
    assert.ok(listText.includes("3 sessions"), "session count rendered");
    const tagTexts = Array.from(view.container.querySelectorAll(".env-card .tag")).map((el) => (el.textContent || "").trim());
    assert.deepEqual(tagTexts.filter((t) => t === "Curated").length, 1, "exactly the curated env carries the Curated badge");

    // No script bodies or copy controls on the list.
    assert.equal(listText.includes("CURATED_BODY_MARKER"), false, "curated script body absent from list");
    assert.equal(listText.includes("ENCLAVE_BODY_MARKER"), false, "enclave script body absent from list");
    assert.equal(listText.includes("QUOTA_BODY_MARKER"), false, "quota env script body absent from list");
    assert.equal(listText.includes("Copy script"), false, "no Copy script on list rows");
    assert.ok(listText.includes("Details"), "Details links remain on list rows");

    // Publish failure reads as plain quota copy, never raw JSON.
    assert.ok(listText.includes("Sprite quota reached. Free a sprite or wait for one to finish."), "quota failure shows plain quota sentence");
    assert.equal(listText.includes("free_plan_limit"), false, "raw quota code never rendered");

    // Compact stepper on every row with the right current step.
    const cards = Array.from(view.container.querySelectorAll(".env-card"));
    assert.equal(cards.length, 4, "four env cards rendered");
    assert.equal(view.container.querySelectorAll(".env-stepper").length, 4, "every row carries the stepper");
    const enclaveCard = cards.find((c) => (c.textContent || "").includes("enclave"))!;
    assert.equal(enclaveCard.querySelector(".env-step.is-current")?.textContent?.trim().includes("Approve"), true, "pending env current step is Approve");
    const curatedCard = cards.find((c) => (c.textContent || "").includes("Python (documents & data)"))!;
    assert.ok(curatedCard.querySelector(".env-step.is-current")?.textContent?.includes("Published"), "published env current step is Published");
    assert.ok(curatedCard.querySelector(".env-step.is-done")?.textContent?.includes("Setup"), "done steps carry checkmarks");
    assert.equal(enclaveCard.querySelector(".env-stepper-actor"), null, "list stepper stays compact without actor line");

    // Draft / published chips still filter first, then partition.
    dom.fireEvent.click(view.getByRole("button", { name: "Published (1)" }));
    await dom.flush(30);
    const filteredText = mainEl.textContent || "";
    assert.ok(filteredText.includes("Curated defaults"), "curated heading survives published filter");
    assert.equal(filteredText.includes("Your environments"), false, "empty Your section heading hidden after filtering");
    assert.equal(filteredText.includes("enclave"), false, "non-published envs filtered out");
    dom.fireEvent.click(view.getByRole("button", { name: "All (4)" }));
    await dom.flush(30);

    // Approve flow still binds the pending revision and SHA.
    dom.fireEvent.click(view.getByRole("button", { name: "Approve" }));
    await dom.flush(30);
    assert.deepEqual(posts[0], {
      url: "/api/environments/enclave/approve",
      body: { script_revision: 5, script_sha256: "f".repeat(64) },
    });

    // Detail page: stepper with actor line, script behind Show script with Copy script.
    dom.fireEvent.click(view.container.querySelector('a[href="/environments/python-documents-data"]')!);
    await dom.flush(30);
    const detailText = mainEl.textContent || "";
    assert.ok(detailText.includes("Published v2."), "detail stepper actor line shows published version");
    assert.ok(view.container.querySelector(".env-stepper .env-stepper-actor"), "detail stepper shows actor line");
    assert.ok(view.getByRole("button", { name: "Show script" }), "detail keeps Show script toggle");
    assert.ok(detailText.includes("Copy script"), "detail keeps Copy script");
    assert.ok(detailText.includes("CURATED_BODY_MARKER"), "detail shows the script body");
  } finally {
    await dom.cleanup();
  }
});

test("sessions table shows 5 default columns, expandable details, more-vert menu, and clean session header with top bar", { timeout: 30_000 }, async () => {
  const posts: string[] = [];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string, opts?: RequestInit) => {
      if (opts?.method === "POST") {
        posts.push(url);
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (url === "/api/sessions") {
        return {
          ok: true,
          json: async () => [
            {
              session_id: "setup-fail-12345678",
              kind: "setup",
              status: "failed",
              live: false,
              archived: false,
              environment: "cac-live-test",
              project: "cac-live-test",
              provider: "sprites",
              last_activity_at: "2026-12-06T12:00:00Z",
              event_count: 11,
              last_error: "Setup script exited with status 1: missing dependency",
            },
            {
              session_id: "done-proj-87654321",
              kind: "run",
              status: "done",
              live: false,
              archived: false,
              environment: "android",
              project: "shippopotamus-cloud-agent-compute-service",
              provider: "fly-machines",
              last_activity_at: "2026-12-06T11:00:00Z",
              event_count: 4,
            },
          ],
        };
      }
      if (url === "/api/sessions/setup-fail-12345678") {
        return {
          ok: true,
          json: async () => ({
            session_id: "setup-fail-12345678",
            kind: "setup",
            status: "failed",
            live: false,
            archived: false,
            environment: "cac-live-test",
            project: "cac-live-test",
            provider: "sprites",
            created_at: "2026-12-06T11:50:00Z",
            last_activity_at: "2026-12-06T12:00:00Z",
            event_count: 11,
            failure: { error: "Setup script exited with status 1: missing dependency", at: "2026-12-06T12:00:00Z" },
            todos: [],
            messages: [],
            tool_calls: [],
            processes: [],
            intent_notes: [],
          }),
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });

  try {
    const view = dom.render(React.createElement(App, { hashMode: false }));
    await dom.flush(30);

    // 1. Sessions table headers: exactly 5 default columns + Actions
    const thTexts = Array.from(view.container.querySelectorAll("table.sessions-table thead th")).map((th) =>
      (th.textContent || "").trim(),
    );
    assert.deepEqual(thTexts, ["Status", "Project", "Environment", "Session", "Last activity↓", "Actions"]);

    // Default collapsed rows omit Provider and Event count cells
    const tableTextBefore = view.container.querySelector("table.sessions-table")?.textContent || "";
    assert.equal(tableTextBefore.includes("fly-machines"), false);
    assert.equal(view.container.querySelector(".session-detail-row"), null);

    // 2. Expand row by clicking chevron and by clicking row
    const expandBtn = view.getByRole("button", { name: "Expand details for session setup-fa" });
    dom.fireEvent.click(expandBtn);
    await dom.flush(10);
    assert.equal(expandBtn.getAttribute("aria-expanded"), "true");
    const detailPanel = view.container.querySelector(".session-detail-panel");
    assert.ok(detailPanel);
    const detailText = detailPanel.textContent || "";
    assert.ok(detailText.includes("sprites"), "expanded row shows provider");
    assert.ok(detailText.includes("11"), "expanded row shows event count");
    assert.ok(detailText.includes("Setup"), "expanded row shows kind");
    assert.ok(detailText.includes("setup-fail-12345678"), "expanded row shows full session ID");
    assert.ok(detailText.includes("Setup script exited with status 1: missing dependency"), "expanded row shows error text");

    // Clicking the second row itself expands it
    const secondRow = Array.from(view.container.querySelectorAll("tr.session-row"))[1];
    dom.fireEvent.click(secondRow);
    await dom.flush(10);
    const expandedPanels = view.container.querySelectorAll(".session-detail-panel");
    assert.equal(expandedPanels.length, 2);
    assert.ok((expandedPanels[1].textContent || "").includes("fly-machines"));

    // 3. More-vert menu: opens, closes on outside click and Escape, Copy ID and Archive work
    const trigger1 = view.getByRole("button", { name: "Actions for session setup-fa" });
    dom.fireEvent.click(trigger1);
    assert.ok(view.getByRole("menu", { name: "Actions for session setup-fa" }));
    assert.ok(view.getByRole("menuitem", { name: "Copy ID" }));
    assert.ok(view.getByRole("menuitem", { name: "Archive" }));

    // Outside click closes menu
    dom.fireEvent.click(document.body);
    assert.equal(view.container.querySelector('[role="menu"]'), null);

    // Escape closes menu
    dom.fireEvent.click(trigger1);
    assert.ok(view.getByRole("menu"));
    dom.fireEvent.keyDown(document, { key: "Escape" });
    assert.equal(view.container.querySelector('[role="menu"]'), null);

    // Copy ID from popup menu
    dom.fireEvent.click(trigger1);
    dom.fireEvent.click(view.getByRole("menuitem", { name: "Copy ID" }));
    await dom.flush(15);
    assert.deepEqual(dom.copiedTexts, ["setup-fail-12345678"]);
    assert.equal(view.container.querySelector('[role="menu"]'), null);

    // Archive from popup menu
    dom.fireEvent.click(view.getByRole("button", { name: "Actions for session done-pro" }));
    dom.fireEvent.click(view.getByRole("menuitem", { name: "Archive" }));
    await dom.flush(20);
    assert.deepEqual(posts, ["/api/sessions/done-proj-87654321/archive"]);
    assert.equal(view.container.querySelector('[role="menu"]'), null);

    // 4. Session detail page header: top-bar back link, no breadcrumb, labeled metadata, unclipped pills
    dom.fireEvent.click(view.container.querySelector('a[href="/sessions/setup-fail-12345678"]')!);
    await dom.flush(30);

    const mainEl = view.container.querySelector("main")!;
    const headerEl = mainEl.querySelector(".session-header")!;
    assert.ok(headerEl, "renders .session-header");
    assert.equal(headerEl.querySelector('nav[aria-label="Breadcrumb"]'), null, "no breadcrumb nav");

    const topbar = mainEl.querySelector(".session-detail-topbar")!;
    assert.ok(topbar, "renders the session-detail top bar");
    const backLink = topbar.querySelector('a.session-detail-back[href="/"]')!;
    assert.ok(backLink, "top bar has the back link to /");
    assert.equal((backLink.textContent || "").trim(), "← All sessions");

    const pills = headerEl.querySelector(".session-pills")!;
    assert.ok(pills);
    assert.ok((pills.textContent || "").includes("failed"));
    assert.ok((pills.textContent || "").includes("Historical"));
    assert.ok((pills.textContent || "").includes("Setup"));

    const headerText = headerEl.textContent || "";
    assert.ok(headerText.includes("Environment: cac-live-test"));
    assert.ok(headerText.includes("Provider: sprites"));
    // Project name appears in Project: label and Environment: label (2 total, not bare links)
    assert.equal(headerText.match(/cac-live-test/g)?.length, 2);
    assert.ok(headerText.includes("Project: cac-live-test"), "header shows the project field");
    assert.ok(headerText.includes("Started"), "header shows the start time");
    assert.ok(headerText.includes("Finished"), "header shows the finish time");
    assert.ok(headerText.includes("Runtime 10m"), "header shows runtime from created and failure timestamps");
    assert.ok(view.getByRole("button", { name: "Archive session" }), "terminal detail offers Archive session in the header");

    // Two-column detail layout: timeline main column plus rail with todos, details, vault, recent events
    assert.ok(mainEl.querySelector(".session-detail-layout"), "renders the detail layout grid");
    assert.ok(mainEl.querySelector(".session-detail-main"), "renders the timeline main column");
    const railEl = mainEl.querySelector(".session-detail-rail")!;
    assert.ok(railEl, "renders the detail rail");
    const railText = railEl.textContent || "";
    assert.ok(railText.includes("Todos"), "rail shows todos");
    assert.ok(railText.includes("Session details"), "rail shows session details");
    assert.ok(railText.includes("Vault secrets"), "rail shows vault secrets");
    assert.ok(railText.includes("Recent events"), "rail shows recent events");
    assert.ok(mainEl.querySelector("#session-event-log"), "full event log section keeps its anchor id");

    // Top-bar "All sessions" link navigates back to "/"
    dom.fireEvent.click(backLink);
    await dom.flush(25);
    assert.equal(dom.win.location.pathname, "/");
    assert.ok(view.container.querySelector("table.sessions-table"));
  } finally {
    await dom.cleanup();
  }
});

test("tenant account view: /system shows Account, System nav entries stay absent (ENC-804)", { timeout: 30_000 }, async () => {
  const fetchedPaths: string[] = [];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/system",
    fetchImpl: async (url: string) => {
      fetchedPaths.push(url);
      if (url === "/api/account") {
        return {
          ok: true,
          json: async () => ({ tenantId: "tenant-a", kind: "tenant", entitlement: "entitled" }),
        };
      }
      if (url === "/api/sessions") {
        return { ok: true, json: async () => [] };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });

  try {
    const view = dom.render(React.createElement(App, { hashMode: false }));
    await dom.flush(30);

    const mainEl = view.container.querySelector("main")!;
    const mainText = mainEl.textContent || "";
    assert.ok(mainText.includes("Account"), "direct /system visit renders the Account page for a tenant");
    assert.ok(mainText.includes("tenant-a"));
    assert.ok(mainText.includes("Tenant account"));
    assert.ok(mainText.includes("Entitled"));
    assert.ok(mainText.includes("Manage MCP tokens"));
    assert.equal(view.container.querySelector("#nav-system"), null, "desktop System nav absent for tenant");
    assert.equal(view.container.querySelector("#mnav-system"), null, "mobile System nav absent for tenant");
    assert.equal(view.container.querySelector("#nav-badge-system"), null, "DLQ badge absent for tenant");
    assert.ok(view.container.querySelector("#nav-account"), "Account nav present");
    assert.ok(view.container.querySelector("#mnav-account"), "mobile Account nav present");
    assert.equal(fetchedPaths.includes("/api/system"), false, "tenant view never polls /api/system");

    // Account nav entry reaches the same page by client-side route.
    dom.fireEvent.click(view.container.querySelector("#nav-account")!);
    await dom.flush(30);
    assert.equal(dom.win.location.pathname, "/account");
    assert.ok((view.container.querySelector("main")!.textContent || "").includes("tenant-a"));
  } finally {
    await dom.cleanup();
  }
});

test("account view: failed /api/account fetch renders the unavailable state, never Loading (ENC-804)", { timeout: 30_000 }, async () => {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/account",
    fetchImpl: async (url: string) => {
      if (url === "/api/account") {
        throw new Error("account fetch failed");
      }
      if (url === "/api/sessions") {
        return { ok: true, json: async () => [] };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });

  try {
    const view = dom.render(React.createElement(App, { hashMode: false }));
    await dom.flush(30);

    const mainText = view.container.querySelector("main")!.textContent || "";
    assert.ok(mainText.includes("Account details are unavailable right now."), "failed account fetch renders the error state");
    assert.ok(mainText.includes("The rest of the dashboard keeps working."));
    assert.equal(mainText.includes("Loading..."), false, "resolved failure never sits on Loading");
  } finally {
    await dom.cleanup();
  }
});
