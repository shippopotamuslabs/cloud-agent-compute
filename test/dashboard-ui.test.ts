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
import { DASHBOARD_CSS } from "../src/dashboard-styles.js";
import { App } from "../src/web/App.js";
import { SessionTree } from "../src/web/components/SessionTree.js";
import { Sidebar } from "../src/web/components/Sidebar.js";
import { DashboardActionsContext } from "../src/web/context.js";
import { SessionsPage } from "../src/web/pages/SessionsPage.js";
import { SessionDetailPage } from "../src/web/pages/SessionDetailPage.js";
import { AccountPage } from "../src/web/pages/AccountPage.js";
import { AdminPage } from "../src/web/pages/AdminPage.js";
import { SystemHooksPage } from "../src/web/pages/SystemHooksPage.js";
import { SystemOverviewPage } from "../src/web/pages/SystemOverviewPage.js";
import { SystemStoragePage } from "../src/web/pages/SystemStoragePage.js";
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

/** ENC-1010 fake paged wake envelope: mirrors the server scope ordering. */
function fakeWakePaged<T extends { id: number; delivered: boolean }>(all: readonly T[], urlStr: string) {
  const u = new URL(urlStr, "http://localhost");
  const scope = u.searchParams.get("scope") ?? "pending";
  const limit = Number(u.searchParams.get("limit") ?? "50");
  const offset = Number(u.searchParams.get("offset") ?? "0");
  const pendingAsc = all.filter((r) => !r.delivered).sort((a, b) => a.id - b.id);
  const pendingDesc = [...pendingAsc].reverse();
  const deliveredDesc = all.filter((r) => r.delivered).sort((a, b) => b.id - a.id);
  let ordered: T[];
  let total: number;
  if (scope === "pending") {
    ordered = pendingAsc;
    total = pendingAsc.length;
  } else if (scope === "delivered") {
    ordered = deliveredDesc;
    total = deliveredDesc.length;
  } else {
    ordered = [...pendingDesc, ...deliveredDesc];
    total = all.length;
  }
  return {
    records: ordered.slice(offset, offset + limit),
    total,
    pending_total: pendingAsc.length,
    delivered_total: deliveredDesc.length,
    limit,
    offset,
    scope,
  };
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
    assert.match(dashHtml, /\.session-group-card\s*\{[^}]*border-radius:\s*12px/, "rounded sessions group cards");
    assert.match(dashHtml, /\.sessions-page-inner\s*\{[^}]*max-width:\s*72rem[^}]*margin-inline-start:\s*0/, "left-aligned max-width sessions container (no void beside the sidebar)");
    assert.match(dashHtml, /\.session-status-dot\.is-pulsing\s*\{[^}]*animation:/, "pulsing running status dot");
    assert.ok(dashHtml.includes("@keyframes session-status-pulse"), "status pulse keyframes");
    assert.ok(dashHtml.includes(".session-row .row-menu-trigger"), "kebab opacity scoped to session rows");
    assert.equal(dashHtml.includes("table.sessions-table"), false, "sessions table anatomy retired");
    for (const cls of [
      ".session-group-card",
      ".sessions-page-inner",
      ".session-status-dot",
      ".session-id-copy",
      ".sessions-status-pill",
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
    assert.ok(dashHtml.includes('aria-label="Environments" title="Environments"'), "shell nav link Environments has accessible name and tooltip");
    assert.ok(dashHtml.includes("cac_sidebar_collapsed"), "pre-paint script applies saved sidebar state");
    assert.ok(dashHtml.includes('data-collapsed","true"'), "pre-paint script sets collapsed before React bundle");
    assert.match(dashHtml, /#live-text\s*\{[^}]*clip:\s*rect\(0, 0, 0, 0\)/, "live text stays in accessibility tree when collapsed");
    assert.match(dashHtml, /\.kpi-pill\s*\{[^}]*border-radius:\s*9999px/, "kpi-pill keeps full-pill resting shape");
    assert.equal(dashHtml.includes('id="nav-system" href="/system"'), false, "no standalone System nav link (ENC-1012)");
    assert.ok(dashHtml.includes('id="nav-settings"'), "Settings button links to the system area");
    assert.ok(dashHtml.includes('id="nav-badge-system"'), "System danger badge rides the Settings button");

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
    assert.equal(dashHtml.includes("Session log"), false, "brand subtitle removed (ENC-1012)");
    assert.ok(dashHtml.includes('<span id="live-text">Connecting...</span>'), "live indicator lives in the brand block (ENC-1012)");
    assert.equal(dashHtml.includes("sidebar-footer"), false, "sidebar footer removed (ENC-1012)");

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
    if (path === "/api/sessions" || path.startsWith("/api/sessions?")) {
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
      Array.from(view.container.querySelectorAll("main section > h2, main section .sessions-heading > h2")).map(
        (el) => el.textContent || "",
      );
    const navSessions = view.container.querySelector("#nav-sessions")!;
    const navEnvs = view.container.querySelector("#nav-envs")!;
    const navSettings = view.container.querySelector("#nav-settings")!;

    // 1. Initial route "/" renders ONLY Sessions (account fetched once at app level, ENC-804)
    // The second /api/sessions call is the sidebar session tree fetch (ENC-1007).
    assert.deepEqual(fetchedPaths, ["/api/sessions", "/api/sessions?limit=50&offset=0&archived=exclude&sort=activity-desc", "/api/account"]);
    assert.deepEqual(sectionTitles(), ["Sessions"]);
    assert.equal(navSessions.classList.contains("active"), true);
    assert.equal(navSessions.getAttribute("aria-current"), "page");
    assert.equal(navEnvs.classList.contains("active"), false);
    assert.equal(navSettings.classList.contains("active"), false);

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

    // 3. Open Settings, click its Overview row -> client-side route to /system overview panels (ENC-1012)
    fetchedPaths.length = 0;
    assert.equal(view.container.querySelector("#nav-system-overview"), null, "popup rows absent until Settings opens");
    dom.fireEvent.click(navSettings);
    await dom.flush(25);
    dom.fireEvent.click(view.container.querySelector("#nav-system-overview")!);
    await dom.flush(25);
    assert.equal(dom.win.location.pathname, "/system");
    assert.deepEqual(fetchedPaths, ["/api/system"]);
    assert.deepEqual(sectionTitles(), ["System overview", "Sprites"]);
    assert.equal(navSettings.classList.contains("active"), true, "Settings button carries the active tint on system pages");
    assert.equal(navSettings.getAttribute("aria-current"), null, "Settings button carries no aria-current; the popup row does");
    assert.equal(view.container.querySelector(".sidebar-settings-menu"), null, "popup closes on the route change");
    dom.fireEvent.click(navSettings);
    await dom.flush(25);
    const navSystemOverview = view.container.querySelector("#nav-system-overview")!;
    assert.ok(navSystemOverview, "System overview subgroup rendered");
    assert.equal(navSystemOverview.classList.contains("active"), true);
    assert.equal(navSystemOverview.getAttribute("aria-current"), "page");
    assert.ok(view.container.querySelector("#nav-system-hooks"), "System hooks subgroup rendered");
    assert.ok(view.container.querySelector("#nav-system-storage"), "System storage subgroup rendered");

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
    assert.equal(
      view.container.querySelector("#nav-sessions")!.classList.contains("active"),
      false,
      "All sessions row is active only on the sessions list route, not session detail (ENC-1012)",
    );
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
    // The SSE refresh also refetches the sidebar tree's /api/sessions (ENC-1007);
    // the race guard under test is the environments pair, resolved newest first.
    assert.equal(pendingResponses.length, 3);
    const envPending = pendingResponses.filter((p) => p.path === "/api/environments");
    assert.equal(envPending.length, 2);
    envPending[1].resolve(dataForPath("/api/environments"));
    await dom.flush(20);
    envPending[0].resolve(dataForPath("/api/environments"));
    await dom.flush(20);
    for (const p of pendingResponses) p.resolve(dataForPath(p.path));
    await dom.flush(20);
    assert.deepEqual(sectionTitles(), ["Environments"]);
    assert.equal(view.container.querySelectorAll(".env-card").length, 3);

    // 8. Stale cross-route fetch does not overwrite new route
    pendingResponses = [];
    dom.fireEvent.click(navSessions);
    await dom.flush(10);
    dom.fireEvent.click(navSettings);
    await dom.flush(10);
    dom.fireEvent.click(view.container.querySelector("#nav-system-overview")!);
    await dom.flush(10);
    assert.equal(pendingResponses.length, 2);
    pendingResponses[1].resolve(dataForPath("/api/system"));
    await dom.flush(20);
    pendingResponses[0].resolve(dataForPath("/api/sessions"));
    await dom.flush(20);
    assert.equal(dom.win.location.pathname, "/system");
    assert.deepEqual(sectionTitles(), ["System overview", "Sprites"]);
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
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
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
    assert.equal((view.container.querySelector(".sessions-page-inner")?.textContent || "").includes("bloviate"), false);
    assert.ok((view.container.querySelector(".sessions-page-inner")?.textContent || "").includes("stratum"));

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
    assert.ok(view.getByRole("checkbox", { name: "Done (2)" }), "done count increments in the status menu (ENC-1010 facets cover the full unfiltered set, not the search subset)");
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
    await dom.flush(30);
    const archRowsText = Array.from(view.container.querySelectorAll(".session-row"))
      .map((el) => el.textContent || "")
      .join("\n");
    assert.ok(archRowsText.includes("old-proj"));
    assert.equal(archRowsText.includes("stratum"), false, "archived-only rows exclude live sessions (banner aside)");

    // Switch back to all statuses with archived excluded
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: "All" }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: "Archived (1)" }));
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    await dom.flush(30);
    assert.ok(
      Array.from(view.container.querySelectorAll(".session-row")).some((el) =>
        (el.textContent || "").includes("stratum"),
      ),
      "back to the default view",
    );

    // Project header sorts ascending within groups (ENC-1009: folder order
    // stays newest-activity, so the global project order no longer holds;
    // the header sort state and the group order carry the assertion).
    dom.fireEvent.click(view.getByRole("button", { name: "Sort by project" }));
    const projectSortBtn = view.getByRole("button", { name: "Sort by project" });
    assert.equal(projectSortBtn.getAttribute("aria-pressed"), "true", "project sort pressed");
    assert.ok((projectSortBtn.textContent || "").includes("↑"), "project sort ascending arrow");
    const sortedListText = view.container.querySelector(".sessions-page-inner")?.textContent || "";
    assert.ok(sortedListText.indexOf("stratum") < sortedListText.indexOf("bloviate"), "project groups keep activity folder order");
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

test("dashboard environments management, detail page history, and system overview/providers", { timeout: 30_000 }, async () => {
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
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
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

    // Navigate to /system -> Overview (.stats-grid), Compute providers, DLQ.
    // The wake feed moved to System hooks (phase B), off this page.
    dom.fireEvent.click(view.container.querySelector("#nav-settings")!);
    await dom.flush(30);
    dom.fireEvent.click(view.container.querySelector("#nav-system-overview")!);
    await dom.flush(30);
    const sysText = mainEl.textContent || "";
    assert.ok(view.container.querySelector(".stats-grid"), "renders .stats-grid on System page");
    assert.ok(sysText.includes("Cloudflare Queues"));
    assert.ok(sysText.includes("sprites") && sysText.includes("disabled in service mode"));
    assert.equal(sysText.includes("session.waiting"), false, "wake feed no longer renders on the overview");
    assert.ok(sysText.includes("Dead letters"), "overview keeps the Dead letters count card (DLQ list moved to Admin, ENC-1005)");
    assert.equal(sysText.includes("Dead-letter queue is empty. Every published event landed in the log."), false, "DLQ list no longer renders on the overview");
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
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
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
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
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

    // 1. Card layout: no table headers; toolbar sort and status controls carry the state
    assert.equal(view.container.querySelector("table.sessions-table"), null, "no sessions table");
    assert.equal(view.container.querySelectorAll(".session-group-card").length > 0, true, "group cards render");
    assert.equal(view.container.querySelectorAll(".session-row").length, 2, "two session rows render");
    const activitySortBtn = view.getByRole("button", { name: "Sort by last activity" });
    assert.equal(activitySortBtn.getAttribute("aria-pressed"), "true", "activity sort pressed by default");
    assert.ok((activitySortBtn.textContent || "").includes("↓"), "activity sort descending arrow by default");
    assert.ok(view.getByRole("button", { name: "Filter by status" }), "status funnel in toolbar");
    assert.ok(view.getByRole("button", { name: "Filter by environment" }), "environment funnel in toolbar");

    // Default collapsed rows omit Provider and Event count cells
    const tableTextBefore = view.container.querySelector(".sessions-page-inner")?.textContent || "";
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
    const secondRow = Array.from(view.container.querySelectorAll("div.session-row"))[1];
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
    assert.equal((backLink.textContent || "").trim(), "← Dashboard");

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

    // Top-bar Dashboard back link navigates to "/"
    dom.fireEvent.click(backLink);
    await dom.flush(25);
    assert.equal(dom.win.location.pathname, "/");
    assert.ok(view.container.querySelector(".session-group-card"), "group cards render after returning to the list");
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
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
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
    assert.ok(view.container.querySelector("#mnav-account"), "mobile Account nav present");
    assert.equal(fetchedPaths.includes("/api/system"), false, "tenant view never polls /api/system");

    // Settings popup for a tenant carries Account and Tokens only: no System rows, no Admin (ENC-1012).
    dom.fireEvent.click(view.container.querySelector("#nav-settings")!);
    await dom.flush(30);
    assert.equal(view.container.querySelector("#nav-system-overview"), null, "System overview row absent for tenant");
    assert.equal(view.container.querySelector("#nav-system-hooks"), null, "System hooks row absent for tenant");
    assert.equal(view.container.querySelector("#nav-system-storage"), null, "System storage row absent for tenant");
    assert.equal(view.container.querySelector("#nav-admin"), null, "Admin row absent for tenant");
    assert.ok(view.container.querySelector("#nav-account"), "Account row present for tenant");
    assert.ok(view.container.querySelector("#nav-tokens"), "Tokens row present for tenant");

    // Account row reaches the same page by client-side route.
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
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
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

test("system overview: sprite quota counts and holders, full warning, providers, and DLQ count card (ENC-1004, DLQ list moved ENC-1005)", { timeout: 30_000 }, async () => {
  const payload = {
    dlq_count: 1,
    dlq: [
      {
        type: "session.started",
        session_id: "sess-deadletter1",
        seq: 7,
        attempts: 3,
        dead_lettered_at: "2026-12-06T11:00:00Z",
        last_error: "example validation failure",
      },
    ],
    version: "1.2.3",
    broker: "local",
    uptime_ms: 62000,
    sse_clients: 2,
    providers: [
      { name: "sprites", available: true, reason: null },
      { name: "local", available: false, reason: "local provider disabled" },
    ],
    sprites_quota: {
      limit: 3,
      in_use: 3,
      holders: [
        { name: "cac-sean-aaaaaaaaaaaaaaaa", session_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
        { name: "cac-sean-bbbbbbbbbbbbbbbb", session_id: null },
        { name: "cac-sean-cccccccccccccccc", session_id: "cccccccc-dddd-4eee-8fff-000000000000" },
      ],
    },
    webhook: { configured: true },
    counts: {
      sessions_total: 9,
      sessions_live: 4,
      sessions_waiting: 1,
      environments_pending_approval: 2,
    },
    wakes: { pending: 5, total: 12, recent: [] },
  };
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/system",
    fetchImpl: async (url: string) => {
      if (url === "/api/system") return { ok: true, json: async () => payload };
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const dlqCounts: number[] = [];
    const view = dom.render(
      React.createElement(SystemOverviewPage, {
        refreshTick: 0,
        onDlqCountChange: (count: number) => dlqCounts.push(count),
      }),
    );
    await dom.flush(30);
    const text = view.container.textContent || "";
    assert.ok(text.includes("Sprites in use"), "quota panel label");
    assert.ok(text.includes("3 of 3"), "quota big number counts holders against the limit");
    assert.ok(
      text.includes("Quota full. New environments and sessions will fail until a sprite finishes or is reaped (Sessions page)."),
      "full quota warning copy",
    );
    assert.ok(text.includes("cac-sean-aaaaaaaaaaaaaaaa"), "holder sprite name listed");
    assert.ok(text.includes("cac-sean-bbbbbbbbbbbbbbbb"), "holder without a session still listed");
    const sessionLink = view.container.querySelector('a[href="/sessions/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]');
    assert.ok(sessionLink, "holder with a session links to the session");
    assert.equal(
      view.container.querySelector('a[href="/sessions/null"]'),
      null,
      "holder without a session renders no session link",
    );
    assert.ok(text.includes("sprites"), "provider name listed");
    assert.ok(text.includes("available"), "provider availability badge listed");
    assert.ok(text.includes("local provider disabled"), "provider reason listed");
    assert.ok(text.includes("Dead letters"), "Dead letters count card listed on the overview");
    assert.equal(text.includes("Dead-letter queue"), false, "DLQ list moved to the Admin page (ENC-1005)");
    assert.equal(text.includes("example validation failure"), false, "DLQ error no longer listed on the overview");
    assert.deepEqual(dlqCounts, [1], "onDlqCountChange fires with the DLQ length");
    assert.equal(dom.win.document.title, "CAC: System overview");
    assert.equal(text.includes("Wake feed"), false, "wake feed moved out of the overview page");
  } finally {
    await dom.cleanup();
  }
});

test("system storage: per-tenant table, database and file rows, volume free, and budget (ENC-1004)", { timeout: 30_000 }, async () => {
  const payload = {
    dlq_count: 0,
    dlq: [],
    storage: {
      tenants: [
        { tenantId: "tenant-a", events: 42, payloadBytes: 1536 },
        { tenantId: "tenant-b", events: 7, payloadBytes: 512 },
      ],
      database: { bytes: 1048576, freelistBytes: 1024 },
      files: { eventsDbBytes: 2097152, eventsDbWalBytes: 2048 },
      dataDirFreeBytes: null,
      tenant_event_budget_bytes: 10485760,
    },
  };
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/system/storage",
    fetchImpl: async (url: string) => {
      if (url === "/api/system") return { ok: true, json: async () => payload };
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(React.createElement(SystemStoragePage, { refreshTick: 0 }));
    await dom.flush(30);
    const text = view.container.textContent || "";
    assert.ok(text.includes("Per-tenant event log"), "tenant table heading");
    const rows = Array.from(view.container.querySelectorAll(".system-table tbody tr"));
    assert.equal(rows.length, 2, "one row per tenant");
    assert.ok((rows[0].textContent || "").includes("tenant-a"));
    assert.ok((rows[0].textContent || "").includes("42"));
    assert.ok((rows[0].textContent || "").includes("1.5 KB"), "payload bytes formatted");
    assert.ok((rows[1].textContent || "").includes("512 B"), "small payload bytes formatted");
    assert.ok(text.includes("Database bytes"), "database row");
    assert.ok(text.includes("1 MB"), "database bytes formatted");
    assert.ok(text.includes("Freelist bytes"), "freelist row");
    assert.ok(text.includes("events.db file"), "events db file row");
    assert.ok(text.includes("2 MB"), "events db file bytes formatted");
    assert.ok(text.includes("events.db-wal file"), "wal file row");
    assert.ok(text.includes("Volume free"), "volume free row");
    assert.ok(text.includes("unavailable"), "null volume free renders unavailable");
    assert.ok(text.includes("Tenant event budget"), "budget row");
    assert.ok(text.includes("10 MB per tenant"), "budget value formatted");
    assert.equal(dom.win.document.title, "CAC: System storage");
  } finally {
    await dom.cleanup();
  }
});

test("tenant account view: /system/storage lands on Account and never polls /api/system (ENC-1004)", { timeout: 30_000 }, async () => {
  const fetchedPaths: string[] = [];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/system/storage",
    fetchImpl: async (url: string) => {
      fetchedPaths.push(url);
      if (url === "/api/account") {
        return {
          ok: true,
          json: async () => ({ tenantId: "tenant-a", kind: "tenant", entitlement: "entitled" }),
        };
      }
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
        return { ok: true, json: async () => [] };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(React.createElement(App, { hashMode: false }));
    await dom.flush(30);
    const mainText = view.container.querySelector("main")!.textContent || "";
    assert.ok(mainText.includes("Tenant account"), "tenant on a System subpath sees the Account page");
    assert.equal(view.container.querySelector("#nav-system-storage"), null, "storage subgroup absent for tenant");
    assert.equal(fetchedPaths.includes("/api/system"), false, "tenant view never polls /api/system");
  } finally {
    await dom.cleanup();
  }
});

test("system hooks: wake feed labels, session links, per-record mark delivered, and webhook configured (ENC-1004)", { timeout: 30_000 }, async () => {
  interface WakeRow {
    id: number;
    condition: string;
    session_id: string;
    event_seq: number;
    created_at: string;
    delivered: boolean;
  }
  const all: WakeRow[] = [
    { id: 1, condition: "session.completed", session_id: "11111111-aaaa-4bbb-8ccc-dddddddddddd", event_seq: 3, created_at: "2026-12-06T10:00:00Z", delivered: false },
    { id: 2, condition: "session.waiting", session_id: "22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee", event_seq: 5, created_at: "2026-12-06T12:00:00Z", delivered: false },
    { id: 3, condition: "env.published", session_id: "33333333-cccc-4ddd-8eee-ffffffffffff", event_seq: 9, created_at: "2026-12-06T09:00:00Z", delivered: true },
  ];
  const deliveredIds = new Set<number>([3]);
  const posts: Array<{ url: string; method: string }> = [];
  let wakeGets = 0;
  const withDelivered = (r: WakeRow): WakeRow => ({ ...r, delivered: deliveredIds.has(r.id) });
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/system/hooks",
    fetchImpl: async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/wake?")) {
        wakeGets += 1;
        return { ok: true, json: async () => fakeWakePaged(all.map(withDelivered), url) };
      }
      if (url === "/api/system") {
        return {
          ok: true,
          json: async () => ({
            dlq_count: 0,
            dlq: [],
            webhook: { configured: true },
            wakes: { pending: all.filter((r) => !deliveredIds.has(r.id)).length, total: all.length, recent: [...all].map(withDelivered).reverse() },
          }),
        };
      }
      const deliveredMatch = url.match(/^\/api\/wake\/(\d+)\/delivered$/);
      if (deliveredMatch && init?.method === "POST") {
        posts.push({ url, method: init.method });
        deliveredIds.add(Number.parseInt(deliveredMatch[1], 10));
        return { ok: true, json: async () => ({ ok: true }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const toasts: Array<{ message: string; tone?: string }> = [];
    const view = dom.render(
      React.createElement(
        DashboardActionsContext.Provider,
        {
          value: {
            navigate: () => {},
            showToast: (message: string, tone?: string) => toasts.push({ message, tone }),
            triggerRefresh: () => {},
          },
        },
        React.createElement(SystemHooksPage, { refreshTick: 0 }),
      ),
    );
    await dom.flush(30);
    const text = view.container.textContent || "";
    assert.ok(text.includes("Hooks"), "hooks heading rendered");
    assert.ok(text.includes("Session finished"), "session.completed rendered as a sentence");
    assert.ok(text.includes("Session needs an answer"), "session.waiting rendered as a sentence");
    assert.ok(text.includes("Environment published"), "env.published rendered as a sentence");
    assert.equal(text.includes("session.completed"), false, "raw condition never rendered");
    assert.equal(text.includes("session.waiting"), false, "raw condition never rendered");
    assert.equal(text.includes("env.published"), false, "raw condition never rendered");
    assert.ok(text.includes("Webhook outgoing: configured."), "webhook configured status rendered");
    assert.ok(dom.win.document.title === "CAC: System hooks", "hooks title set");

    const rows = Array.from(view.container.querySelectorAll(".system-table tbody tr"));
    assert.equal(rows.length, 3, "merged feed dedupes pending and recent by id");
    assert.ok((rows[0].textContent || "").includes("Session needs an answer"), "newest pending record first");
    assert.ok((rows[1].textContent || "").includes("Session finished"), "older pending record second");
    assert.ok((rows[2].textContent || "").includes("Environment published"), "delivered record after pending records");
    const sessionLink = view.container.querySelector('a[href="/sessions/22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee"]');
    assert.ok(sessionLink, "session cell links to the session");
    assert.ok((sessionLink!.textContent || "").includes("22222222"), "session link shows the short id");

    const markButtons = Array.from(view.container.querySelectorAll("button")).filter(
      (b) => b.textContent === "Mark delivered",
    );
    assert.equal(markButtons.length, 2, "one mark-delivered button per pending record");
    const wakeGetsBefore = wakeGets;
    dom.fireEvent.click(markButtons[0]);
    await dom.flush(30);
    assert.deepEqual(posts, [{ url: "/api/wake/2/delivered", method: "POST" }], "per-record action posts to the delivered route");
    assert.ok(wakeGets > wakeGetsBefore, "feed refetches after marking delivered");
    assert.ok(
      toasts.some((t) => t.message === "Marked delivered." && t.tone === "ok"),
      "per-record success toast fires",
    );
    const buttonsAfter = Array.from(view.container.querySelectorAll("button")).filter(
      (b) => b.textContent === "Mark delivered",
    );
    assert.equal(buttonsAfter.length, 1, "marked record no longer offers mark delivered");
  } finally {
    await dom.cleanup();
  }
});

test("system hooks: mark all delivered posts each pending record and reports partial failure; webhook absent states (ENC-1004)", { timeout: 30_000 }, async () => {
  const pending = [
    { id: 11, condition: "process.failed", session_id: "aaaaaaaa-1111-4111-8111-111111111111", event_seq: 1, created_at: "2026-12-06T10:00:00Z", delivered: false },
    { id: 12, condition: "intent.note_left", session_id: "bbbbbbbb-2222-4222-8222-222222222222", event_seq: 2, created_at: "2026-12-06T11:00:00Z", delivered: false },
    { id: 13, condition: "session.failed", session_id: "cccccccc-3333-4333-8333-333333333333", event_seq: 3, created_at: "2026-12-06T12:00:00Z", delivered: false },
  ];
  const posts: string[] = [];
  const deliveredIds = new Set<number>();
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/system/hooks",
    fetchImpl: async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/wake?")) {
        return {
          ok: true,
          json: async () => fakeWakePaged(pending.map((r) => ({ ...r, delivered: deliveredIds.has(r.id) })), url),
        };
      }
      if (url === "/api/system") {
        return { ok: true, json: async () => ({ dlq_count: 0, dlq: [], webhook: { configured: false }, wakes: { pending: 3 - deliveredIds.size, total: 3, recent: pending } }) };
      }
      const deliveredMatch = url.match(/^\/api\/wake\/(\d+)\/delivered$/);
      if (deliveredMatch && init?.method === "POST") {
        posts.push(url);
        if (deliveredMatch[1] === "12") return { ok: false, status: 404, json: async () => ({ error: "no undelivered wake record 12" }) };
        deliveredIds.add(Number.parseInt(deliveredMatch[1], 10));
        return { ok: true, json: async () => ({ ok: true }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const toasts: Array<{ message: string; tone?: string }> = [];
    const view = dom.render(
      React.createElement(
        DashboardActionsContext.Provider,
        {
          value: {
            navigate: () => {},
            showToast: (message: string, tone?: string) => toasts.push({ message, tone }),
            triggerRefresh: () => {},
          },
        },
        React.createElement(SystemHooksPage, { refreshTick: 0 }),
      ),
    );
    await dom.flush(30);
    const text = view.container.textContent || "";
    assert.ok(text.includes("Background process failed"), "process.failed rendered as a sentence");
    assert.ok(text.includes("Note left on a session"), "intent.note_left rendered as a sentence");
    assert.ok(text.includes("Session failed"), "session.failed rendered as a sentence");
    assert.ok(
      text.includes("No outgoing webhook configured. Wake records wait here until collected or marked delivered."),
      "webhook not-configured copy rendered",
    );
    const markAll = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Mark all delivered");
    assert.ok(markAll, "mark all button rendered");
    dom.fireEvent.click(markAll!);
    await dom.flush(30);
    assert.deepEqual(
      posts,
      ["/api/wake/11/delivered", "/api/wake/12/delivered", "/api/wake/13/delivered"],
      "mark all posts every pending record in pending scope order (oldest first)",
    );
    assert.ok(
      toasts.some((t) => t.message === "Marked 2 delivered. 1 could not be marked delivered." && t.tone === "err"),
      "partial failure toast summarizes marked and failed counts",
    );
  } finally {
    await dom.cleanup();
  }
});

test("system hooks: counts come from daemon totals when the wake feed fails and Mark all is disabled", { timeout: 30_000 }, async () => {
  const recent = [
    { id: 21, condition: "session.completed", session_id: "11111111-aaaa-4bbb-8ccc-dddddddddddd", event_seq: 3, created_at: "2026-12-06T10:00:00Z", delivered: false },
    { id: 22, condition: "session.waiting", session_id: "22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee", event_seq: 5, created_at: "2026-12-06T12:00:00Z", delivered: true },
  ];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/system/hooks",
    fetchImpl: async (url: string) => {
      if (url.startsWith("/api/wake")) {
        return { ok: false, status: 503, json: async () => ({ error: "wake feed down" }) };
      }
      if (url === "/api/system") {
        return {
          ok: true,
          json: async () => ({
            dlq_count: 0,
            dlq: [],
            webhook: { configured: false },
            wakes: { pending: 30, total: 40, recent },
          }),
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(
      React.createElement(
        DashboardActionsContext.Provider,
        {
          value: { navigate: () => {}, showToast: () => {}, triggerRefresh: () => {} },
        },
        React.createElement(SystemHooksPage, { refreshTick: 0 }),
      ),
    );
    await dom.flush(30);
    const text = view.container.textContent || "";
    assert.ok(text.includes("30 pending, 40 total"), "header counts come from the daemon totals, not the capped merged feed");
    assert.ok(text.includes("Pending wake feed unavailable"), "partial wake-feed failure is surfaced instead of silently clearing the error");
    const markAll = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent === "Mark all delivered",
    );
    assert.ok(markAll, "mark all button rendered");
    assert.equal((markAll as HTMLButtonElement).disabled, true, "Mark all is disabled while the pending feed is unavailable");
  } finally {
    await dom.cleanup();
  }
});

test("system hooks: Mark all delivered is disabled while a per-row mark is in flight", { timeout: 30_000 }, async () => {
  const pending = [
    { id: 31, condition: "session.completed", session_id: "11111111-aaaa-4bbb-8ccc-dddddddddddd", event_seq: 3, created_at: "2026-12-06T10:00:00Z", delivered: false },
    { id: 32, condition: "session.waiting", session_id: "22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee", event_seq: 5, created_at: "2026-12-06T12:00:00Z", delivered: false },
  ];
  const releaseRef: { fn: (() => void) | null } = { fn: null };
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/system/hooks",
    fetchImpl: async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/wake?")) return { ok: true, json: async () => fakeWakePaged(pending, url) };
      if (url === "/api/system") {
        return {
          ok: true,
          json: async () => ({ dlq_count: 0, dlq: [], webhook: { configured: false }, wakes: { pending: 2, total: 2, recent: pending } }),
        };
      }
      if (url === "/api/wake/32/delivered" && init?.method === "POST") {
        return await new Promise<{ ok: boolean; json: () => Promise<{ ok: boolean }> }>((resolve) => {
          releaseRef.fn = () => resolve({ ok: true, json: async () => ({ ok: true }) });
        });
      }
      const deliveredMatch = url.match(/^\/api\/wake\/(\d+)\/delivered$/);
      if (deliveredMatch && init?.method === "POST") {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(
      React.createElement(
        DashboardActionsContext.Provider,
        {
          value: { navigate: () => {}, showToast: () => {}, triggerRefresh: () => {} },
        },
        React.createElement(SystemHooksPage, { refreshTick: 0 }),
      ),
    );
    await dom.flush(30);
    const markButtons = Array.from(view.container.querySelectorAll("button")).filter(
      (b) => b.textContent === "Mark delivered",
    );
    assert.equal(markButtons.length, 2, "both pending records offer per-row mark");
    dom.fireEvent.click(markButtons[0]);
    await dom.flush(30);
    const markAllInFlight = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent === "Mark all delivered",
    ) as HTMLButtonElement;
    assert.ok(markAllInFlight, "mark all button rendered while a per-row mark is in flight");
    assert.equal(markAllInFlight.disabled, true, "Mark all is disabled while a per-row mark is in flight");
    assert.ok(releaseRef.fn, "per-row POST is in flight");
    releaseRef.fn!();
    await dom.flush(30);
  } finally {
    await dom.cleanup();
  }
});

test("system hooks: empty feed copy (ENC-1004)", { timeout: 30_000 }, async () => {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/system/hooks",
    fetchImpl: async (url: string) => {
      if (url.startsWith("/api/wake?")) return { ok: true, json: async () => fakeWakePaged([], url) };
      if (url === "/api/system") {
        return { ok: true, json: async () => ({ dlq_count: 0, dlq: [], webhook: { configured: false }, wakes: { pending: 0, total: 0, recent: [] } }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(React.createElement(SystemHooksPage, { refreshTick: 0 }));
    await dom.flush(30);
    const text = view.container.textContent || "";
    assert.ok(text.includes("No wake records yet."), "empty feed copy rendered");
  } finally {
    await dom.cleanup();
  }
});

test("account usage: provider rows, rate card version, and period from the usage payload (ENC-1004)", { timeout: 30_000 }, async () => {
  const fetchedPaths: string[] = [];
  const payload = {
    tenantId: "tenant-a",
    period: { from: "2026-11-17T00:00:00.000Z", to: "2026-12-17T00:00:00.000Z" },
    rateCardVersion: "v1-10c-per-hour",
    currency: "USD",
    totals: { sessions: 3, setupSessions: 0, verifyRuns: 0, lifetimeMs: 5_400_000, minutes: 90, costMicros: 2_500_000 },
    byProvider: [
      { provider: "sprites", sessions: 2, lifetimeMs: 3_600_000, costMicros: 1_500_000 },
      { provider: "local", sessions: 1, lifetimeMs: 1_800_000, costMicros: 0 },
    ],
  };
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/account",
    fetchImpl: async (url: string) => {
      fetchedPaths.push(url);
      if (url.startsWith("/api/usage?")) return { ok: true, json: async () => payload };
      // ENC-1013: the Account page GitHub widget reads its status here.
      if (url === "/api/account/github-installation") {
        return { ok: true, json: async () => ({ installationId: null, accountLogin: null, accountId: null, registeredAt: null }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(
      React.createElement(AccountPage, {
        account: { tenantId: "tenant-a", kind: "tenant", entitlement: "entitled", managementApiVersion: 1 },
        accountResolved: true,
      }),
    );
    await dom.flush(30);
    const text = view.container.textContent || "";
    assert.ok(text.includes("Usage (last 30 days)"), "usage panel heading rendered");
    assert.ok(text.includes("v1-10c-per-hour"), "rate card version named verbatim");
    assert.ok(text.includes("sprites"), "provider row rendered");
    assert.ok(text.includes("60 min"), "provider minutes rendered");
    assert.ok(text.includes("$1.50"), "provider cost rendered");
    assert.ok(text.includes("local"), "second provider row rendered");
    assert.ok(text.includes("$0.00"), "zero cost rendered");
    assert.ok(text.includes("Total"), "totals row rendered");
    assert.ok(text.includes("90 min"), "total minutes rendered");
    assert.ok(text.includes("$2.50"), "total cost rendered");
    assert.equal(text.includes("arrives with metering"), false, "stale metering line removed");
    assert.ok(text.includes("Manage MCP tokens"), "tokens link unchanged");
    assert.ok(
      fetchedPaths.some((p) => p.startsWith("/api/usage?from=") && p.includes("&to=")),
      "usage fetch requests the trailing period",
    );
  } finally {
    await dom.cleanup();
  }
});

test("account usage: fetch failure degrades quietly and the account page keeps working (ENC-1004)", { timeout: 30_000 }, async () => {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/account",
    fetchImpl: async () => {
      throw new Error("usage fetch failed");
    },
  });
  try {
    const view = dom.render(
      React.createElement(AccountPage, {
        account: { tenantId: "tenant-a", kind: "tenant", entitlement: "entitled", managementApiVersion: 1 },
        accountResolved: true,
      }),
    );
    await dom.flush(30);
    const text = view.container.textContent || "";
    assert.ok(text.includes("Usage is unavailable right now."), "quiet usage error rendered");
    assert.ok(text.includes("Tenant account"), "identity cards still render after usage failure");
    assert.ok(text.includes("Manage MCP tokens"), "tokens link still renders after usage failure");
  } finally {
    await dom.cleanup();
  }
});

test("admin page: operator sees Admin group and panels, budget set and clear confirm flow, DLQ list, reconciler rows (ENC-1005)", { timeout: 30_000 }, async () => {
  const rateCard = {
    version: "rc-2026-01",
    currency: "USD",
    providers: [
      { provider: "sprites", micros_per_hour: 100000 },
      { provider: "local", micros_per_hour: 0 },
    ],
  };
  let budgetBytes: number | null = null;
  let tenantsGets = 0;
  const budgetPosts: Array<{ bytes: number | null }> = [];
  const fetchedPaths: string[] = [];
  const tenantRow = {
    tenant_id: "tenant-alpha-12345",
    events: 120,
    payload_bytes: 1048576,
    usage: { sessions: 4, minutes: 60, cost_micros: 2500000, currency: "USD" },
    rate_card_version: "rc-2026-01",
  };
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/admin",
    fetchImpl: async (url: string, init?: RequestInit) => {
      fetchedPaths.push(url);
      if (url === "/api/account") {
        return { ok: true, json: async () => ({ tenantId: "operator-tenant", kind: "operator", entitlement: "operator" }) };
      }
      if (url === "/api/admin/tenants") {
        tenantsGets += 1;
        return { ok: true, json: async () => ({ tenants: [tenantRow], budget_bytes: budgetBytes, rate_card: rateCard }) };
      }
      if (url === "/api/admin/budget" && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}")) as { bytes: number | null };
        budgetPosts.push(body);
        budgetBytes = body.bytes;
        return { ok: true, json: async () => ({ ok: true, budget_bytes: budgetBytes }) };
      }
      if (url === "/api/admin/rate-card") return { ok: true, json: async () => rateCard };
      if (url === "/api/admin/vault-status") {
        return { ok: true, json: async () => ({ secret_manager_configured: true, project_id: "cac-prod" }) };
      }
      if (url === "/api/admin/reconciler") {
        return {
          ok: true,
          json: async () => ({
            last_run_at: "2026-12-06T11:55:00Z",
            last_reaped: 1,
            inflight: false,
            candidates: 2,
            recent_reaps: [
              { name: "cac-sean-aaa", tenant_id: "tenant-alpha-12345", session_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", reaped_at: "2026-12-06T11:50:00Z" },
            ],
          }),
        };
      }
      if (url === "/api/system") {
        return {
          ok: true,
          json: async () => ({
            dlq_count: 1,
            dlq: [
              { type: "session.started", session_id: "sess-deadletter1", seq: 7, attempts: 3, dead_lettered_at: "2026-12-06T11:00:00Z", last_error: "example validation failure" },
            ],
          }),
        };
      }
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) return { ok: true, json: async () => [] };
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(React.createElement(App, { hashMode: false }));
    await dom.flush(30);
    const byText = (label: string) =>
      Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === label);
    const sectionTitles = () =>
      Array.from(view.container.querySelectorAll("main section > h2")).map((el) => el.textContent || "");

    assert.equal(view.container.querySelector("#nav-admin"), null, "Admin row absent until Settings opens (ENC-1012)");
    dom.fireEvent.click(view.container.querySelector("#nav-settings")!);
    await dom.flush(30);
    const navAdmin = view.container.querySelector("#nav-admin");
    assert.ok(navAdmin, "operator sees the Admin row in the Settings popup");
    assert.equal(navAdmin!.getAttribute("href"), "/admin");
    assert.equal(navAdmin!.classList.contains("active"), true);
    assert.ok(view.container.querySelector("#mnav-admin"), "mobile Admin nav rendered");
    assert.equal(dom.win.document.title, "CAC: Admin");
    assert.deepEqual(sectionTitles(), ["Tenants & budgets", "Rate card", "Vault & Secret Manager", "Dead-letter queue", "Reconciler"]);

    const mainText = view.container.querySelector("main")!.textContent || "";
    assert.ok(mainText.includes("tenant-alpha…"), "tenant id truncated in the rollups table");
    assert.ok(mainText.includes("1 MB"), "payload bytes formatted");
    assert.ok(mainText.includes("60 min"), "30d minutes formatted");
    assert.ok(mainText.includes("$2.50"), "30d cost formatted from micros");
    assert.ok(mainText.includes("No budget set (unlimited)."), "unlimited budget display");
    assert.ok(mainText.includes("Rate card version rc-2026-01"), "rate card version named verbatim");
    assert.ok(mainText.includes("$0.10/hour"), "per-hour cost formatted from micros per hour");
    assert.ok(mainText.includes("100000"), "raw micros per hour shown");
    assert.ok(mainText.includes("Secret Manager is configured for project cac-prod."), "vault configured sentence");
    assert.ok(mainText.includes("session.started"), "DLQ panel renders the moved list type");
    assert.ok(mainText.includes("attempts 3"), "DLQ panel renders attempts");
    assert.ok(mainText.includes("example validation failure"), "DLQ panel renders the error");
    assert.ok(mainText.includes("cac-sean-aaa"), "reconciler reap name listed");
    assert.ok(mainText.includes("2 candidates"), "reconciler candidates shown");
    assert.ok(view.container.querySelector('a[href="/sessions/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]'), "reap with a session links to it");

    const input = view.container.querySelector("#admin-budget-input") as HTMLInputElement;
    assert.ok(input, "budget input rendered");
    assert.equal(byText("Clear budget"), undefined, "no Clear action while no budget is set");
    dom.fireEvent.change(input, { target: { value: "1048576" } });
    dom.fireEvent.click(byText("Set budget")!);
    await dom.flush(30);
    const afterAsk = view.container.querySelector("main")!.textContent || "";
    assert.ok(afterAsk.includes("Set the per-tenant event budget to 1048576 bytes?"), "set confirm prompt names the value");
    assert.ok(afterAsk.includes("cac.json"), "set confirm names cac.json boot persistence");
    assert.ok(afterAsk.includes("CAC_TENANT_EVENT_BUDGET_BYTES"), "set confirm names the env boot persistence");
    assert.equal(budgetPosts.length, 0, "no POST before the confirm action");
    const tenantsGetsBeforeSet = tenantsGets;
    dom.fireEvent.click(byText("Set budget")!);
    await dom.flush(30);
    assert.deepEqual(budgetPosts, [{ bytes: 1048576 }], "set posts the plain byte number");
    assert.ok((view.container.querySelector("#toast-host")!.textContent || "").includes("Per-tenant event budget set to 1048576 bytes."), "set success toast");
    assert.ok(tenantsGets > tenantsGetsBeforeSet, "tenants refetched after set");
    const afterSet = view.container.querySelector("main")!.textContent || "";
    assert.ok(afterSet.includes("1 MB"), "budget display updates after set");
    assert.ok(byText("Clear budget"), "Clear action appears once a budget is set");

    dom.fireEvent.click(byText("Clear budget")!);
    await dom.flush(30);
    assert.ok((view.container.querySelector("main")!.textContent || "").includes("Clear the per-tenant event budget?"), "clear confirm prompt");
    dom.fireEvent.click(byText("Clear budget")!);
    await dom.flush(30);
    assert.deepEqual(budgetPosts, [{ bytes: 1048576 }, { bytes: null }], "clear posts null bytes");
    assert.ok((view.container.querySelector("#toast-host")!.textContent || "").includes("Per-tenant event budget cleared."), "clear success toast");
    assert.ok((view.container.querySelector("main")!.textContent || "").includes("No budget set (unlimited)."), "budget display returns to unlimited after clear");
    assert.ok(fetchedPaths.includes("/api/admin/tenants"), "tenants endpoint fetched");
    assert.equal(fetchedPaths.includes("/api/admin/rate-card"), false, "rate card comes from the tenants payload, never the standalone endpoint");
  } finally {
    await dom.cleanup();
  }
});

test("admin page: vault waiting state, DLQ empty state, and reconciler empty state (ENC-1005)", { timeout: 30_000 }, async () => {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/admin",
    fetchImpl: async (url: string) => {
      if (url === "/api/admin/tenants") {
        return { ok: true, json: async () => ({ tenants: [], budget_bytes: null, rate_card: { version: "rc-1", currency: "USD", providers: [] } }) };
      }
      if (url === "/api/admin/rate-card") {
        return { ok: true, json: async () => ({ version: "rc-1", currency: "USD", providers: [] }) };
      }
      if (url === "/api/admin/vault-status") {
        return { ok: true, json: async () => ({ secret_manager_configured: false, project_id: null }) };
      }
      if (url === "/api/admin/reconciler") {
        return { ok: true, json: async () => ({ last_run_at: null, last_reaped: 0, inflight: false, candidates: 0, recent_reaps: [] }) };
      }
      if (url === "/api/system") return { ok: true, json: async () => ({ dlq_count: 0, dlq: [] }) };
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(React.createElement(AdminPage));
    await dom.flush(30);
    const text = view.container.textContent || "";
    assert.ok(text.includes("Secret Manager is not configured yet."), "vault unconfigured sentence");
    assert.ok(text.includes("Dead-letter queue is empty. Every published event landed in the log."), "DLQ empty state");
    assert.ok(text.includes("No sprites reaped yet."), "reconciler empty state");
    assert.ok(text.includes("The reconciler has not run yet."), "reconciler never-run line");
  } finally {
    await dom.cleanup();
  }
});

test("tenant account view: /admin shows Not found, Admin nav stays absent, admin APIs never fetched (ENC-1005)", { timeout: 30_000 }, async () => {
  const fetchedPaths: string[] = [];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/admin",
    fetchImpl: async (url: string) => {
      fetchedPaths.push(url);
      if (url === "/api/account") {
        return { ok: true, json: async () => ({ tenantId: "tenant-a", kind: "tenant", entitlement: "entitled" }) };
      }
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) return { ok: true, json: async () => [] };
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(React.createElement(App, { hashMode: false }));
    await dom.flush(30);
    const mainText = view.container.querySelector("main")!.textContent || "";
    assert.ok(mainText.includes("Not found."), "tenant on /admin sees the plain Not found guard");
    dom.fireEvent.click(view.container.querySelector("#nav-settings")!);
    await dom.flush(30);
    assert.equal(view.container.querySelector("#nav-admin"), null, "Admin row absent from the tenant Settings popup");
    assert.equal(view.container.querySelector("#mnav-admin"), null, "mobile Admin nav absent for tenant");
    assert.equal(fetchedPaths.some((p) => p.startsWith("/api/admin/")), false, "tenant view never fetches admin APIs");
    assert.equal(fetchedPaths.includes("/api/system"), false, "tenant admin guard never polls /api/system");
  } finally {
    await dom.cleanup();
  }
});

test("sidebar session tree groups, re-groups, toggles archived, collapses folders, and marks zombies honestly (ENC-1007)", { timeout: 30_000 }, async () => {
  let sessionData: unknown[] = [
    { session_id: "aaaa11112222", project: "alpha", environment: "env-one", status: "running", live: true, last_activity_at: "2026-12-06T12:00:00Z", event_count: 3 },
    { session_id: "bbbb22223333", project: "alpha", environment: "env-two", status: "done", last_activity_at: "2026-12-06T11:00:00Z", event_count: 3 },
    { session_id: "cccc33334444", project: "beta", environment: "env-one", status: "running", last_activity_at: "2026-12-01T10:00:00Z", event_count: 3 },
    { session_id: "dddd44445555", project: "beta", environment: "env-two", status: "waiting", live: true, last_activity_at: "2026-12-06T10:00:00Z", event_count: 3 },
    { session_id: "eeee55556666", project: "beta", environment: "env-one", status: "done", archived: true, last_activity_at: "2026-12-06T13:00:00Z", event_count: 3 },
  ];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/sessions/aaaa11112222",
    fetchImpl: async (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) return { ok: true, json: async () => sessionData };
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const route = { page: "session_detail" as const, sessionId: "aaaa11112222" };
    const view = dom.render(React.createElement(SessionTree, { route, refreshTick: 0 }));
    await dom.flush(30);

    const folderLabels = () =>
      Array.from(view.container.querySelectorAll(".sidebar-tree-folder-label")).map((el) => el.textContent || "");
    const folderCounts = () =>
      Array.from(view.container.querySelectorAll(".sidebar-tree-count")).map((el) => el.textContent || "");
    const rowHrefs = () =>
      Array.from(view.container.querySelectorAll(".sidebar-tree-row")).map((el) => el.getAttribute("href"));

    // Default grouping is Project, folders ordered by newest session activity.
    assert.deepEqual(folderLabels(), ["alpha", "beta"]);
    assert.deepEqual(folderCounts(), ["2", "2"]);
    assert.deepEqual(rowHrefs(), [
      "/sessions/aaaa11112222",
      "/sessions/bbbb22223333",
      "/sessions/dddd44445555",
      "/sessions/cccc33334444",
    ]);
    const liveRow = view.container.querySelector('a[href="/sessions/aaaa11112222"]')!;
    assert.equal(liveRow.classList.contains("is-active"), true, "active route row is highlighted");
    assert.equal(liveRow.textContent?.includes("No live VM"), false, "live running row carries no zombie label");
    assert.equal(liveRow.querySelector(".sidebar-tree-dot.is-zombie"), null, "live running dot is solid, not hollow");

    // Zombie row: stale non-live running session gets the hollow dot plus the micro label.
    const zombieRow = view.container.querySelector('a[href="/sessions/cccc33334444"]')!;
    assert.ok(zombieRow.textContent?.includes("No live VM"), "zombie row shows No live VM");
    const zombieDot = zombieRow.querySelector(".sidebar-tree-dot")!;
    assert.ok(zombieDot.classList.contains("st-running"), "zombie dot keeps its status class");
    assert.ok(zombieDot.classList.contains("is-zombie"), "zombie dot is hollow, never solid green");

    const openMenu = () => {
      const btn = view.container.querySelector(".sidebar-tree-picker")!;
      assert.equal(btn.getAttribute("aria-haspopup"), "menu");
      dom.fireEvent.click(btn);
    };
    const menuRadio = (label: string) =>
      Array.from(view.container.querySelectorAll('[role="menuitemradio"]')).find((el) => (el.textContent || "").trim().endsWith(label))!;

    // Picker menu: switch grouping to Environment, persisted to localStorage.
    openMenu();
    assert.equal(view.container.querySelector(".sidebar-tree-picker")!.getAttribute("aria-expanded"), "true");
    assert.equal(menuRadio("Project").getAttribute("aria-checked"), "true");
    dom.fireEvent.click(menuRadio("Environment"));
    await dom.flush(15);
    assert.deepEqual(folderLabels(), ["env-one", "env-two"]);
    assert.equal(dom.win.localStorage.getItem("cac_sidebar_groupby"), "environment", "groupby selection persisted");

    // Switch grouping to Status (ENC-1002 categories).
    openMenu();
    dom.fireEvent.click(menuRadio("Status"));
    await dom.flush(15);
    assert.deepEqual(folderLabels(), ["Active", "Done", "Waiting"]);
    assert.deepEqual(folderCounts(), ["2", "1", "1"]);

    // None flattens: no folder headers, every visible session as a row.
    openMenu();
    dom.fireEvent.click(menuRadio("None"));
    await dom.flush(15);
    assert.equal(view.container.querySelectorAll(".sidebar-tree-folder").length, 0, "None renders no folder headers");
    assert.equal(rowHrefs().length, 4, "archived session stays hidden by default");

    // Archived toggle reveals the archived session; the menu stays open for the toggle.
    openMenu();
    const archivedBox = view.container.querySelector('.sidebar-tree-menu input[type="checkbox"]')!;
    dom.fireEvent.click(archivedBox);
    await dom.flush(15);
    assert.ok(rowHrefs().includes("/sessions/eeee55556666"), "archived toggle shows archived sessions");
    assert.equal(dom.win.localStorage.getItem("cac_sidebar_tree_archived"), "1", "archived toggle persisted");
    dom.fireEvent.click(view.container);
    await dom.flush(15);
    assert.equal(view.container.querySelector(".sidebar-tree-menu"), null, "outside click closes the picker menu");

    // Back to Project, then collapse the alpha folder: its rows hide and the choice persists.
    openMenu();
    dom.fireEvent.click(menuRadio("Project"));
    await dom.flush(15);
    const alphaFolder = Array.from(view.container.querySelectorAll(".sidebar-tree-folder")).find((el) =>
      (el.textContent || "").includes("alpha"),
    )!;
    dom.fireEvent.click(alphaFolder);
    await dom.flush(15);
    assert.equal(alphaFolder.getAttribute("aria-expanded"), "false");
    assert.equal(rowHrefs().includes("/sessions/aaaa11112222"), false, "collapsed folder hides its rows");
    assert.equal(rowHrefs().includes("/sessions/bbbb22223333"), false, "collapsed folder hides all of its rows");
    assert.ok(
      (dom.win.localStorage.getItem("cac_sidebar_tree_collapsed") || "").includes("project:alpha"),
      "collapsed folder persisted",
    );

    // A refreshTick bump refetches /api/sessions and picks up new sessions.
    sessionData = [
      ...sessionData,
      { session_id: "ffff66667777", project: "gamma", environment: "env-one", status: "done", last_activity_at: "2026-12-06T14:00:00Z", event_count: 1 },
    ];
    view.rerender(React.createElement(SessionTree, { route, refreshTick: 1 }));
    await dom.flush(30);
    assert.ok(folderLabels().includes("gamma"), "tree refetches on refreshTick change");
  } finally {
    await dom.cleanup();
  }
});

test("sidebar session tree renders nothing on fetch failure while nav stays intact, and CSS hides it when collapsed (ENC-1007)", { timeout: 30_000 }, async () => {
  assert.ok(
    DASHBOARD_CSS.includes('.sidebar[data-collapsed="true"] .sidebar-tree'),
    "collapsed rail hides the tree in CSS",
  );
  assert.ok(DASHBOARD_CSS.includes(".sidebar .sidebar-tree { display: none; }"), "760px rail hides the tree in CSS");
  assert.ok(DASHBOARD_CSS.includes(".sidebar-tree-dot.is-zombie"), "zombie dot style exists");

  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string) => {
      if (url === "/api/account") return { ok: true, json: async () => ({ tenantId: "tenant-a", kind: "tenant", entitlement: "entitled" }) };
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) return { ok: false, status: 500, json: async () => ({ error: "boom" }) };
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(React.createElement(App, { hashMode: false }));
    await dom.flush(30);
    assert.equal(view.container.querySelector(".sidebar-tree"), null, "failed fetch renders no tree");
    assert.ok(view.container.querySelector("#nav-sessions"), "Sessions nav link survives tree fetch failure");
    assert.ok(view.container.querySelector("#nav-envs"), "Environments nav link survives tree fetch failure");
  } finally {
    await dom.cleanup();
  }
});

test("sidebar is the only tree scroller and resizes by drag, keyboard, and double-click (ENC-1007)", { timeout: 30_000 }, async () => {
  assert.match(DASHBOARD_CSS, /\.sidebar\s*\{[^}]*overflow-y:\s*hidden/, "sidebar itself does not scroll vertically at normal heights");
  assert.match(DASHBOARD_CSS, /\.sidebar-nav\s*\{[^}]*overflow:\s*visible/, "nav does not clip the picker menu");
  assert.ok(DASHBOARD_CSS.includes("@media (max-height: 520px)"), "short viewports get a fallback scroll path");
  assert.ok(DASHBOARD_CSS.includes(".sidebar { overflow-y: auto; }"), "short viewports scroll the whole sidebar instead of clipping fixed chrome");
  assert.equal(DASHBOARD_CSS.includes("max-height: 44vh"), false, "tree scroll no longer capped at 44vh");
  assert.match(DASHBOARD_CSS, /\.sidebar-tree-scroll::-webkit-scrollbar\s*\{\s*width:\s*8px/, "themed tree scrollbar width");
  assert.ok(DASHBOARD_CSS.includes("scrollbar-color: transparent transparent"), "tree scrollbar hidden until hover (Firefox)");
  assert.ok(DASHBOARD_CSS.includes(".sidebar-tree-scroll:hover { scrollbar-color: var(--border-strong) transparent; }"), "tree scrollbar fades in on hover (Firefox)");
  assert.match(DASHBOARD_CSS, /\.sidebar-tree-scroll:hover::-webkit-scrollbar-thumb\s*\{\s*background:\s*var\(--border-strong\)/, "tree scrollbar thumb appears on container hover");
  assert.match(DASHBOARD_CSS, /\.sidebar-tree-scroll::-webkit-scrollbar-thumb:hover\s*\{\s*background:\s*var\(--text-tertiary\)/, "tree scrollbar hover token");
  assert.ok(
    DASHBOARD_CSS.includes('.sidebar[data-collapsed="true"] .sidebar-resize-handle { display: none; }'),
    "resize handle hidden when collapsed",
  );
  assert.ok(DASHBOARD_CSS.includes(".sidebar-resize-handle { display: none; }"), "resize handle hidden in 760px rail");
  assert.ok(
    DASHBOARD_CSS.includes('.sidebar[data-collapsed="true"] {\n    flex-basis: var(--sidebar-collapsed-width);\n    width: var(--sidebar-collapsed-width);'),
    "collapsed rule sets width explicitly so an inline --sidebar-width cannot widen the rail",
  );

  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) return { ok: true, json: async () => [] };
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    dom.win.localStorage.setItem("cac_sidebar_width", "280");
    const sidebarProps = {
      route: { page: "sessions" as const, sessionId: null },
      accountKind: "operator" as const,
      badges: { sessionsWaiting: 0, envsPending: 0, systemDlq: 0 },
      themePref: "auto" as const,
      onCycleTheme: () => {},
      onOpenQuickJump: () => {},
      liveState: "on" as const,
      liveText: "Live",
      hashMode: false,
      collapsed: false,
      onToggleCollapsed: () => {},
      refreshTick: 0,
    };
    const view = dom.render(React.createElement(Sidebar, sidebarProps));
    await dom.flush(20);

    const aside = view.container.querySelector(".sidebar") as HTMLElement;
    const handle = view.container.querySelector(".sidebar-resize-handle") as HTMLElement;
    assert.ok(aside, "sidebar rendered");
    assert.ok(handle, "resize handle rendered");
    assert.equal(handle.getAttribute("role"), "separator");
    assert.equal(handle.getAttribute("aria-orientation"), "vertical");
    assert.equal(handle.getAttribute("aria-label"), "Resize sidebar");
    assert.equal(handle.getAttribute("tabindex"), "0");
    assert.equal(handle.getAttribute("aria-valuenow"), "280", "stored width initializes state");
    assert.equal(aside.style.getPropertyValue("--sidebar-width"), "280px");

    const widthVar = () => aside.style.getPropertyValue("--sidebar-width");
    const dispatchWindowPointer = (type: "pointermove" | "pointerup" | "pointercancel", clientX: number) => {
      dom.act(() => {
        dom.win.dispatchEvent(new dom.win.MouseEvent(type, { clientX, bubbles: true, cancelable: true }));
      });
    };

    // Pointer drag: live width update, body class during drag, persist only on pointerup.
    dom.fireEvent.pointerDown(handle, { clientX: 280, button: 0 });
    dispatchWindowPointer("pointermove", 340);
    await dom.flush(15);
    assert.equal(widthVar(), "340px", "pointermove grows the sidebar width var live");
    assert.equal(handle.getAttribute("aria-valuenow"), "340");
    assert.equal(dom.win.document.body.classList.contains("sidebar-resizing"), true, "body gains resizing class during drag");
    assert.equal(dom.win.localStorage.getItem("cac_sidebar_width"), "280", "width not persisted mid-drag");
    dispatchWindowPointer("pointerup", 340);
    await dom.flush(15);
    assert.equal(dom.win.localStorage.getItem("cac_sidebar_width"), "340", "width persisted on pointerup");
    assert.equal(dom.win.document.body.classList.contains("sidebar-resizing"), false, "body resizing class removed on pointerup");

    // Drag clamps to the 440 maximum.
    dom.fireEvent.pointerDown(handle, { clientX: 340, button: 0 });
    dispatchWindowPointer("pointermove", 9999);
    dispatchWindowPointer("pointerup", 9999);
    await dom.flush(15);
    assert.equal(widthVar(), "440px", "drag clamps at 440px");
    assert.equal(dom.win.localStorage.getItem("cac_sidebar_width"), "440");

    // Drag clamps to the 200 minimum.
    dom.fireEvent.pointerDown(handle, { clientX: 440, button: 0 });
    dispatchWindowPointer("pointermove", -9999);
    dispatchWindowPointer("pointerup", -9999);
    await dom.flush(15);
    assert.equal(widthVar(), "200px", "drag clamps at 200px");
    assert.equal(dom.win.localStorage.getItem("cac_sidebar_width"), "200");

    // Double-click resets to the 240px default and persists.
    dom.fireEvent.doubleClick(handle);
    await dom.flush(15);
    assert.equal(widthVar(), "240px", "double-click resets width");
    assert.equal(dom.win.localStorage.getItem("cac_sidebar_width"), "240");

    // Arrow keys adjust by 16px and persist.
    dom.fireEvent.keyDown(handle, { key: "ArrowRight" });
    await dom.flush(15);
    assert.equal(widthVar(), "256px", "ArrowRight widens by 16px");
    assert.equal(dom.win.localStorage.getItem("cac_sidebar_width"), "256");
    dom.fireEvent.keyDown(handle, { key: "ArrowLeft" });
    await dom.flush(15);
    assert.equal(widthVar(), "240px", "ArrowLeft narrows by 16px");
    assert.equal(dom.win.localStorage.getItem("cac_sidebar_width"), "240");

    // Collapsed rail: the inline custom property stays set but the collapsed
    // CSS width rule (asserted above) is what sizes the rail.
    view.rerender(React.createElement(Sidebar, { ...sidebarProps, collapsed: true }));
    await dom.flush(15);
    assert.equal(aside.getAttribute("data-collapsed"), "true");
    assert.equal(widthVar(), "240px", "inline width var coexists with collapsed CSS width");

    // Pointercancel mid-drag runs the same cleanup as pointerup (no stuck
    // resizing class, no live dragging handle, width persisted).
    view.rerender(React.createElement(Sidebar, { ...sidebarProps, collapsed: false }));
    await dom.flush(15);
    dom.fireEvent.pointerDown(handle, { clientX: 240, button: 0 });
    dispatchWindowPointer("pointermove", 300);
    await dom.flush(15);
    assert.equal(widthVar(), "300px", "drag before cancel grows the width live");
    dispatchWindowPointer("pointercancel", 300);
    await dom.flush(15);
    assert.equal(dom.win.document.body.classList.contains("sidebar-resizing"), false, "pointercancel removes the resizing class");
    assert.equal(handle.classList.contains("is-dragging"), false, "pointercancel clears the dragging handle");
    assert.equal(dom.win.localStorage.getItem("cac_sidebar_width"), "300", "pointercancel cleanup persists the last width");
  } finally {
    await dom.cleanup();
  }
});

test("sidebar sessions caption is one whole-row button, Dashboard links home, manual toggle wins over route (ENC-1012)", { timeout: 30_000 }, async () => {
  assert.match(DASHBOARD_CSS, /\.sidebar-group \.sidebar-icon\s*\{\s*display:\s*block/, "expanded utility rows show their leading icon");
  assert.match(DASHBOARD_CSS, /\.sidebar-icon\s*\{[^}]*width:\s*20px/, "utility icon keeps the 20px size");
  assert.match(
    DASHBOARD_CSS,
    /\.sidebar-section-caption\s*\{[^}]*width:\s*100%[^}]*padding:\s*10px 12px[^}]*border-radius:\s*6px[^}]*font-size:\s*17px/,
    "sessions caption is a whole-row button in the main-header style",
  );
  assert.match(DASHBOARD_CSS, /\.sidebar-section-caption:hover\s*\{[^}]*background:\s*var\(--surface-2\)/, "caption button hover uses surface-2");
  assert.match(DASHBOARD_CSS, /\.sidebar-section-caption-chevron\.is-open\s*\{\s*transform:\s*rotate\(90deg\)/, "caption caret rotates open");
  assert.ok(
    DASHBOARD_CSS.includes('.sidebar[data-collapsed="true"] .sidebar-section-caption { display: none; }'),
    "sessions caption hidden in the collapsed rail",
  );
  assert.ok(DASHBOARD_CSS.includes(".sidebar .sidebar-section-caption { display: none; }"), "sessions caption hidden in the 760px rail");
  assert.equal(DASHBOARD_CSS.includes("sidebar-section-toggle"), false, "old caret-only section toggles removed");
  assert.equal(DASHBOARD_CSS.includes("sidebar-group-head"), false, "old group heads removed");
  assert.equal(DASHBOARD_CSS.includes(".sidebar-footer"), false, "old sidebar footer styles removed");
  assert.match(DASHBOARD_CSS, /\.sidebar-settings-menu\s*\{[^}]*bottom:\s*calc\(100% \+ 8px\)[^}]*min-width:\s*224px[^}]*border-radius:\s*12px/, "settings popup anchors above its button");
  assert.ok(
    DASHBOARD_CSS.includes('.sidebar[data-collapsed="true"] .sidebar-settings-menu { left: calc(100% + 8px); right: auto; bottom: 0; }'),
    "rail settings popup anchors right of the rail",
  );
  assert.match(DASHBOARD_CSS, /\.sidebar-tree-time\s*\{[^}]*margin-left:\s*auto[^}]*font-size:\s*11px/, "tree time trails at 11px");
  assert.match(DASHBOARD_CSS, /\.sidebar\[data-collapsed="true"\] #live-text\s*\{[^}]*clip:\s*rect\(0, 0, 0, 0\)/, "rail shows the live dot only while the live text stays in the accessibility tree (ENC-1001)");
  assert.match(DASHBOARD_CSS, /\.sidebar-tree-picker\s*\{[^}]*justify-content:\s*space-between[^}]*width:\s*100%/, "picker is a full-width space-between row");
  assert.ok(DASHBOARD_CSS.includes(".sidebar-tree-picker-label"), "picker label style exists");
  assert.match(DASHBOARD_CSS, /\.sidebar-group-item-sessions\.is-section-collapsed\s*\{\s*flex:\s*0 0 auto/, "collapsed sessions section gives up flex growth");

  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
        return {
          ok: true,
          json: async () => [
            { session_id: "aaaa11112222", project: "alpha", environment: "env-one", status: "running", live: true, last_activity_at: "2026-12-06T12:00:00Z", event_count: 3 },
          ],
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const sidebarProps = {
      route: { page: "sessions" as const, sessionId: null },
      accountKind: "operator" as const,
      badges: { sessionsWaiting: 0, envsPending: 0, systemDlq: 0 },
      themePref: "auto" as const,
      onCycleTheme: () => {},
      onOpenQuickJump: () => {},
      liveState: "on" as const,
      liveText: "Live",
      hashMode: false,
      collapsed: false,
      onToggleCollapsed: () => {},
      refreshTick: 0,
    };
    const view = dom.render(React.createElement(Sidebar, sidebarProps));
    await dom.flush(30);

    // The caption is ONE button holding icon, label, and caret in a single click zone.
    const caption = () => view.container.querySelector(".sidebar-section-caption")!;
    assert.equal(view.container.querySelectorAll(".sidebar-section-toggle").length, 0, "no caret-only section toggles remain");
    assert.equal(caption().tagName, "BUTTON", "sessions caption is a button");
    assert.equal(caption().getAttribute("data-section"), "sessions");
    assert.ok((caption().textContent || "").includes("Sessions"), "caption carries its label");
    assert.ok(caption().querySelector(".sidebar-section-caption-chevron"), "caret lives inside the caption button");
    assert.equal(caption().getAttribute("aria-expanded"), "true", "sessions section expanded initially");
    assert.equal(caption().getAttribute("aria-label"), "Collapse Sessions section");
    const navSessionsEl = view.container.querySelector("#nav-sessions")!;
    assert.equal(navSessionsEl.getAttribute("href"), "/", "Dashboard links home");
    assert.ok((navSessionsEl.textContent || "").includes("Dashboard"), "Dashboard link label");
    view.rerender(
      React.createElement(Sidebar, { ...sidebarProps, badges: { sessionsWaiting: 2, envsPending: 0, systemDlq: 0 } }),
    );
    await dom.flush(15);
    const sessionsBadge = view.container.querySelector("#nav-badge-sessions") as HTMLElement;
    assert.equal(sessionsBadge.textContent, "2", "waiting badge rides the All sessions row");
    assert.equal(sessionsBadge.hidden, false, "waiting badge visible with a count");
    assert.ok(view.container.querySelector(".sidebar-tree"), "tree renders while sessions section is expanded");

    // Picker row states its grouping and follows menu selection.
    const picker = view.container.querySelector(".sidebar-tree-picker")!;
    assert.equal((picker.textContent || "").trim().startsWith("Grouped By: Project"), true, "picker starts on Project");
    dom.fireEvent.click(picker);
    await dom.flush(15);
    const envRadio = Array.from(view.container.querySelectorAll('[role="menuitemradio"]')).find((el) =>
      (el.textContent || "").trim().endsWith("Environment"),
    )!;
    dom.fireEvent.click(envRadio);
    await dom.flush(15);
    assert.equal(
      (view.container.querySelector(".sidebar-tree-picker")!.textContent || "").trim().startsWith("Grouped By: Environment"),
      true,
      "picker follows the Environment selection",
    );

    // Clicking the caption label text collapses the section (off its route) and persists.
    view.rerender(
      React.createElement(Sidebar, {
        ...sidebarProps,
        route: { page: "environments" as const, sessionId: null },
        badges: { sessionsWaiting: 2, envsPending: 0, systemDlq: 0 },
      }),
    );
    await dom.flush(15);
    assert.equal(caption().getAttribute("aria-expanded"), "true", "sessions still expanded off-route before the click");
    dom.fireEvent.click(caption().querySelector(".sidebar-label-text")!);
    await dom.flush(15);
    assert.equal(caption().getAttribute("aria-expanded"), "false", "label click collapses the caption button");
    assert.equal(caption().getAttribute("aria-label"), "Expand Sessions section");
    assert.equal(view.container.querySelector(".sidebar-tree"), null, "collapsed Sessions hides the tree");
    assert.equal(view.container.querySelector("#nav-sessions"), null, "collapsed Sessions hides the All sessions row");
    assert.ok(
      (dom.win.localStorage.getItem("cac_sidebar_sections_collapsed") || "").includes("sessions"),
      "collapsed sessions section persisted",
    );
    assert.equal(
      view.container.querySelector(".sidebar-group-item-sessions")!.classList.contains("is-section-collapsed"),
      true,
      "collapsed sessions item carries the no-gap class",
    );

    // Clicking the caret (same button) expands it again.
    dom.fireEvent.click(caption().querySelector(".sidebar-section-caption-chevron")!);
    await dom.flush(15);
    assert.equal(caption().getAttribute("aria-expanded"), "true", "caret click expands the caption button");
    assert.ok(view.container.querySelector("#nav-sessions"), "All sessions row returns on expand");
    assert.ok(view.container.querySelector(".sidebar-tree"), "tree returns on expand");

    // Manual toggle wins over the route: collapse, then rerender on a sessions route keeps it collapsed.
    dom.fireEvent.click(caption().querySelector(".sidebar-label-text")!);
    await dom.flush(15);
    assert.equal(caption().getAttribute("aria-expanded"), "false");
    view.rerender(
      React.createElement(Sidebar, {
        ...sidebarProps,
        badges: { sessionsWaiting: 2, envsPending: 0, systemDlq: 0 },
      }),
    );
    await dom.flush(15);
    assert.equal(caption().getAttribute("aria-expanded"), "false", "manual collapse persists on the sessions route");
    assert.equal(view.container.querySelector(".sidebar-tree"), null, "tree stays hidden until toggled");
    dom.fireEvent.click(caption().querySelector(".sidebar-label-text")!);
    await dom.flush(15);
    assert.equal(caption().getAttribute("aria-expanded"), "true", "caption click expands on the sessions route");
    assert.ok(view.container.querySelector(".sidebar-tree"), "tree returns on toggle");
  } finally {
    await dom.cleanup();
  }
});

test("sidebar session tree shows shimmer skeleton while sessions load, then swaps to folders (ENC-1012)", { timeout: 30_000 }, async () => {
  assert.match(DASHBOARD_CSS, /@keyframes cac-skel-shimmer/, "skeleton shimmer keyframes exist");
  assert.ok(DASHBOARD_CSS.includes("@media (prefers-reduced-motion: reduce) { .sidebar-tree-skel-bar { animation: none; } }"), "skeleton respects reduced motion");
  let resolveFetch: ((v: { ok: boolean; json: () => Promise<unknown> }) => void) | null = null;
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
        return new Promise<{ ok: boolean; json: () => Promise<unknown> }>((resolve) => {
          resolveFetch = resolve;
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const route = { page: "session_detail" as const, sessionId: "aaaa11112222" };
    const view = dom.render(React.createElement(SessionTree, { route, refreshTick: 0 }));
    await dom.flush(30);
    assert.ok(view.container.querySelector(".sidebar-tree-skel"), "skeleton folders render while fetch is pending");
    assert.ok(view.container.querySelectorAll(".sidebar-tree-skel-folder").length >= 2, "skeleton has multiple folder placeholders");
    assert.ok(view.container.querySelectorAll(".sidebar-tree-skel-row").length >= 4, "skeleton has session row placeholders");
    assert.equal(view.container.querySelector(".sidebar-tree-row"), null, "no real rows while loading");
    assert.equal(
      view.container.querySelector(".sidebar-tree-scroll")!.getAttribute("aria-busy"),
      "true",
      "scroll container is marked busy while loading",
    );
    resolveFetch!({
      ok: true,
      json: async () => [
        { session_id: "aaaa11112222", project: "alpha", environment: "env-one", status: "done", event_count: 3 },
      ],
    });
    await dom.flush(30);
    assert.equal(view.container.querySelector(".sidebar-tree-skel"), null, "skeleton swaps out once sessions arrive");
    assert.ok(view.container.querySelector(".sidebar-tree-row"), "real rows render after load");
    assert.equal(view.container.querySelector(".sidebar-tree-scroll")!.getAttribute("aria-busy"), null, "busy clears after load");
  } finally {
    await dom.cleanup();
  }
});

test("sidebar settings popup holds system rows, theme, and sign out; closes on escape, outside click, and route change (ENC-1012)", { timeout: 30_000 }, async () => {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) return { ok: true, json: async () => [] };
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    let themeCycles = 0;
    let quickJumps = 0;
    const baseProps = {
      route: { page: "sessions" as const, sessionId: null },
      accountKind: "operator" as const,
      badges: { sessionsWaiting: 0, envsPending: 0, systemDlq: 3 },
      themePref: "auto" as const,
      onCycleTheme: () => {
        themeCycles += 1;
      },
      onOpenQuickJump: () => {
        quickJumps += 1;
      },
      liveState: "on" as const,
      liveText: "Live",
      hashMode: true,
      collapsed: false,
      onToggleCollapsed: () => {},
      refreshTick: 0,
    };
    const view = dom.render(React.createElement(Sidebar, baseProps));
    await dom.flush(30);

    // Brand head carries the live indicator; there is no footer anymore.
    assert.equal(view.container.querySelector(".sidebar-footer"), null, "no sidebar footer element");
    const head = view.container.querySelector(".sidebar-head")!;
    assert.equal(head.querySelector("#live-text")?.textContent, "Live", "live text sits in the brand head");
    assert.equal(head.querySelector(".sub"), null, "Session log subtitle gone");

    // Utility rows: Environments link and Search with the existing Ctrl+K hint copy.
    assert.equal(view.container.querySelector("#nav-envs")?.getAttribute("href"), "/environments");
    const searchBtn = view.container.querySelector("#qj-open")!;
    assert.ok((searchBtn.textContent || "").includes("Search"), "search row label");
    assert.ok((searchBtn.textContent || "").includes("Ctrl+K"), "search row carries the Ctrl+K hint from the old footer title");
    dom.fireEvent.click(searchBtn);
    await dom.flush(15);
    assert.equal(quickJumps, 1, "search row opens quick jump");

    // Settings button: popup closed, danger badge rides the button.
    const settingsBtn = view.container.querySelector("#nav-settings")!;
    assert.equal(settingsBtn.getAttribute("aria-haspopup"), "menu");
    assert.equal(settingsBtn.getAttribute("aria-expanded"), "false");
    assert.equal(view.container.querySelector(".sidebar-settings-menu"), null, "popup absent while closed");
    const systemBadge = settingsBtn.querySelector("#nav-badge-system") as HTMLElement;
    assert.equal(systemBadge.textContent, "3", "DLQ danger badge moved to the Settings button");
    assert.equal(systemBadge.hidden, false);

    const openSettings = async () => {
      dom.fireEvent.click(settingsBtn);
      await dom.flush(15);
    };

    await openSettings();
    assert.equal(settingsBtn.getAttribute("aria-expanded"), "true");
    const menu = view.container.querySelector(".sidebar-settings-menu")!;
    assert.equal(menu.getAttribute("role"), "menu");
    assert.ok((menu.querySelector(".sidebar-settings-caption")?.textContent || "").includes("System"), "popup caption");
    assert.equal(view.container.querySelector("#nav-system-overview")?.getAttribute("href"), "/system");
    assert.equal(view.container.querySelector("#nav-system-hooks")?.getAttribute("href"), "/system/hooks");
    assert.equal(view.container.querySelector("#nav-system-storage")?.getAttribute("href"), "/system/storage");
    assert.equal(view.container.querySelector("#nav-admin")?.getAttribute("href"), "/admin", "operator popup carries Admin");
    assert.equal(view.container.querySelector("#nav-account")?.getAttribute("href"), "/account");
    assert.equal(view.container.querySelector("#nav-tokens")?.getAttribute("href"), "/tokens");

    // Theme row cycles the theme and the menu stays open.
    const themeBtn = view.container.querySelector("#theme-toggle")!;
    assert.equal((themeBtn.textContent || "").trim(), "Theme: Auto");
    dom.fireEvent.click(themeBtn);
    await dom.flush(15);
    assert.equal(themeCycles, 1, "theme row cycles the theme");
    assert.ok(view.container.querySelector(".sidebar-settings-menu"), "menu stays open after cycling the theme");

    // Sign out posts to /logout (the only logout route; a GET link would 404).
    const signOutForm = view.container.querySelector(".sidebar-settings-signout-form")!;
    assert.equal(signOutForm.getAttribute("action"), "/logout");
    assert.equal(signOutForm.getAttribute("method"), "post");
    assert.ok((signOutForm.textContent || "").includes("Sign out"));

    // Escape closes.
    dom.fireEvent.keyDown(document, { key: "Escape" });
    await dom.flush(15);
    assert.equal(view.container.querySelector(".sidebar-settings-menu"), null, "Escape closes the popup");

    // Outside click closes.
    await openSettings();
    dom.fireEvent.click(view.container);
    await dom.flush(15);
    assert.equal(view.container.querySelector(".sidebar-settings-menu"), null, "outside click closes the popup");

    // Route change closes.
    await openSettings();
    view.rerender(
      React.createElement(Sidebar, { ...baseProps, route: { page: "system_hooks" as const, sessionId: null } }),
    );
    await dom.flush(15);
    assert.equal(view.container.querySelector(".sidebar-settings-menu"), null, "route change closes the popup");
    assert.equal(settingsBtn.classList.contains("active"), true, "Settings button tinted on a system route");

    // Tenant render: no Admin row, no System rows, no DLQ badge anywhere in the popup.
    view.rerender(
      React.createElement(Sidebar, {
        ...baseProps,
        accountKind: "tenant" as const,
        route: { page: "system_hooks" as const, sessionId: null },
      }),
    );
    await dom.flush(15);
    assert.equal(view.container.querySelector("#nav-badge-system"), null, "no DLQ badge for tenant");
    await openSettings();
    assert.equal(view.container.querySelector("#nav-admin"), null, "no Admin row for tenant");
    assert.equal(view.container.querySelector("#nav-system-overview"), null, "no System rows for tenant");
    assert.ok(view.container.querySelector("#nav-account"), "tenant popup keeps Account");
    assert.ok(view.container.querySelector("#nav-tokens"), "tenant popup keeps Tokens");
    assert.ok(view.container.querySelector("#theme-toggle"), "tenant popup keeps Theme");

    // Collapsed rail: icon link for sessions, gear button still opens the popup.
    view.rerender(React.createElement(Sidebar, { ...baseProps, collapsed: true }));
    await dom.flush(15);
    assert.equal(view.container.querySelector(".sidebar-section-caption"), null, "rail renders no caption button");
    const railSessions = view.container.querySelector("#nav-sessions")!;
    assert.equal(railSessions.getAttribute("href"), "/");
    assert.equal(railSessions.getAttribute("aria-label"), "Dashboard");
    assert.ok(view.container.querySelector("#nav-envs"), "rail keeps the Environments icon link");
    assert.ok(view.container.querySelector("#qj-open"), "rail keeps the Search icon button");
    assert.equal(view.container.querySelector(".sidebar-tree"), null, "rail renders no tree");
    await openSettings();
    assert.ok(view.container.querySelector(".sidebar-settings-menu"), "rail gear opens the popup");
    assert.ok(view.container.querySelector("#nav-admin"), "rail popup carries the operator rows");
  } finally {
    await dom.cleanup();
  }
});

test("sidebar tree rows trail relative time; zombie rows keep No live VM before the time (ENC-1012)", { timeout: 30_000 }, async () => {
  const recent = new Date(Date.now() - 5 * 60_000).toISOString();
  const stale = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
        return {
          ok: true,
          json: async () => [
            { session_id: "aaaa11112222", project: "alpha", environment: "env-one", status: "running", live: true, last_activity_at: recent, event_count: 3 },
            { session_id: "cccc33334444", project: "alpha", environment: "env-one", status: "running", last_activity_at: stale, event_count: 3 },
          ],
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(
      React.createElement(SessionTree, { route: { page: "sessions" as const, sessionId: null }, refreshTick: 0 }),
    );
    await dom.flush(30);

    const liveRow = view.container.querySelector('a[href="/sessions/aaaa11112222"]')!;
    const liveTime = liveRow.querySelector(".sidebar-tree-time");
    assert.ok(liveTime, "live row trails a time span");
    assert.match(liveTime!.textContent || "", /^\d+m ago$/, "live row shows minutes ago");

    const zombieRow = view.container.querySelector('a[href="/sessions/cccc33334444"]')!;
    assert.ok(zombieRow.textContent?.includes("No live VM"), "zombie row keeps the No live VM label");
    const zombieTime = zombieRow.querySelector(".sidebar-tree-time");
    assert.ok(zombieTime, "zombie row trails a time span");
    assert.equal(zombieTime!.textContent, "2d ago", "zombie row shows days ago");
    const childClasses = Array.from(zombieRow.children).map((el) => el.className);
    assert.ok(
      childClasses.indexOf("sidebar-tree-zombie") < childClasses.indexOf("sidebar-tree-time"),
      "No live VM label sits before the trailing time",
    );
  } finally {
    await dom.cleanup();
  }
});

test("sidebar tree row shows the session title instead of the short id, with the id in the tooltip (ENC-1011)", { timeout: 30_000 }, async () => {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
        return {
          ok: true,
          json: async () => [
            { session_id: "aaaa11112222", title: "Fix the login page", project: "alpha", environment: "env-one", status: "running", live: true, last_activity_at: "2026-12-06T12:00:00Z", event_count: 3 },
            { session_id: "bbbb22223333", title: null, project: "alpha", environment: "env-one", status: "done", last_activity_at: "2026-12-06T11:00:00Z", event_count: 3 },
          ],
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(
      React.createElement(SessionTree, { route: { page: "sessions" as const, sessionId: null }, refreshTick: 0 }),
    );
    await dom.flush(30);

    const titledRow = view.container.querySelector('a[href="/sessions/aaaa11112222"]')!;
    assert.ok(titledRow, "titled session row renders");
    const titledLabel = titledRow.querySelector(".sidebar-tree-id");
    assert.equal(titledLabel?.textContent, "Fix the login page", "tree row shows the title text");
    assert.equal(titledRow.textContent?.includes("aaaa1111\u2026"), false, "tree row does not show the short id when titled");
    assert.ok((titledRow.getAttribute("title") || "").includes("aaaa11112222"), "tooltip includes the full session id when a title shows");
    assert.ok((titledRow.getAttribute("title") || "").includes("running"), "tooltip still exposes the status");
    assert.ok(titledRow.querySelector(".sidebar-tree-dot"), "status dot kept");
    assert.ok(titledRow.querySelector(".sidebar-tree-time"), "trailing time kept");

    const untitledRow = view.container.querySelector('a[href="/sessions/bbbb22223333"]')!;
    const untitledLabel = untitledRow.querySelector(".sidebar-tree-id");
    assert.equal(untitledLabel?.textContent, "bbbb2222\u2026", "untitled row falls back to the short id");
    assert.equal(untitledRow.getAttribute("title"), "done", "untitled tooltip is the bare status as before");
  } finally {
    await dom.cleanup();
  }
});

test("sessions row title shows the title, then project, then short id, keeping href and title attribute (ENC-1011)", { timeout: 30_000 }, async () => {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
        return {
          ok: true,
          json: async () => [
            { session_id: "aaaa11112222", title: "Fix the login page", kind: "run", project: "alpha", environment: "env-one", provider: "local", status: "running", live: true, created_at: "2026-12-06T12:00:00Z", last_activity_at: "2026-12-06T12:00:00Z", event_count: 3 },
            { session_id: "bbbb22223333", title: null, kind: "run", project: "beta", environment: "env-one", provider: "local", status: "done", created_at: "2026-12-06T11:00:00Z", last_activity_at: "2026-12-06T11:00:00Z", event_count: 3 },
            { session_id: "cccc33334444", title: null, kind: "run", project: null, environment: "env-one", provider: "local", status: "done", created_at: "2026-12-06T10:00:00Z", last_activity_at: "2026-12-06T10:00:00Z", event_count: 3 },
          ],
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(
      React.createElement(SessionsPage, { urlSearch: "", refreshTick: 0, onWaitingCountChange: () => {} }),
    );
    await dom.flush(30);

    const titledCell = view.container.querySelector('.session-row-title[href="/sessions/aaaa11112222"]')!;
    assert.ok(titledCell, "titled session row link renders");
    assert.equal(titledCell.textContent, "Fix the login page", "row shows the title text");
    assert.equal(titledCell.getAttribute("title"), "aaaa11112222", "title attribute still carries the full session id");

    const untitledCell = view.container.querySelector('.session-row-title[href="/sessions/bbbb22223333"]')!;
    assert.ok(untitledCell, "untitled session row link renders");
    assert.equal(untitledCell.textContent, "beta", "untitled row falls back to the project name");
    assert.equal(untitledCell.getAttribute("title"), "bbbb22223333", "untitled title attribute is the session id as before");

    const bareCell = view.container.querySelector('.session-row-title[href="/sessions/cccc33334444"]')!;
    assert.ok(bareCell, "projectless session row link renders");
    assert.equal(bareCell.textContent, "cccc3333\u2026", "row without title or project falls back to the short id");
    assert.equal(bareCell.getAttribute("title"), "cccc33334444", "bare title attribute is the session id");
  } finally {
    await dom.cleanup();
  }
});

test("sessions page groups rows by the sidebar choice with collapsible subheaders, funnel, sort, and archived toggle inside groups (ENC-1009)", { timeout: 30_000 }, async () => {
  const sessionData = [
    { session_id: "aaaa11112222", title: null, kind: "run", project: "alpha", environment: "env-one", provider: "local", status: "running", live: true, created_at: "2026-12-06T11:00:00Z", last_activity_at: "2026-12-06T12:00:00Z", event_count: 3 },
    { session_id: "bbbb22223333", title: null, kind: "run", project: "alpha", environment: "env-two", provider: "local", status: "done", live: false, created_at: "2026-12-06T10:00:00Z", last_activity_at: "2026-12-06T11:00:00Z", event_count: 3 },
    { session_id: "cccc33334444", title: null, kind: "run", project: "beta", environment: "env-one", provider: "local", status: "waiting", live: true, created_at: "2026-12-06T09:00:00Z", last_activity_at: "2026-12-06T10:00:00Z", event_count: 3 },
    { session_id: "dddd44445555", title: null, kind: "run", project: "beta", environment: "env-two", provider: "local", status: "running", live: false, created_at: "2026-12-06T08:00:00Z", last_activity_at: "2026-12-06T09:00:00Z", event_count: 3 },
    { session_id: "eeee55556666", title: null, kind: "run", project: "beta", environment: "env-one", provider: "local", status: "done", live: false, archived: true, created_at: "2026-12-06T12:30:00Z", last_activity_at: "2026-12-06T13:00:00Z", event_count: 3 },
    { session_id: "ffff66667777", title: null, kind: "run", environment: "env-two", provider: "local", status: "failed", live: false, created_at: "2026-12-06T07:00:00Z", last_activity_at: "2026-12-06T08:00:00Z", event_count: 3 },
  ];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) return { ok: true, json: async () => sessionData };
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    assert.ok(DASHBOARD_CSS.includes(".sessions-group-toggle"), "group toggle style exists");
    assert.ok(DASHBOARD_CSS.includes(".session-group-card"), "group card style exists");
    assert.equal(DASHBOARD_CSS.includes("sessions-group-row"), false, "old group row band retired");
    dom.win.localStorage.setItem("cac_sidebar_groupby", "project");
    let page = dom.render(
      React.createElement(SessionsPage, { urlSearch: "", refreshTick: 0, onWaitingCountChange: () => {} }),
    );
    await dom.flush(30);

    const groupLabels = () =>
      Array.from(page.container.querySelectorAll(".sessions-group-label")).map((el) => el.textContent || "");
    const groupCounts = () =>
      Array.from(page.container.querySelectorAll(".sessions-group-count")).map((el) => el.textContent || "");
    const rowHrefs = () =>
      Array.from(page.container.querySelectorAll(".session-row-title")).map((el) => el.getAttribute("href"));
    const rerenderPage = (urlSearch: string, refreshTick: number) => {
      page.rerender(
        React.createElement(SessionsPage, { urlSearch, refreshTick, onWaitingCountChange: () => {} }),
      );
    };

    // Default project grouping: subheader rows carry label and filtered count,
    // sessions nest newest-first under their group, thead funnels stay put,
    // and the archived session stays hidden by default.
    assert.ok(page.getByRole("button", { name: "Filter by status" }), "status funnel still present");
    assert.ok(page.getByRole("button", { name: "Filter by environment" }), "environment funnel still present");
    assert.deepEqual(groupLabels(), ["alpha", "beta", "default"]);
    assert.deepEqual(groupCounts(), ["2", "2", "1"]);
    assert.deepEqual(rowHrefs(), [
      "/sessions/aaaa11112222",
      "/sessions/bbbb22223333",
      "/sessions/cccc33334444",
      "/sessions/dddd44445555",
      "/sessions/ffff66667777",
    ]);
    const firstCard = page.container.querySelector(".session-group-card")!;
    assert.ok(firstCard, "first group renders as a card");
    assert.ok((firstCard.querySelector(".sessions-group-toggle")?.textContent || "").includes("alpha"), "card header carries the group label");
    assert.equal(firstCard.querySelector(".sessions-group-count")?.textContent, "2", "card header carries the count pill");
    const alphaToggle = page.getByRole("button", { name: "Collapse alpha group" });
    assert.equal(alphaToggle.getAttribute("aria-expanded"), "true");

    // Collapse hides only that group, persists under the page key, and stays
    // collapsed across a remount; the sidebar collapsed key stays untouched.
    dom.fireEvent.click(alphaToggle);
    await dom.flush(15);
    assert.equal(page.getByRole("button", { name: "Expand alpha group" }).getAttribute("aria-expanded"), "false");
    assert.ok(
      (page.getByRole("button", { name: "Expand alpha group" }).textContent || "").includes("1 running"),
      "collapsed group header summarizes running sessions",
    );
    assert.deepEqual(rowHrefs(), [
      "/sessions/cccc33334444",
      "/sessions/dddd44445555",
      "/sessions/ffff66667777",
    ]);
    assert.deepEqual(
      JSON.parse(dom.win.localStorage.getItem("cac_sessions_page_collapsed") || "[]"),
      ["project:alpha"],
      "collapsed keys persisted under the sessions page key",
    );
    assert.equal(dom.win.localStorage.getItem("cac_sidebar_tree_collapsed"), null, "sidebar collapse state untouched");
    page.unmount();
    page = dom.render(
      React.createElement(SessionsPage, { urlSearch: "", refreshTick: 0, onWaitingCountChange: () => {} }),
    );
    await dom.flush(30);
    assert.ok(page.getByRole("button", { name: "Expand alpha group" }), "collapse survives a remount from storage");
    assert.equal(rowHrefs().includes("/sessions/aaaa11112222"), false);
    dom.fireEvent.click(page.getByRole("button", { name: "Expand alpha group" }));
    await dom.flush(15);
    assert.ok(rowHrefs().includes("/sessions/aaaa11112222"), "expand restores the group rows");
    assert.deepEqual(JSON.parse(dom.win.localStorage.getItem("cac_sessions_page_collapsed") || "[]"), []);

    // Changing the sidebar picker regroups this page on the next refresh cycle.
    dom.win.localStorage.setItem("cac_sidebar_groupby", "environment");
    rerenderPage("", 1);
    await dom.flush(30);
    assert.deepEqual(groupLabels(), ["env-one", "env-two"]);
    assert.deepEqual(groupCounts(), ["2", "3"]);
    assert.equal(
      page.container.querySelectorAll(".session-row .session-row-env").length,
      0,
      "row environment omitted when it equals the group label",
    );
    assert.deepEqual(rowHrefs(), [
      "/sessions/aaaa11112222",
      "/sessions/cccc33334444",
      "/sessions/bbbb22223333",
      "/sessions/dddd44445555",
      "/sessions/ffff66667777",
    ]);

    dom.win.localStorage.setItem("cac_sidebar_groupby", "status");
    rerenderPage("", 2);
    await dom.flush(30);
    assert.deepEqual(groupLabels(), ["Active", "Done", "Waiting", "Failed"]);
    assert.deepEqual(groupCounts(), ["2", "1", "1", "1"]);

    // None renders the flat table: no group rows, global activity order.
    dom.win.localStorage.setItem("cac_sidebar_groupby", "none");
    rerenderPage("", 3);
    await dom.flush(30);
    assert.equal(page.container.querySelectorAll(".sessions-group-toggle").length, 0, "none renders no group headers");
    assert.equal(page.container.querySelectorAll(".session-group-card.is-flat").length, 1, "none renders one flat card");
    assert.deepEqual(rowHrefs(), [
      "/sessions/aaaa11112222",
      "/sessions/bbbb22223333",
      "/sessions/cccc33334444",
      "/sessions/dddd44445555",
      "/sessions/ffff66667777",
    ]);

    // Column sort applies within groups; folder order stays activity based.
    dom.win.localStorage.setItem("cac_sidebar_groupby", "project");
    rerenderPage("?sort=activity-asc", 4);
    await dom.flush(30);
    assert.deepEqual(groupLabels(), ["alpha", "beta", "default"]);
    assert.deepEqual(rowHrefs(), [
      "/sessions/bbbb22223333",
      "/sessions/aaaa11112222",
      "/sessions/dddd44445555",
      "/sessions/cccc33334444",
      "/sessions/ffff66667777",
    ]);

    // Archived shows inside its project group only with the page toggle on.
    rerenderPage("?archived=include", 4);
    await dom.flush(30);
    assert.deepEqual(groupLabels(), ["beta", "alpha", "default"]);
    assert.deepEqual(groupCounts(), ["3", "2", "1"]);
    assert.ok(rowHrefs().includes("/sessions/eeee55556666"), "archived session shows in the beta group");

    // The status funnel filters within groups and counts follow the filter.
    rerenderPage("", 4);
    await dom.flush(30);
    dom.fireEvent.click(page.getByRole("button", { name: "Filter by status" }));
    dom.fireEvent.click(page.getByRole("checkbox", { name: "Done (1)" }));
    await dom.flush(15);
    assert.deepEqual(groupLabels(), ["alpha", "beta", "default"]);
    assert.deepEqual(groupCounts(), ["1", "2", "1"]);
    assert.equal(rowHrefs().includes("/sessions/bbbb22223333"), false, "funneled-out session leaves its group");
    dom.fireEvent.click(page.getByRole("button", { name: "Filter by status" }));

    // Filtered-empty keeps the existing empty state and renders no table.
    rerenderPage("?q=zzz-no-match", 4);
    await dom.flush(30);
    assert.equal(page.container.querySelector(".session-group-card"), null);
    assert.ok((page.container.textContent || "").includes("No sessions match these filters."));
  } finally {
    await dom.cleanup();
  }
});

test("sessions cards: heading counts, status pills, status dots, chips, copy pill, and relative time (ENC-1009 redesign)", { timeout: 30_000 }, async () => {
  const sessionData = [
    { session_id: "run-a1111111", title: "Alpha work", kind: "run", project: "alpha", environment: "env-one", provider: "local", status: "running", live: true, created_at: "2026-12-06T11:00:00Z", last_activity_at: "2026-12-06T12:00:00Z", event_count: 3, todo_progress: { done: 1, total: 2 } },
    { session_id: "setup-b2222222", title: null, kind: "setup", project: "beta", environment: "env-one", provider: "local", status: "failed", live: false, created_at: "2026-12-06T10:00:00Z", last_activity_at: "2026-12-06T11:00:00Z", event_count: 3, last_error: "boom" },
    { session_id: "done-c3333333", title: null, kind: "run", project: "alpha", environment: "env-two", provider: "local", status: "done", live: false, created_at: "2026-12-06T09:00:00Z", last_activity_at: "2026-12-06T10:00:00Z", event_count: 3 },
    { session_id: "zombie-d4444444", title: null, kind: "run", project: "gamma", environment: "env-two", provider: "local", status: "running", live: false, created_at: "2026-12-01T09:00:00Z", last_activity_at: "2026-12-01T10:00:00Z", event_count: 3 },
    { session_id: "arch-e5555555", title: null, kind: "run", project: "alpha", environment: "env-one", provider: "local", status: "done", live: false, archived: true, created_at: "2026-12-06T08:00:00Z", last_activity_at: "2026-12-06T09:00:00Z", event_count: 3 },
  ];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) return { ok: true, json: async () => sessionData };
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  const toasts: string[] = [];
  try {
    const page = dom.render(
      React.createElement(
        DashboardActionsContext.Provider,
        {
          value: {
            navigate: () => {},
            showToast: (message: string) => {
              toasts.push(message);
            },
            triggerRefresh: () => {},
          },
        },
        React.createElement(SessionsPage, { urlSearch: "", refreshTick: 0, onWaitingCountChange: () => {} }),
      ),
    );
    await dom.flush(30);

    // Heading: h2 text stays exactly Sessions; counts live in the muted summary beside it.
    const heading = page.container.querySelector(".sessions-heading")!;
    assert.equal(heading.querySelector("h2")?.textContent, "Sessions", "h2 text is exactly Sessions");
    assert.equal(
      heading.querySelector(".sessions-heading-summary")?.textContent,
      "5 sessions · 2 running",
      "heading summary counts all sessions and raw running sessions",
    );
    assert.ok(page.container.querySelector(".sessions-page-inner"), "content sits in the centered container");
    assert.equal(page.container.querySelector("table.sessions-table"), null, "no sessions table");

    const rowFor = (href: string) =>
      page.container.querySelector(`.session-row:has(a[href="${href}"])`)!;
    const rowHrefs = () =>
      Array.from(page.container.querySelectorAll(".session-row-title")).map((el) => el.getAttribute("href"));

    assert.deepEqual(rowHrefs(), [
      "/sessions/run-a1111111",
      "/sessions/done-c3333333",
      "/sessions/setup-b2222222",
      "/sessions/zombie-d4444444",
    ]);

    // Status dots: running pulses, done does not; every dot carries its st-* class.
    const runningDot = rowFor("/sessions/run-a1111111").querySelector(".session-status-dot")!;
    assert.ok(runningDot.classList.contains("st-running"), "running dot carries st-running");
    assert.ok(runningDot.classList.contains("is-pulsing"), "running dot pulses");
    const doneDot = rowFor("/sessions/done-c3333333").querySelector(".session-status-dot")!;
    assert.ok(doneDot.classList.contains("st-done"), "done dot carries st-done");
    assert.equal(doneDot.classList.contains("is-pulsing"), false, "done dot does not pulse");

    // Chips keep the old badge conditions, inline beside the title.
    const runningRowText = rowFor("/sessions/run-a1111111").textContent || "";
    assert.ok(runningRowText.includes("Live VM"), "live row shows the Live VM chip");
    assert.ok(runningRowText.includes("Todos: 1/2"), "live row shows todo progress");
    assert.equal(runningRowText.includes("No live VM"), false, "live row shows no zombie chip");
    assert.ok((rowFor("/sessions/setup-b2222222").textContent || "").includes("Setup"), "setup row shows the Setup chip");
    assert.ok((rowFor("/sessions/zombie-d4444444").textContent || "").includes("No live VM"), "zombie row shows the No live VM chip");
    assert.ok((rowFor("/sessions/setup-b2222222").textContent || "").includes("Error: boom"), "error subline preserved");

    // Relative time: visible text with the exact datetime in the title attribute.
    const timeEl = rowFor("/sessions/run-a1111111").querySelector("time.session-row-time")!;
    assert.equal(timeEl.getAttribute("title"), "2026-12-06T12:00:00Z", "time title carries the exact datetime");
    assert.ok((timeEl.textContent || "").trim().length > 0, "relative time text renders");

    // Copy pill: writes the full id, toasts, and does not navigate.
    const copyPill = page.getByRole("button", { name: "Copy session ID run-a1111111" });
    assert.equal(copyPill.getAttribute("title"), "run-a1111111", "copy pill title carries the full session id");
    dom.fireEvent.click(copyPill);
    await dom.flush(20);
    assert.deepEqual(dom.copiedTexts, ["run-a1111111"], "copy pill writes the full session id");
    assert.ok(toasts.includes("Session ID copied."), "copy pill toasts success");
    assert.equal(dom.win.location.pathname, "/", "copy pill does not navigate");

    // Kebab stays low-opacity until hover or open; that is CSS, so assert the classes.
    const kebab = rowFor("/sessions/run-a1111111").querySelector(".row-menu-trigger")!;
    assert.ok(kebab, "kebab trigger keeps its class");
    assert.ok(DASHBOARD_CSS.includes(".session-row .row-menu-trigger"), "kebab opacity rule scoped to rows");
    assert.ok(DASHBOARD_CSS.includes("opacity: 0.35"), "kebab rests at low opacity");

    // Status pills: All is pressed by default; Done narrows to exactly done; All restores.
    const allPill = page.getByRole("button", { name: "All" });
    const donePill = page.getByRole("button", { name: "Done" });
    assert.equal(allPill.getAttribute("aria-pressed"), "true", "All pill pressed by default");
    assert.equal(donePill.getAttribute("aria-pressed"), "false", "Done pill unpressed by default");
    dom.fireEvent.click(donePill);
    await dom.flush(20);
    assert.equal(donePill.getAttribute("aria-pressed"), "true", "Done pill pressed after click");
    assert.equal(allPill.getAttribute("aria-pressed"), "false", "All pill unpressed after Done click");
    assert.deepEqual(rowHrefs(), ["/sessions/done-c3333333"], "Done pill shows only done sessions");
    dom.fireEvent.click(allPill);
    await dom.flush(20);
    assert.equal(allPill.getAttribute("aria-pressed"), "true", "All pill pressed after restore");
    assert.equal(rowHrefs().length, 4, "All pill restores every visible session");
  } finally {
    await dom.cleanup();
  }
});

function detailFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    tenant_id: "test-tenant",
    session_id: "test-detail-1",
    kind: "run",
    status: "done",
    environment: "default",
    project: "demo",
    provider: "local",
    title: null,
    created_at: new Date(now - 7_200_000).toISOString(),
    last_activity_at: new Date(now - 3_600_000).toISOString(),
    todos: [],
    messages: [],
    tool_calls: [],
    processes: [],
    intent_notes: [],
    waiting: null,
    completion: { summary: "Done", at: new Date(now - 3_600_000).toISOString() },
    failure: null,
    diff: null,
    archived: false,
    archived_at: null,
    last_seq: 1,
    event_count: 3,
    live: false,
    ...overrides,
  };
}

async function renderSessionDetail(detail: Record<string, unknown>) {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/sessions/test-detail-1",
    fetchImpl: async (url: string) => {
      if (url === "/api/sessions/test-detail-1/events") {
        return { ok: true, json: async () => ({ events: [] }) };
      }
      if (url === "/api/sessions/test-detail-1") {
        return { ok: true, json: async () => detail };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  const view = dom.render(
    React.createElement(SessionDetailPage, {
      sessionId: "test-detail-1",
      refreshTick: 0,
      draftNotesMap: new Map(),
      toolFilterMap: new Map(),
      eventLogOpenMap: new Map(),
    }),
  );
  await dom.flush(30);
  return { dom, view };
}

function filesChangedSection(container: ParentNode): Element | null {
  return (
    Array.from(container.querySelectorAll("section")).find(
      (s) => s.querySelector("h2")?.textContent === "Files changed",
    ) ?? null
  );
}

test("session detail Files changed: captured diff renders files, counts, truncated note, and expandable hunks (ENC-1014)", { timeout: 30_000 }, async () => {
  const diffText = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,3 @@",
    " const keep = 1;",
    "-const old = 2;",
    "+const next = 3;",
    "+const extra = 4;",
    "diff --git a/src/new.ts b/src/new.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/new.ts",
    "@@ -0,0 +1,1 @@",
    "+hello",
  ].join("\n");
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      diff: { base: "abc1234", diff: diffText, truncated: true },
      tool_calls: [
        {
          call_id: "c1",
          tool: "session.write",
          target: "src/unrelated.ts",
          started_at: new Date(Date.now() - 3_600_000).toISOString(),
          finished_at: new Date(Date.now() - 3_599_000).toISOString(),
          exit_status: 0,
        },
      ],
    }),
  );
  try {
    const section = filesChangedSection(view.container);
    assert.ok(section, "renders the Files changed section");

    // Placement: after Tool calls, before Processes, in the main column.
    const headings = Array.from(view.container.querySelectorAll(".session-detail-main > section > h2")).map(
      (h) => h.textContent,
    );
    const toolIdx = headings.indexOf("Tool calls");
    const filesIdx = headings.indexOf("Files changed");
    const procIdx = headings.indexOf("Processes");
    assert.ok(toolIdx !== -1 && filesIdx > toolIdx && procIdx > filesIdx, `section order is Tool calls, Files changed, Processes (got ${headings.join(", ")})`);

    const sectionText = section.textContent || "";
    assert.ok(sectionText.includes("src/a.ts"), "diff mode lists the modified path");
    assert.ok(sectionText.includes("src/new.ts"), "diff mode lists the added path");
    assert.ok(sectionText.includes("Modified"), "diff mode shows the status word");
    assert.ok(sectionText.includes("Added"), "diff mode shows the added status word");
    assert.ok(sectionText.includes("+2"), "diff mode shows addition count for src/a.ts");
    assert.ok(sectionText.includes("-1"), "diff mode shows deletion count for src/a.ts");
    assert.ok(sectionText.includes("Diff truncated at capture."), "truncated note renders under the heading");
    assert.equal(sectionText.includes("src/unrelated.ts"), false, "diff mode does not fall back to tool-call files");

    // Default collapsed: no diff body until the row toggle expands it.
    assert.equal(section.querySelector(".diff-block"), null, "diff body starts collapsed");
    const toggle = section.querySelectorAll(".diff-file-toggle")[0];
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "file toggle starts collapsed");
    dom.fireEvent.click(toggle);
    await dom.flush(10);
    assert.equal(toggle.getAttribute("aria-expanded"), "true", "file toggle expands on click");
    const addLine = section.querySelector(".diff-line.diff-add");
    const delLine = section.querySelector(".diff-line.diff-del");
    const hunkLine = section.querySelector(".diff-line.diff-hunk");
    assert.ok(addLine?.textContent?.includes("+const next = 3;"), "expanded body shows the added line");
    assert.ok(delLine?.textContent?.includes("-const old = 2;"), "expanded body shows the deleted line");
    assert.ok(hunkLine?.textContent?.includes("@@"), "expanded body shows the hunk header");
  } finally {
    await dom.cleanup();
  }
});

test("session detail Files changed: without a diff, write/edit tool calls group into fallback rows and exec targets stay out (ENC-1014)", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      diff: undefined,
      tool_calls: [
        { call_id: "c1", tool: "session.write", target: "src/a.ts", started_at: new Date(now - 7_200_000).toISOString(), finished_at: new Date(now - 7_199_000).toISOString(), exit_status: 0 },
        { call_id: "c2", tool: "session.exec", target: "npm test", started_at: new Date(now - 5_400_000).toISOString(), finished_at: new Date(now - 5_399_000).toISOString(), exit_status: 0 },
        { call_id: "c3", tool: "session.edit", target: "src/a.ts", started_at: new Date(now - 1_800_000).toISOString(), finished_at: new Date(now - 1_799_000).toISOString(), exit_status: 0 },
        { call_id: "c4", tool: "session.edit", target: "src/b.ts", started_at: new Date(now - 600_000).toISOString(), finished_at: new Date(now - 599_000).toISOString(), exit_status: 0 },
        { call_id: "c5", tool: "session.edit", target: "src/a.ts", started_at: new Date(now - 300_000).toISOString(), finished_at: new Date(now - 299_000).toISOString(), exit_status: 1 },
        { call_id: "c6", tool: "session.write", target: "src/c.ts", started_at: new Date(now - 200_000).toISOString() },
      ],
    }),
  );
  try {
    const section = filesChangedSection(view.container);
    assert.ok(section, "renders the Files changed section in fallback mode");
    const sectionText = section.textContent || "";
    assert.ok(sectionText.includes("No diff was recorded for this session."), "fallback note renders");
    assert.equal(sectionText.includes("npm test"), false, "session.exec targets are commands, not files");

    const rows = Array.from(section.querySelectorAll(".diff-fallback-row"));
    assert.equal(rows.length, 2, "edits group by target path");
    assert.ok((rows[0].textContent || "").includes("src/a.ts"), "first-seen group order keeps src/a.ts first");
    assert.ok((rows[0].textContent || "").includes("2 edits"), "group shows the edit count");
    assert.match(rows[0].textContent || "", /\d+m ago/, "group shows the most recent edit time as a relative hint");
    assert.equal(sectionText.includes("src/c.ts"), false, "a still-running write is not listed as changed");
    assert.ok((rows[1].textContent || "").includes("src/b.ts"), "second group is src/b.ts");
    assert.ok((rows[1].textContent || "").includes("1 edit"), "single edit uses singular wording");
  } finally {
    await dom.cleanup();
  }
});

test("session detail Files changed: no diff and no structured file tools renders no section (ENC-1014)", { timeout: 30_000 }, async () => {
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      diff: undefined,
      tool_calls: [
        { call_id: "c1", tool: "session.exec", target: "ls -la", started_at: new Date(Date.now() - 3_600_000).toISOString(), finished_at: new Date(Date.now() - 3_599_000).toISOString(), exit_status: 0 },
      ],
    }),
  );
  try {
    assert.equal(filesChangedSection(view.container), null, "no Files changed heading when there is nothing to show");
    assert.equal((view.container.textContent || "").includes("Files changed"), false, "page text carries no Files changed heading");
  } finally {
    await dom.cleanup();
  }
});

test("sessions page row environment shows under project grouping when the labels collide (ENC-1009)", { timeout: 30_000 }, async () => {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string) => {
      if (url.startsWith("/api/sessions")) {
        return {
          ok: true,
          json: async () => [
            { session_id: "gggg77778888", title: null, kind: "run", project: null, environment: "default", provider: "local", status: "done", live: false, created_at: "2026-12-06T11:00:00Z", last_activity_at: "2026-12-06T12:00:00Z", event_count: 3 },
          ],
        };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    dom.win.localStorage.setItem("cac_sidebar_groupby", "project");
    const page = dom.render(
      React.createElement(SessionsPage, { urlSearch: "", refreshTick: 0, onWaitingCountChange: () => {} }),
    );
    await dom.flush(30);
    // Projectless sessions land in the "default" project group; their
    // "default" environment tag must still render under project grouping.
    const envTag = page.container.querySelector(".session-row .session-row-env");
    assert.ok(envTag, "environment tag renders under project grouping despite the label collision");
    assert.equal(envTag.textContent, "default");

    // Under environment grouping the same tag is suppressed (group titled "default").
    dom.win.localStorage.setItem("cac_sidebar_groupby", "environment");
    page.rerender(
      React.createElement(SessionsPage, { urlSearch: "", refreshTick: 1, onWaitingCountChange: () => {} }),
    );
    await dom.flush(30);
    assert.equal(
      page.container.querySelectorAll(".session-row .session-row-env").length,
      0,
      "environment tag omitted only under environment grouping",
    );
  } finally {
    await dom.cleanup();
  }
});

test("sessions page paged fetch (ENC-1010): envelope totals and facets, load-more dedupe, filter reset, bulk archive", { timeout: 30_000 }, async () => {
  interface PagedRow {
    session_id: string;
    title: string | null;
    kind: string;
    project: string;
    environment: string;
    provider: string;
    status: string;
    live: boolean;
    archived?: boolean;
    created_at: string;
    last_activity_at: string;
    event_count: number;
  }
  const all: PagedRow[] = [
    { session_id: "aaaa11112222", title: null, kind: "run", project: "alpha", environment: "env-one", provider: "local", status: "running", live: true, created_at: "2026-12-06T11:00:00Z", last_activity_at: "2026-12-06T12:00:00Z", event_count: 3 },
    { session_id: "bbbb22223333", title: null, kind: "run", project: "alpha", environment: "env-two", provider: "local", status: "done", live: false, created_at: "2026-12-06T10:00:00Z", last_activity_at: "2026-12-06T11:00:00Z", event_count: 3 },
    { session_id: "cccc33334444", title: null, kind: "run", project: "beta", environment: "env-two", provider: "local", status: "done", live: false, created_at: "2026-12-06T09:00:00Z", last_activity_at: "2026-12-06T10:00:00Z", event_count: 3 },
    { session_id: "dddd44445555", title: null, kind: "run", project: "beta", environment: "env-two", provider: "local", status: "done", live: false, archived: true, created_at: "2026-12-06T08:00:00Z", last_activity_at: "2026-12-06T09:00:00Z", event_count: 3 },
  ];
  const categoryOf = (s: PagedRow): string =>
    s.status === "waiting" ? "waiting" : s.status === "done" ? "done" : s.status === "failed" ? "failed" : s.status === "stopped" ? "stopped" : "active";
  const facets = {
    status: { active: 3, waiting: 0, done: 7, failed: 0, stopped: 0 },
    environments: { "env-one": 3, "env-two": 9 },
    archived: 4,
  };
  const gets: string[] = [];
  const posts: string[] = [];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/sessions?")) {
        gets.push(url);
        const u = new URL(url, "http://localhost");
        const offset = Number(u.searchParams.get("offset") ?? "0");
        const includeArchived = u.searchParams.get("archived") === "include";
        const statusParam = u.searchParams.get("status");
        let filtered = all.filter((s) => includeArchived || !s.archived);
        if (statusParam !== null) {
          const cats = statusParam === "" ? [] : statusParam.split(",");
          filtered = filtered.filter((s) => cats.includes(categoryOf(s)));
        }
        // Pretend server page size is 2; the offset=2 page without a
        // status filter repeats bbbb to simulate an activity shift
        // between the two fetches (dedupe keeps the first occurrence).
        const page =
          offset === 2 && statusParam === null
            ? [all[1], all[2]]
            : filtered.slice(offset, offset + 2);
        return {
          ok: true,
          json: async () => ({
            sessions: page,
            total: filtered.length,
            limit: Number(u.searchParams.get("limit") ?? "50"),
            offset,
            session_total: 4,
            running_total: 1,
            archivable_total: 2,
            facets,
          }),
        };
      }
      if (url === "/api/sessions/archive-finished" && init?.method === "POST") {
        posts.push(url);
        return { ok: true, json: async () => ({ ok: true, archived: 2 }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const toasts: Array<{ message: string; tone?: string }> = [];
    let refreshes = 0;
    const view = dom.render(
      React.createElement(
        DashboardActionsContext.Provider,
        {
          value: {
            navigate: () => {},
            showToast: (message: string, tone?: string) => toasts.push({ message, tone }),
            triggerRefresh: () => {
              refreshes += 1;
            },
          },
        },
        React.createElement(SessionsPage, { urlSearch: "", refreshTick: 0, onWaitingCountChange: () => {} }),
      ),
    );
    await dom.flush(30);

    assert.equal(
      gets[0],
      "/api/sessions?limit=50&offset=0&archived=exclude&sort=activity-desc",
      "initial fetch is offset 0 at page size with default filter params",
    );
    const heading = view.container.querySelector(".sessions-heading-summary")?.textContent || "";
    assert.ok(heading.includes("4 sessions"), `heading uses envelope session_total (got: ${heading})`);
    assert.ok(heading.includes("1 running"), `heading uses envelope running_total (got: ${heading})`);
    const rowHrefs = () =>
      Array.from(view.container.querySelectorAll(".session-row-title")).map((el) => el.getAttribute("href"));
    assert.deepEqual(rowHrefs(), ["/sessions/aaaa11112222", "/sessions/bbbb22223333"]);
    assert.ok(
      Array.from(view.container.querySelectorAll(".sessions-group-label")).some((el) => el.textContent === "alpha"),
      "grouping over the loaded page is preserved",
    );

    // Funnel counts come from the envelope facets, not the loaded page.
    const statusBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === "Filter by status",
    )!;
    dom.fireEvent.click(statusBtn);
    await dom.flush(10);
    const statusMenuText = view.container.querySelector('[aria-label="Filter by status"]')?.textContent || "";
    // The popover is a sibling menu; read the whole toolbar text instead.
    const toolbarText = view.container.querySelector(".sessions-toolbar")?.textContent || "";
    assert.ok(toolbarText.includes("Done (7)"), `status funnel count from facets (toolbar: ${toolbarText})`);
    assert.ok(toolbarText.includes("Archived (4)"), `archived funnel count from facets (toolbar: ${toolbarText})`);
    assert.ok(statusMenuText.length >= 0);
    dom.fireEvent.click(statusBtn);
    await dom.flush(10);
    const envBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === "Filter by environment",
    )!;
    dom.fireEvent.click(envBtn);
    await dom.flush(10);
    assert.ok((view.container.querySelector(".sessions-toolbar")?.textContent || "").includes("env-two (9)"), "environment funnel count from facets");
    dom.fireEvent.click(envBtn);
    await dom.flush(10);

    // Load more appends the next offset, deduped by session_id.
    const loadMore = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Load more");
    assert.ok(loadMore, "load more button shows while loaded < total");
    dom.fireEvent.click(loadMore!);
    await dom.flush(30);
    assert.ok(gets.some((g) => g.includes("offset=2")), "load more fetches offset=loaded count");
    assert.deepEqual(rowHrefs(), ["/sessions/aaaa11112222", "/sessions/bbbb22223333", "/sessions/cccc33334444"], "append dedupes the shifted duplicate");

    // A filter change resets to offset 0 with the new params.
    const donePill = Array.from(view.container.querySelectorAll(".sessions-status-pill")).find(
      (b) => b.textContent === "Done",
    )!;
    dom.fireEvent.click(donePill);
    await dom.flush(30);
    const lastGet = gets[gets.length - 1];
    assert.ok(lastGet.includes("offset=0") && lastGet.includes("status=done"), `filter change resets paging (got: ${lastGet})`);
    assert.deepEqual(rowHrefs(), ["/sessions/bbbb22223333", "/sessions/cccc33334444"]);

    // Archive finished: envelope count on the button, one bulk POST,
    // toast carries the returned count.
    const archiveBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.textContent === "Archive finished (2)",
    );
    assert.ok(archiveBtn, "archive finished button carries the envelope archivable_total");
    dom.fireEvent.click(archiveBtn!);
    await dom.flush(10);
    assert.ok((view.container.textContent || "").includes("Archive 2 finished sessions?"), "confirm prompt carries the count");
    const confirmBtn = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Archive all");
    assert.ok(confirmBtn, "archive all confirm button renders");
    dom.fireEvent.click(confirmBtn!);
    await dom.flush(30);
    assert.deepEqual(posts, ["/api/sessions/archive-finished"], "bulk archive posts the archive-finished endpoint once");
    assert.ok(
      toasts.some((t) => t.message === "Archived 2 sessions." && t.tone === "ok"),
      `toast uses the returned archived count (toasts: ${JSON.stringify(toasts)})`,
    );
    assert.ok(refreshes > 0, "bulk archive triggers a refresh");
  } finally {
    await dom.cleanup();
  }
});

test("sessions page legacy bare-array fallback (ENC-1010): pre-deploy daemon response renders as one loaded page", { timeout: 30_000 }, async () => {
  const rows = [
    { session_id: "aaaa11112222", title: null, kind: "run", project: "alpha", environment: "env-one", provider: "local", status: "running", live: true, created_at: "2026-12-06T11:00:00Z", last_activity_at: "2026-12-06T12:00:00Z", event_count: 3 },
    { session_id: "bbbb22223333", title: null, kind: "run", project: "alpha", environment: "env-one", provider: "local", status: "done", live: false, created_at: "2026-12-06T10:00:00Z", last_activity_at: "2026-12-06T11:00:00Z", event_count: 3 },
    { session_id: "cccc33334444", title: null, kind: "run", project: "beta", environment: "env-one", provider: "local", status: "done", live: false, archived: true, created_at: "2026-12-06T09:00:00Z", last_activity_at: "2026-12-06T10:00:00Z", event_count: 3 },
  ];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: async (url: string) => {
      // A pre-deploy daemon ignores the paging params and answers the
      // legacy bare array every time.
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
        return { ok: true, json: async () => rows };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const view = dom.render(
      React.createElement(SessionsPage, { urlSearch: "", refreshTick: 0, onWaitingCountChange: () => {} }),
    );
    await dom.flush(30);
    const heading = view.container.querySelector(".sessions-heading-summary")?.textContent || "";
    assert.ok(heading.includes("3 sessions"), `legacy fallback heading derives session_total from the array (got: ${heading})`);
    assert.ok(heading.includes("1 running"), `legacy fallback heading derives running count (got: ${heading})`);
    const hrefs = Array.from(view.container.querySelectorAll(".session-row-title")).map((el) => el.getAttribute("href"));
    assert.deepEqual(hrefs, ["/sessions/aaaa11112222", "/sessions/bbbb22223333"], "archived row stays hidden by the default filter on the legacy path");
    const loadMore = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Load more");
    assert.equal(loadMore, undefined, "legacy fallback is fully loaded, no load more");
  } finally {
    await dom.cleanup();
  }
});

test("system hooks paged fetch (ENC-1010): load more appends, exact totals, mark-all drains past the first page", { timeout: 30_000 }, async () => {
  interface HookRow {
    id: number;
    condition: string;
    session_id: string;
    event_seq: number;
    created_at: string;
    delivered: boolean;
  }
  const all: HookRow[] = [
    { id: 1, condition: "session.waiting", session_id: "11111111-aaaa-4bbb-8ccc-dddddddddddd", event_seq: 1, created_at: "2026-12-06T10:00:00Z", delivered: false },
    { id: 2, condition: "session.completed", session_id: "22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee", event_seq: 2, created_at: "2026-12-06T11:00:00Z", delivered: false },
    { id: 3, condition: "env.published", session_id: "33333333-cccc-4ddd-8eee-ffffffffffff", event_seq: 3, created_at: "2026-12-06T09:00:00Z", delivered: true },
    { id: 4, condition: "session.failed", session_id: "44444444-dddd-4eee-8fff-000000000000", event_seq: 4, created_at: "2026-12-06T12:00:00Z", delivered: false },
  ];
  const deliveredIds = new Set<number>([3]);
  const posts: string[] = [];
  const gets: string[] = [];
  const withDelivered = (r: HookRow): HookRow => ({ ...r, delivered: deliveredIds.has(r.id) });
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/system/hooks",
    fetchImpl: async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/wake?")) {
        gets.push(url);
        const u = new URL(url, "http://localhost");
        const scope = u.searchParams.get("scope") ?? "pending";
        const offset = Number(u.searchParams.get("offset") ?? "0");
        const rows = all.map(withDelivered);
        const pendingAsc = rows.filter((r) => !r.delivered).sort((a, b) => a.id - b.id);
        const deliveredDesc = rows.filter((r) => r.delivered).sort((a, b) => b.id - a.id);
        const ordered =
          scope === "pending"
            ? pendingAsc
            : scope === "delivered"
              ? deliveredDesc
              : [...[...pendingAsc].reverse(), ...deliveredDesc];
        const total = scope === "all" ? rows.length : ordered.length;
        // Pretend server page size is 2 regardless of the limit asked.
        return {
          ok: true,
          json: async () => ({
            records: ordered.slice(offset, offset + 2),
            total,
            pending_total: pendingAsc.length,
            delivered_total: deliveredDesc.length,
            limit: Number(u.searchParams.get("limit") ?? "50"),
            offset,
            scope,
          }),
        };
      }
      if (url === "/api/system") {
        return { ok: true, json: async () => ({ dlq_count: 0, dlq: [], webhook: { configured: false } }) };
      }
      const deliveredMatch = url.match(/^\/api\/wake\/(\d+)\/delivered$/);
      if (deliveredMatch && init?.method === "POST") {
        posts.push(url);
        deliveredIds.add(Number.parseInt(deliveredMatch[1], 10));
        return { ok: true, json: async () => ({ ok: true }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  try {
    const toasts: Array<{ message: string; tone?: string }> = [];
    const view = dom.render(
      React.createElement(
        DashboardActionsContext.Provider,
        {
          value: {
            navigate: () => {},
            showToast: (message: string, tone?: string) => toasts.push({ message, tone }),
            triggerRefresh: () => {},
          },
        },
        React.createElement(SystemHooksPage, { refreshTick: 0 }),
      ),
    );
    await dom.flush(30);
    assert.ok(gets[0].includes("scope=all") && gets[0].includes("offset=0"), `initial hooks fetch is paged scope=all (got: ${gets[0]})`);
    let text = view.container.textContent || "";
    assert.ok(text.includes("3 pending, 4 total"), `totals text uses exact envelope counts (got: ${text.slice(0, 200)})`);
    assert.ok(text.includes("Showing 2 of 4 wake records."), "showing line uses loaded count over envelope total");
    assert.equal(view.container.querySelectorAll(".system-table tbody tr").length, 2);

    const loadMore = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Load more");
    assert.ok(loadMore, "hooks load more shows while loaded < total");
    dom.fireEvent.click(loadMore!);
    await dom.flush(30);
    assert.ok(gets.some((g) => g.includes("scope=all") && g.includes("offset=2")), "hooks load more fetches the next offset");
    assert.equal(view.container.querySelectorAll(".system-table tbody tr").length, 4, "load more appends the second page");

    const markAll = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Mark all delivered");
    assert.ok(markAll, "mark all button renders");
    dom.fireEvent.click(markAll!);
    await dom.flush(60);
    assert.deepEqual(
      posts,
      ["/api/wake/1/delivered", "/api/wake/2/delivered", "/api/wake/4/delivered"],
      "mark all drains pending pages until none remain",
    );
    assert.ok(
      toasts.some((t) => t.message === "Marked 3 delivered." && t.tone === "ok"),
      `drain toast aggregates every page (toasts: ${JSON.stringify(toasts)})`,
    );
    text = view.container.textContent || "";
    assert.ok(text.includes("0 pending, 4 total"), `after drain the totals refetch shows zero pending (got: ${text.slice(0, 200)})`);
  } finally {
    await dom.cleanup();
  }
});
