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
      assert.match(html, /\.btn-google\s*\{[^}]*border-radius:\s*9999px/, `${name}: google link pill shape`);
      assert.match(html, /\.btn-google:active\s*\{[^}]*border-radius:\s*12px[^}]*scale\(0\.96\)/, `${name}: google link press morph`);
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
    assert.match(dashHtml, /\.session-group-card\s*\{[^}]*border:\s*1px solid var\(--border-default\)/, "session group card matches the ENC-1136 env-card border token");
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
      ".toolbar-filter-btn",
      ".session-workbench",
      ".wb-tabbar",
      ".row-menu-popup",
      ".session-detail-panel",
      ".wb-panel",
      ".wb-feed",
      ".fade-scroll",
      ".session-rail",
      ".tc-row",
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
    for (const st of ["provisioning", "running", "waiting", "completing", "done", "failed", "stopped", "publishing"]) {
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
    assert.equal(envCards.every((c) => !c.classList.contains("call")), true, "env cards do not carry the .call class whose later padding: 9px 0 nullified .env-card padding (ENC-1136)");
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

    // 5. Session detail route /sessions/<id> renders detail; Dashboard is NOT active there (ENC-1138 followup)
    fetchedPaths.length = 0;
    const sessLink = view.container.querySelector('a[href="/sessions/sess-11112222"]')!;
    assert.ok(sessLink);
    dom.fireEvent.click(sessLink);
    await dom.flush(25);
    // Detail fetch plus the one-time event-log preload that feeds the Events tab.
    assert.deepEqual(fetchedPaths, ["/api/sessions/sess-11112222", "/api/sessions/sess-11112222/events"]);
    assert.equal(
      view.container.querySelector("#nav-sessions")!.classList.contains("active"),
      false,
      "Dashboard row is not active on session detail; active only on the sessions list (ENC-1138 followup)",
    );
    assert.equal(
      view.container.querySelector("#nav-sessions")!.getAttribute("aria-current"),
      null,
      "Dashboard carries no aria-current on session detail (ENC-1138 followup)",
    );
    assert.equal(
      view.container.querySelector(".sidebar-section-caption")!.classList.contains("active"),
      false,
      "Sessions caption is never filled, even on session detail (ENC-1138)",
    );
    assert.equal(sectionTitles().includes("Environments"), false);
    assert.equal(sectionTitles().includes("System"), false);

    // 6. Draft intent note survives live SSE refresh() on session detail.
    // The composer lives in the Notes tab now (ENC-1015): the header Note
    // button opens it before the draft is typed.
    dom.fireEvent.click(view.getByRole("button", { name: "Note" }));
    await dom.flush(25);
    const ta = view.container.querySelector("#session-note-composer") as HTMLTextAreaElement;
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
    const waitingItem = Array.from(view.container.querySelectorAll(".filter-menu-item")).find(
      (el) => (el.textContent || "").startsWith("Waiting"),
    );
    assert.ok(
      !waitingItem || waitingItem.querySelector(".filter-menu-count")?.textContent === "0",
      "zero-count Waiting option hidden or shown at zero while checked (ENC-1135)",
    );
    assert.ok(view.getByRole("checkbox", { name: /Done/ }), "done option renders in the status menu");
    const doneMenuItem = Array.from(view.container.querySelectorAll(".filter-menu-item")).find((el) =>
      (el.textContent || "").startsWith("Done"),
    )!;
    assert.equal(
      doneMenuItem.querySelector(".filter-menu-count")?.textContent,
      "2",
      "done count increments in the status menu (ENC-1010 facets cover the full unfiltered set, not the search subset)",
    );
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
    const discMenuCount = (text: string) =>
      Array.from(view.container.querySelectorAll(".filter-menu-item"))
        .find((el) => (el.textContent || "").startsWith(text))
        ?.querySelector(".filter-menu-count")?.textContent;
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by environment" }));
    assert.ok(view.getByRole("checkbox", { name: /android/ }), "environment menu lists android sessions");
    assert.equal(discMenuCount("android"), "2", "environment menu counts android sessions");
    assert.ok(view.getByRole("checkbox", { name: /default/ }), "environment menu lists default sessions");
    assert.equal(discMenuCount("default"), "3", "environment menu counts default sessions");
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by environment" }));

    // Archived-only via the status funnel shows only old-proj in the table
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: /Archived/ }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: /All/ }));
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    await dom.flush(30);
    const archRowsText = Array.from(view.container.querySelectorAll(".session-row"))
      .map((el) => el.textContent || "")
      .join("\n");
    assert.ok(archRowsText.includes("old-proj"));
    assert.equal(archRowsText.includes("stratum"), false, "archived-only rows exclude live sessions (banner aside)");

    // Switch back to all statuses with archived excluded
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: /All/ }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: /Archived/ }));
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

    // The full event log lives in its own Events tab (ENC-1015 pass 3):
    // opening the tab is the load control that used to be Load event log.
    dom.fireEvent.click(view.getByRole("tab", { name: /Events/ }));
    await dom.flush(30);
    assert.equal(mainEl.querySelector(".ev-badge")?.textContent, "created", "event row shows the descriptor badge, not the raw type code");

    // Zombie detail: No live VM pill, Reap and Stop in the header, events in the Events tab
    dom.fireEvent.click(mainEl.querySelector('.wb-backlink[href="/"]')!);
    await dom.flush(30);
    dom.fireEvent.click(view.container.querySelector('a[href="/sessions/zombie-4444"]')!);
    await dom.flush(30);
    const zombieHeader = mainEl.querySelector(".wb-header")!;
    assert.ok((zombieHeader.textContent || "").includes("No live VM"), "zombie detail shows the No live VM tag");
    assert.ok(view.getByRole("button", { name: "Reap session" }), "zombie detail offers Reap session");
    const buttonLabels = Array.from(view.container.querySelectorAll("button")).map((b) => b.textContent || "");
    assert.equal(buttonLabels.includes("Stop session"), true, "zombie detail offers Stop session for its non-terminal status");
    const zombieRail = mainEl.querySelector(".session-rail")!;
    assert.equal((zombieRail.textContent || "").includes("Recent events"), false, "rail no longer shows recent events");
    assert.equal(zombieRail.querySelector("#session-event-log"), null, "event log anchor left the rail");
    dom.fireEvent.click(view.getByRole("tab", { name: /Events/ }));
    await dom.flush(30);
    const zombieEventsPanel = mainEl.querySelector('#wb-panel-events')!;
    assert.ok(Array.from(zombieEventsPanel.querySelectorAll(".ev-badge")).some((el) => el.textContent === "tool+"), "Events tab shows the newest event badge");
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

    // Status filter menu: Archived -> Restore button sends /unarchive
    const envMenuItem = (text: string) =>
      Array.from(view.container.querySelectorAll(".filter-menu-item")).find((el) =>
        (el.textContent || "").includes(text),
      )!;
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    await dom.flush(10);
    assert.ok(envMenuItem("Archived"), "archived option renders in the status menu");
    dom.fireEvent.click(envMenuItem("Archived").querySelector("input")!);
    await dom.flush(30);
    assert.ok((mainEl.textContent || "").includes("archived-env"));
    dom.fireEvent.click(view.getByRole("button", { name: "Restore" }));
    await dom.flush(30);
    assert.equal(posts[1].url, "/api/environments/archived-env/unarchive");

    // Switch back to All and navigate to /environments/approved-env detail page
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    await dom.flush(10);
    dom.fireEvent.click(envMenuItem("All").querySelector("input")!);
    await dom.flush(30);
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
              repo: "shippopotamuslabs/enclave",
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

    // ENC-1119: sections render as two group cards, curated on top.
    const groupCards = Array.from(view.container.querySelectorAll(".env-group-card"));
    assert.equal(groupCards.length, 2, "two env group cards rendered");
    assert.ok((groupCards[0].textContent || "").includes("Curated defaults"), "top group card holds curated defaults");
    assert.ok((groupCards[1].textContent || "").includes("Your environments"), "bottom group card holds your environments");
    assert.ok(groupCards[0].querySelector(".env-card"), "curated env renders inside the top group card");
    assert.ok(groupCards[1].querySelector(".env-card"), "created env renders inside the bottom group card");

    // ENC-1119/ENC-1136: a bound repo shows with the GitHub icon leading
    // inside the labelled Repository field; unbound envs render the same
    // labelled field muted instead of omitting it.
    const repoMarks = Array.from(view.container.querySelectorAll(".env-card .env-repo"));
    assert.equal(repoMarks.length, 1, "exactly the repo-bound env carries a repo mark");
    assert.equal((repoMarks[0].textContent || "").trim(), "shippopotamuslabs/enclave", "repo slug rendered");
    assert.ok(repoMarks[0].querySelector("svg.env-repo-icon"), "GitHub icon leads the repo slug");
    assert.equal((repoMarks[0] as HTMLAnchorElement).getAttribute("href"), "https://github.com/shippopotamuslabs/enclave", "repo mark links to GitHub");
    const metaItems = Array.from(view.container.querySelectorAll(".env-card .env-meta-item")).map(
      (el) => (el.textContent || "").trim(),
    );
    assert.ok(metaItems.some((t) => t.startsWith("Provider: sprites")), "provider renders as a labelled field");
    assert.ok(metaItems.some((t) => t.startsWith("Published: v2 published")), "published env meta reads v2 published");
    assert.ok(metaItems.some((t) => t === "Published: unpublished"), "draft env meta reads unpublished");
    assert.ok(metaItems.some((t) => t.startsWith("Repository: shippopotamuslabs/enclave")), "bound repo sits in the Repository field");
    assert.ok(metaItems.filter((t) => t === "Repository: not bound").length >= 3, "unbound envs render Repository: not bound, never omitted");
    const createSubmit = view.container.querySelector('.env-create-form button[type="submit"]');
    assert.ok(createSubmit?.classList.contains("btn-primary"), "create form submit is the one primary button");
    assert.equal((createSubmit?.textContent || "").trim(), "Create environment", "create submit stays verb-led");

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

    // Draft / published status menu still filters first, then partitions.
    const pickEnvStatus = async (text: string) => {
      const statusBtn = view.getByRole("button", { name: "Filter by status" });
      if (statusBtn.getAttribute("aria-expanded") !== "true") {
        dom.fireEvent.click(statusBtn);
        await dom.flush(10);
      }
      const item = Array.from(view.container.querySelectorAll(".filter-menu-item")).find((el) =>
        (el.textContent || "").includes(text),
      )!;
      assert.ok(item, `status menu option ${text} renders`);
      dom.fireEvent.click(item.querySelector("input")!);
      await dom.flush(30);
    };
    await pickEnvStatus("Published");
    const filteredText = mainEl.textContent || "";
    assert.ok(filteredText.includes("Curated defaults"), "curated heading survives published filter");
    assert.equal(filteredText.includes("Your environments"), false, "empty Your section heading hidden after filtering");
    assert.equal(filteredText.includes("enclave"), false, "non-published envs filtered out");
    await pickEnvStatus("All");
    // The status menu stays open after a pick; close it before the Approve flow.
    dom.fireEvent.click(view.getByRole("button", { name: "Filter by status" }));
    await dom.flush(10);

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

    // ENC-1137: header Provider is a labelled field, the summary
    // Published version uses the shared display label, and every
    // truncated SHA carries an adjacent Copy for the full value.
    const headField = view.container.querySelector(".env-detail-head .env-detail-field");
    assert.ok(headField, "detail header renders a labelled Provider field");
    assert.equal((headField?.textContent || "").trim(), "Providersprites", "header Provider field reads Provider + value");
    const pubCard = Array.from(view.container.querySelectorAll(".kv-card")).find((c) =>
      (c.textContent || "").startsWith("Published version"),
    );
    assert.ok((pubCard?.textContent || "").includes("V2 published"), "summary Published version uses the display label");
    const copyShaButtons = Array.from(view.container.querySelectorAll("button")).filter(
      (b) => (b.textContent || "").trim() === "Copy SHA",
    );
    assert.ok(copyShaButtons.length >= 2, "script block and revision row each carry Copy SHA for the full SHA");
    assert.ok(
      view.container.querySelector('button[aria-label="Copy full SHA-256 for revision 1"]'),
      "revision row Copy SHA targets the full revision SHA",
    );
    // ScriptBlock names its Copy SHA from its label, so two ScriptBlocks
    // on one page (published and current) never share an accessible name.
    const scriptBlockCopy = Array.from(
      view.container.querySelectorAll(".env-script-block button"),
    ).filter((b) => (b.getAttribute("aria-label") || "").startsWith("Copy full SHA-256 for "));
    assert.ok(scriptBlockCopy.length >= 1, "script block Copy SHA carries its label in the accessible name");
    assert.ok(
      scriptBlockCopy.every((b) => (b.getAttribute("aria-label") || "").length > "Copy full SHA-256 for ".length),
      "script block Copy SHA accessible name names its script",
    );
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

    // 4. Session detail workbench header (ENC-1015): Sessions back link,
    // title, status pill, VM badge, and right actions in one row. The
    // labeled metadata that used to stack in the header now lives in the
    // rail Session details grid.
    dom.fireEvent.click(view.container.querySelector('a[href="/sessions/setup-fail-12345678"]')!);
    await dom.flush(30);

    const mainEl = view.container.querySelector("main")!;
    const headerEl = mainEl.querySelector(".wb-header")!;
    assert.ok(headerEl, "renders .wb-header");

    const backLink = headerEl.querySelector('a.wb-backlink[href="/"]')!;
    assert.ok(backLink, "header has the Sessions back link to /");
    assert.equal((backLink.textContent || "").trim(), "‹ Sessions");

    const titleEl = headerEl.querySelector(".wb-title")!;
    assert.ok(titleEl, "header shows the session title");
    assert.equal(titleEl.textContent, "cac-live-test", "title falls back to the project when unnamed");
    assert.equal(titleEl.getAttribute("title"), "setup-fail-12345678", "title carries the full session id");

    const headerText = headerEl.textContent || "";
    assert.ok(headerText.includes("failed"), "status pill shows the status");
    assert.ok(headerText.includes("Historical"), "VM badge shows Historical for a settled session");
    assert.ok(headerText.includes("Setup"), "setup kind tag shows in the header");
    assert.ok(view.getByRole("button", { name: /^Copy ID setup-f/ }), "Copy ID mono pill shows the short id");
    assert.ok(view.getByRole("button", { name: "Archive session" }), "terminal detail offers Archive session in the header");

    // Workbench layout: tabbed stage plus independently scrolling rail
    assert.ok(mainEl.querySelector(".session-workbench"), "renders the workbench frame");
    assert.ok(mainEl.querySelector(".wb-stage"), "renders the tabbed stage");
    assert.ok(mainEl.querySelector('[role="tablist"]'), "renders the tab bar");
    const railEl = mainEl.querySelector(".session-rail")!;
    assert.ok(railEl, "renders the detail rail");
    const railText = railEl.textContent || "";
    assert.ok(railText.includes("Todos"), "rail shows todos");
    assert.ok(railText.includes("Session details"), "rail shows session details");
    assert.ok(railText.includes("Vault secrets"), "rail shows vault secrets");
    assert.equal(railText.includes("Recent events"), false, "rail no longer shows recent events (ENC-1015 pass 3)");
    assert.equal(railEl.querySelector("#session-event-log"), null, "event log anchor left the rail");
    assert.ok(railText.includes("cac-live-test"), "details grid shows the project and environment");
    assert.ok(railText.includes("sprites"), "details grid shows the provider");
    assert.ok(railText.includes("Started"), "details grid shows the start time");
    assert.ok(railText.includes("Finished"), "details grid shows the finish time");
    assert.ok(railText.includes("10m"), "details grid shows runtime from created and failure timestamps");
    dom.fireEvent.click(view.getByRole("tab", { name: /Events/ }));
    await dom.flush(30);
    assert.ok(mainEl.querySelector("#session-event-log"), "event log anchor lives in the Events panel");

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
    assert.ok((sessionLink.textContent || "").includes("22222222"), "session link shows the short id");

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
    dom.fireEvent.click(markAll);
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
    assert.equal((markAll).disabled, true, "Mark all is disabled while the pending feed is unavailable");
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
    releaseRef.fn();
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
    totals: { sessions: 3, setupSessions: 0, verifyRuns: 0, lifetimeMs: 5_400_000, activeMs: 5_400_000, minutes: 90, activeMinutes: 90, costMicros: 2_500_000 },
    byProvider: [
      { provider: "sprites", sessions: 2, lifetimeMs: 3_600_000, activeMs: 3_600_000, costMicros: 1_500_000 },
      { provider: "local", sessions: 1, lifetimeMs: 1_800_000, activeMs: 1_800_000, costMicros: 0 },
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
    usage: { sessions: 4, minutes: 60, active_minutes: 60, cost_micros: 2500000, currency: "USD" },
    current: { sessions: 2, minutes: 30, active_minutes: 30, cost_micros: 1250000, currency: "USD" },
    usage_windows_identical: false,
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
        return {
          ok: true,
          json: async () => ({
            tenants: [tenantRow],
            period: { from: "2026-11-06T00:00:00.000Z", to: "2026-12-06T00:00:00.000Z" },
            currentPeriod: { from: "2026-12-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" },
            totalCurrent: { events: 120, payload_bytes: 1048576, sessions: 2, minutes: 30, active_minutes: 30, cost_micros: 1250000, currency: "USD" },
            budget_bytes: budgetBytes,
            rate_card: rateCard,
          }),
        };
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
            zombie_sessions_reaped: 2,
            recent_zombie_reaps: [
              { tenant_id: "tenant-alpha-12345", session_id: "eeeeeeee-1111-4222-8333-444444444444", sprite_name: "cac-sean-zombie", age_ms: 172800000, reaped_at: "2026-12-06T11:45:00Z" },
              { tenant_id: null, session_id: "ffffffff-1111-4222-8333-444444444444", sprite_name: null, age_ms: 90000000, reaped_at: "2026-12-06T11:40:00Z" },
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
    assert.equal(navAdmin.getAttribute("href"), "/admin");
    assert.equal(navAdmin.classList.contains("active"), true);
    assert.ok(view.container.querySelector("#mnav-admin"), "mobile Admin nav rendered");
    assert.equal(dom.win.document.title, "CAC: Admin");
    assert.deepEqual(sectionTitles(), ["Tenants & budgets", "Event Log Storage Budget", "Rate card rc-2026-01", "Vault & Secret Manager", "Dead-letter queue", "Reconciler"], "storage budget and rate card are their own cards (ENC-1153)");

    const mainText = view.container.querySelector("main")!.textContent || "";
    assert.ok(mainText.includes("tenant-alpha-12345"), "tenant name renders in full in the tenants table (ENC-1153)");
    assert.ok(view.container.querySelector(".tenants-table .tenant-name"), "tenant name carries the primary tenant-name style (ENC-1153)");
    assert.ok(view.container.querySelector('button[aria-label="Copy tenant ID tenant-alpha-12345"]'), "copy is an icon-only button beside the tenant name (ENC-1153)");
    assert.ok(mainText.includes("1 MB"), "payload bytes formatted");
    assert.equal(mainText.includes("Trailing 30 days"), false, "single current-period tenants table, no trailing table (ENC-1153)");
    assert.ok(mainText.includes("Current period: Dec 1, 2026 - Jan 1, 2027 (UTC)"), "current period heading states UTC dates (ENC-1140)");
    assert.equal(mainText.includes("(by settlement)"), false, "no settlement-basis trailing block (ENC-1153)");
    assert.ok(mainText.includes("Active minutes"), "minutes columns renamed to active minutes (ENC-1140)");
    assert.ok(mainText.includes("Active minutes = heartbeat-supported execution time. Suspended time is not counted."), "footer states active minutes and suspended time (ENC-1144)");
    assert.equal(mainText.includes("Estimated at rate card"), false, "rate-card estimate paragraph removed (ENC-1143)");
    assert.equal(mainText.includes("CAC estimate at the rate card."), false, "stale estimate sentence removed (ENC-1143)");
    assert.equal(mainText.includes("not the provider invoice"), false, "cost helper states the positive case alone (ENC-1140)");
    assert.ok(mainText.includes("Total"), "current-period table carries a Total row (ENC-1140)");
    assert.ok(mainText.includes("$1.25"), "current-period cost formatted from micros (ENC-1140)");
    assert.ok(mainText.includes("Event Log Storage Budget"), "storage budget card heading (ENC-1153)");
    assert.equal(mainText.split("No budget set").length - 1, 1, "No budget set appears once, in the tenant budget cell (ENC-1153)");
    const rateCardSection = view.container.querySelector(".rate-card-panel");
    assert.ok(rateCardSection, "rate card renders as its own card (ENC-1153)");
    const rateCardText = rateCardSection.textContent || "";
    assert.ok(rateCardText.includes("Provider") && rateCardText.includes("Rate"), "rate card is a Provider/Rate table (ENC-1153)");
    assert.ok(rateCardText.includes("sprites") && rateCardText.includes("$0.10/hr"), "sprites dollar rate per hour in its row (ENC-1153)");
    assert.ok(rateCardText.includes("local") && rateCardText.includes("$0.00/hr"), "local dollar rate per hour in its row (ENC-1153)");
    assert.equal(rateCardText.includes("·"), false, "no dot-separated run-on rate line (ENC-1153)");
    assert.equal(rateCardText.split("rc-2026-01").length - 1, 1, "rate card version appears once in its section (ENC-1144)");
    assert.ok(rateCardSection.querySelector(".rate-card-version-label.tenants-note"), "rate card version is a small muted label on the heading (ENC-1153)");
    assert.equal(mainText.includes("Micros per hour"), false, "raw micros-per-hour column dropped (ENC-1140)");
    assert.ok(mainText.includes("Caps stored event payload per tenant."), "budget helper states what the cap covers (ENC-1144)");
    assert.equal(view.container.querySelector("#admin-budget-tenant"), null, "global budget form carries no tenant selector");
    assert.ok(mainText.includes("One budget applies to every tenant."), "global budget scope helper copy present");
    assert.equal(mainText.includes("CAC_TENANT_EVENT_BUDGET_BYTES"), false, "rendered admin text carries no env var name (ENC-1143)");
    assert.equal(mainText.includes("cac.json"), false, "rendered admin text carries no config filename (ENC-1143)");
    assert.equal(mainText.toLowerCase().includes("restart"), false, "rendered admin text carries no restart wording (ENC-1143)");
    assert.ok(mainText.includes("Secret Manager is configured for project cac-prod."), "vault configured sentence");
    assert.ok(mainText.includes("session.started"), "DLQ panel renders the moved list type");
    assert.ok(mainText.includes("attempts 3"), "DLQ panel renders attempts");
    assert.ok(mainText.includes("example validation failure"), "DLQ panel renders the error");
    assert.ok(mainText.includes("cac-sean-aaa"), "reconciler reap name listed");
    assert.ok(mainText.includes("Zombie sessions reaped"), "zombie reap count row shown when fields present");
    const zombieRow = Array.from(view.container.querySelectorAll(".system-row")).find((el) =>
      (el.textContent || "").includes("Zombie sessions reaped"),
    );
    assert.ok(zombieRow, "zombie count row element present");
    assert.ok((zombieRow.textContent || "").includes("2"), "zombie count value rendered");
    assert.ok(mainText.includes("cac-sean-zombie"), "recent zombie reap sprite listed");
    assert.ok(mainText.includes("no sprite"), "zombie reap without a sprite says no sprite");
    assert.ok(mainText.includes("48h"), "zombie age humanized in hours");
    assert.ok(mainText.includes("2 candidates"), "reconciler candidates shown");
    assert.ok(view.container.querySelector('a[href="/sessions/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]'), "reap with a session links to it");

    const input = view.container.querySelector("#admin-budget-input") as HTMLInputElement;
    assert.ok(input, "budget input rendered");
    const budgetRow = input.closest(".admin-budget-row");
    assert.ok(budgetRow, "budget controls sit in the grouped admin-budget-row (ENC-1140)");
    assert.equal(budgetRow.classList.contains("hooks-head"), false, "budget row no longer uses hooks-head spacing (ENC-1140)");
    assert.ok(DASHBOARD_CSS.includes(".admin-budget-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px 12px; }"), "admin-budget-row rule exists (ENC-1140)");
    assert.ok(input.classList.contains("admin-budget-input"), "budget input carries the standard field class (ENC-1144)");
    assert.ok(DASHBOARD_CSS.includes(".admin-budget-input"), "standard field rule exists for the budget input (ENC-1144)");
    assert.ok(!DASHBOARD_CSS.includes(".rate-card-line { display: block; margin-top: 2px; font-size: 12px;"), "per-card cost sub-lines leave the 12px one-off size (ENC-1144)");
    assert.ok(DASHBOARD_CSS.includes(".tenants-note { color: var(--text-secondary); font-size: 13px; }"), "card prose uses the tenants-note class (ENC-1144)");
    assert.equal(DASHBOARD_CSS.includes(".tenants-panel .muted"), false, "no ancestor muted override on the tenants card (ENC-1144)");
    assert.ok(DASHBOARD_CSS.includes(".tenants-footer-note { max-width: 70ch;"), "footer note carries the 70ch measure (ENC-1144)");
    assert.ok(budgetRow.querySelector("#admin-budget-unit"), "unit select shares the budget form row (ENC-1144)");
    const storagePanel = view.container.querySelector(".storage-budget-panel");
    assert.ok(storagePanel, "storage budget renders as its own card below the tenants card (ENC-1153)");
    const tenantsPanelEl = view.container.querySelector(".tenants-panel");
    assert.ok(tenantsPanelEl && !tenantsPanelEl.contains(storagePanel), "storage budget card sits outside the Tenants & budgets card (ENC-1153)");
    assert.ok(storagePanel.querySelector(".storage-budget-table"), "storage budget card carries the per-tenant table (ENC-1153)");
    assert.equal(budgetRow.querySelector("#admin-budget-tenant"), null, "set-budget form row carries no tenant selector");
    assert.equal(budgetRow.querySelector("select#admin-budget-tenant"), null, "no tenant select inside the form row");
    const storageRow = storagePanel.querySelector(".storage-budget-table tbody tr");
    assert.ok(storageRow?.textContent?.includes("No budget set"), "unset budget shows in the tenant row Budget cell (ENC-1153)");
    assert.ok(Array.from(storageRow!.querySelectorAll("button")).some((b) => b.textContent === "Set budget"), "row action offers Set budget while no budget is set (ENC-1153)");
    assert.equal(byText("Clear budget"), undefined, "no Clear action while no budget is set");
    const unitSelect = view.container.querySelector("#admin-budget-unit") as HTMLSelectElement;
    assert.ok(unitSelect, "budget unit select rendered (ENC-1140)");
    assert.equal(unitSelect.value, "MB", "budget defaults to MB (ENC-1140)");
    dom.fireEvent.change(input, { target: { value: "1" } });
    dom.fireEvent.click(Array.from(budgetRow.querySelectorAll("button")).find((b) => b.textContent === "Set budget")!);
    await dom.flush(30);
    const afterAsk = view.container.querySelector("main")!.textContent || "";
    assert.ok(afterAsk.includes("Set the budget to 1 MB (1048576 bytes)?"), "set confirm prompt names human and byte values (ENC-1143)");
    assert.equal(afterAsk.includes("cac.json"), false, "set confirm carries no config filename (ENC-1143)");
    assert.equal(afterAsk.includes("CAC_TENANT_EVENT_BUDGET_BYTES"), false, "set confirm carries no env var name (ENC-1143)");
    assert.ok(view.container.querySelector(".tenants-confirm-slot .confirm-bar"), "confirm renders in the slot under the form row (ENC-1144)");
    assert.equal(budgetRow.querySelector(".confirm-bar"), null, "confirm stays out of the form row itself (ENC-1144)");
    assert.equal(budgetPosts.length, 0, "no POST before the confirm action");
    const tenantsGetsBeforeSet = tenantsGets;
    dom.fireEvent.click(view.container.querySelector(".tenants-confirm-slot .confirm-bar button")!);
    await dom.flush(30);
    assert.deepEqual(budgetPosts, [{ bytes: 1048576 }], "set posts the plain byte number");
    assert.ok((view.container.querySelector("#toast-host")!.textContent || "").includes("Per-tenant event budget set to 1 MB (1048576 bytes)."), "set success toast");
    assert.ok(tenantsGets > tenantsGetsBeforeSet, "tenants refetched after set");
    const afterSet = view.container.querySelector("main")!.textContent || "";
    assert.ok(afterSet.includes("1 MB"), "budget display updates after set");
    assert.ok((view.container.querySelector(".storage-budget-table tbody tr")?.textContent || "").includes("1 MB"), "tenant storage row shows the set budget (ENC-1153)");
    assert.ok(view.container.querySelector(".storage-budget-table .budget-bar-fill"), "used progress bar renders once a budget is set (ENC-1153)");
    assert.ok(byText("Clear budget"), "Clear action appears once a budget is set");

    dom.fireEvent.click(byText("Clear budget")!);
    await dom.flush(30);
    assert.ok((view.container.querySelector("main")!.textContent || "").includes("Clear the budget?"), "clear confirm prompt (ENC-1143)");
    dom.fireEvent.click(byText("Clear budget")!);
    await dom.flush(30);
    assert.deepEqual(budgetPosts, [{ bytes: 1048576 }, { bytes: null }], "clear posts null bytes");
    assert.ok((view.container.querySelector("#toast-host")!.textContent || "").includes("Per-tenant event budget cleared."), "clear success toast");
    assert.ok((view.container.querySelector(".storage-budget-table tbody tr")?.textContent || "").includes("No budget set"), "tenant row returns to No budget set after clear (ENC-1153)");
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
    assert.equal(text.includes("Zombie sessions reaped"), false, "zombie section absent when the daemon omits the fields");
  } finally {
    await dom.cleanup();
  }
});

async function renderAdminWithPayload(payload: unknown) {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/admin",
    fetchImpl: (url: string) => {
      if (url === "/api/admin/tenants") return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
      if (url === "/api/admin/vault-status") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ secret_manager_configured: false, project_id: null }) });
      }
      if (url === "/api/admin/reconciler") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ last_run_at: null, last_reaped: 0, inflight: false, candidates: 0, recent_reaps: [] }) });
      }
      if (url === "/api/system") return Promise.resolve({ ok: true, json: () => Promise.resolve({ dlq_count: 0, dlq: [] }) });
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    },
  });
  const view = dom.render(React.createElement(AdminPage));
  await dom.flush(30);
  return { dom, view };
}

const LEGACY_LABEL_TEXT = "Legacy (pre-metering, wall-clock, not billed)";
const FOOTER_SENTENCE =
  "Active minutes = heartbeat-supported execution time. Suspended time is not counted.";
const ACCOUNT_FOOTER_SENTENCE =
  "Active minutes = heartbeat-supported execution time. Suspended time is not counted.";

function fullUsage(over: Record<string, unknown> = {}) {
  return {
    sessions: 2,
    minutes: 90,
    active_minutes: 60,
    cost_micros: 2500000,
    currency: "USD",
    legacy_sessions: 0,
    legacy_minutes: 0,
    legacy_cost_micros: 0,
    by_rate_card: [
      { rate_card_version: "rc-2026-01", currency: "USD", sessions: 2, active_minutes: 60, cost_micros: 2500000 },
    ],
    window_basis: "started_at",
    ...over,
  };
}

void test("admin tenants (ENC-1153 golden with legacy data): metered-only table, total equals visible rows, storage rows with used bars", { timeout: 30_000 }, async () => {
  const alphaCurrent = fullUsage({
    legacy_sessions: 1,
    legacy_minutes: 18220.5,
    legacy_cost_micros: 4560000,
    by_rate_card: [
      { rate_card_version: "rc-2026-01", currency: "USD", sessions: 1, active_minutes: 60, cost_micros: 2500000 },
      { rate_card_version: "v0-unmetered", currency: "USD", sessions: 1, active_minutes: 45, cost_micros: 0 },
    ],
  });
  const alphaTrailing = fullUsage({
    sessions: 3,
    active_minutes: 90,
    cost_micros: 3000000,
    legacy_sessions: 1,
    legacy_minutes: 18220.5,
    legacy_cost_micros: 4560000,
    by_rate_card: [
      { rate_card_version: "rc-2026-01", currency: "USD", sessions: 3, active_minutes: 90, cost_micros: 3000000 },
    ],
    window_basis: "stopped_at",
  });
  const betaUsage = fullUsage({
    sessions: 1,
    minutes: 30,
    active_minutes: 30,
    cost_micros: 1250000,
    by_rate_card: [
      { rate_card_version: "rc-2026-01", currency: "USD", sessions: 1, active_minutes: 30, cost_micros: 1250000 },
    ],
  });
  const { dom, view } = await renderAdminWithPayload({
    tenants: [
      {
        tenant_id: "tenant-alpha-12345",
        events: 10,
        payload_bytes: 1048576,
        usage: alphaTrailing,
        current: alphaCurrent,
        usage_windows_identical: false,
        rate_card_version: "rc-panel-v9",
      },
      {
        tenant_id: "tenant-beta-67890",
        events: 5,
        payload_bytes: 2097152,
        usage: betaUsage,
        current: betaUsage,
        usage_windows_identical: true,
        rate_card_version: "rc-panel-v9",
      },
    ],
    period: { from: "2026-11-06T00:00:00.000Z", to: "2026-12-06T00:00:00.000Z" },
    currentPeriod: { from: "2026-12-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" },
    periodBasis: "stopped_at",
    currentPeriodBasis: "started_at",
    totalCurrent: {
      events: 15,
      payload_bytes: 3145728,
      sessions: 3,
      minutes: 120,
      active_minutes: 90,
      cost_micros: 3750000,
      legacy_sessions: 1,
      legacy_minutes: 18220.5,
      legacy_cost_micros: 4560000,
      currency: "USD",
    },
    budget_bytes: 10485760,
    rate_card: { version: "rc-panel-v9", currency: "USD", providers: [] },
  });
  try {
    const text = view.container.textContent || "";
    assert.equal(text.includes("Legacy"), false, "no Legacy label anywhere on the Admin page (ENC-1153)");
    assert.equal(text.toLowerCase().includes("legacy"), false, "no legacy wording anywhere on the Admin page (ENC-1153)");
    assert.equal(view.container.querySelectorAll("tr.legacy-row").length, 0, "no legacy rows rendered (ENC-1153)");
    assert.equal(text.includes("Trailing 30 days"), false, "one tenants table, no trailing table (ENC-1153)");

    const tenantsPanel = view.container.querySelector(".tenants-panel");
    assert.ok(tenantsPanel, "tenants card present");
    const currentTable = tenantsPanel.querySelector(".tenants-table");
    assert.ok(currentTable, "single metered tenants table inside the card");
    assert.equal(tenantsPanel.querySelectorAll("table").length, 1, "exactly one table inside the Tenants & budgets card (ENC-1153)");
    const headers = Array.from(currentTable.querySelectorAll("thead th")).map((el) => el.textContent || "");
    assert.deepEqual(headers, ["Tenant", "Events", "Payload bytes", "Sessions", "Active minutes", "Est. cost"], "AWS-style tenants table headers (ENC-1153)");
    assert.ok(currentTable.textContent?.includes("tenant-alpha-12345"), "alpha row shows the full tenant name");
    assert.ok(currentTable.textContent?.includes("tenant-beta-67890"), "beta row shows the full tenant name");
    assert.equal(currentTable.querySelectorAll("tbody tr").length, 2, "one row per metered tenant");
    assert.equal(currentTable.textContent?.includes("v0-unmetered"), false, "per-card cost sub-lines leave the clean table (ENC-1153)");

    const totalRow = currentTable.querySelector("tfoot tr");
    assert.ok(totalRow, "total row present in the tenants table footer");
    const totalText = totalRow.textContent || "";
    assert.ok(totalText.includes("15"), "total events equal the sum of visible rows (10 + 5)");
    assert.ok(totalText.includes("3 MB"), "total payload equals the sum of visible rows (1 MB + 2 MB)");
    assert.ok(totalText.includes("90 min"), "total active minutes equal the sum of visible rows (60 + 30)");
    assert.ok(totalText.includes("$3.75"), "total cost equals the sum of visible rows ($2.50 + $1.25)");
    assert.equal(totalText.includes("$4.56"), false, "hidden pre-metering cost stays out of the total");
    assert.equal(totalText.includes("18,220") || totalText.includes("18220.5"), false, "hidden pre-metering minutes stay out of the total");

    assert.equal(text.split(FOOTER_SENTENCE).length - 1, 1, "exactly one footer sentence under the table");
    assert.equal(text.includes("CAC_TENANT_EVENT_BUDGET_BYTES"), false, "no env var name on the admin page");
    assert.equal(text.includes("cac.json"), false, "no config filename on the admin page");
    assert.equal(text.toLowerCase().includes("restart"), false, "no restart wording on the admin page");

    const storagePanel = view.container.querySelector(".storage-budget-panel");
    assert.ok(storagePanel, "storage budget is its own card (ENC-1153)");
    assert.ok(tenantsPanel.contains(storagePanel) === false, "storage card sits outside the Tenants & budgets card (ENC-1153)");
    const storageHeaders = Array.from(storagePanel.querySelectorAll(".storage-budget-table thead th")).map((el) => el.textContent || "");
    assert.deepEqual(storageHeaders, ["Tenant", "Stored payload", "Budget", "Used", "Action"], "per-tenant storage budget table headers (ENC-1153)");
    const storageRows = Array.from(storagePanel.querySelectorAll(".storage-budget-table tbody tr"));
    assert.equal(storageRows.length, 2, "one storage row per tenant");
    assert.ok((storageRows[0].textContent || "").includes("10 MB"), "alpha storage row shows the budget");
    assert.ok((storageRows[0].textContent || "").includes("10%"), "alpha used percent is stored over budget (1 MB of 10 MB)");
    assert.ok((storageRows[1].textContent || "").includes("20%"), "beta used percent is stored over budget (2 MB of 10 MB)");
    assert.equal(storagePanel.querySelectorAll(".budget-bar-fill").length, 2, "used progress bars render per tenant when a budget is set");
    for (const row of storageRows) {
      assert.ok(Array.from(row.querySelectorAll("button")).some((b) => b.textContent === "Edit"), "row action offers Edit while a budget is set");
    }
    assert.equal(view.container.querySelector("#admin-budget-tenant"), null, "set-budget form carries no tenant selector");
    assert.ok((storagePanel.textContent || "").includes("One budget applies to every tenant."), "global budget scope helper copy present in the storage card");
    const budgetInputEl = storagePanel.querySelector("#admin-budget-input") as HTMLInputElement;
    assert.ok(budgetInputEl, "budget input rendered in the storage card");
    const betaEdit = Array.from(storageRows[1].querySelectorAll("button")).find((b) => b.textContent === "Edit")!;
    dom.fireEvent.click(betaEdit);
    await dom.flush(30);
    assert.equal(view.container.ownerDocument?.activeElement, budgetInputEl, "row Edit focuses the budget input");
  } finally {
    await dom.cleanup();
  }
});

void test("admin tenants (ENC-1153 golden without legacy data): metered-only table renders, unset budget shows once per row", { timeout: 30_000 }, async () => {
  const usage = fullUsage();
  const { dom, view } = await renderAdminWithPayload({
    tenants: [
      {
        tenant_id: "tenant-gamma-13579",
        events: 3,
        payload_bytes: 524288,
        usage,
        current: usage,
        usage_windows_identical: true,
        rate_card_version: "rc-panel-v9",
      },
    ],
    period: { from: "2026-11-06T00:00:00.000Z", to: "2026-12-06T00:00:00.000Z" },
    currentPeriod: { from: "2026-12-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" },
    totalCurrent: {
      events: 3,
      payload_bytes: 524288,
      sessions: 2,
      minutes: 90,
      active_minutes: 60,
      cost_micros: 2500000,
      legacy_sessions: 0,
      legacy_minutes: 0,
      legacy_cost_micros: 0,
      currency: "USD",
    },
    budget_bytes: null,
    rate_card: { version: "rc-panel-v9", currency: "USD", providers: [] },
  });
  try {
    const text = view.container.textContent || "";
    assert.equal(text.includes("Legacy"), false, "no Legacy label without legacy records either (ENC-1153)");
    assert.equal(text.toLowerCase().includes("legacy"), false, "no legacy wording rendered (ENC-1153)");
    assert.equal(view.container.querySelectorAll("tr.legacy-row").length, 0, "no legacy rows rendered");
    assert.equal(text.includes("Trailing 30 days (by settlement)"), false, "single tenants table (ENC-1153)");
    assert.ok(text.includes("tenant-gamma-13579"), "tenants table renders the full tenant name");
    assert.ok(text.includes("$2.50"), "metered cost unchanged");
    assert.equal(text.split(FOOTER_SENTENCE).length - 1, 1, "one footer sentence still renders");
    const storagePanel = view.container.querySelector(".storage-budget-panel");
    assert.ok(storagePanel, "storage budget card renders with no budget set");
    assert.equal((storagePanel.textContent || "").split("No budget set").length - 1, 1, "No budget set appears once for the one tenant row");
    const storageRow = storagePanel.querySelector(".storage-budget-table tbody tr");
    assert.ok(storageRow?.textContent?.includes("-"), "used cell shows a muted dash while no budget is set");
    assert.ok(Array.from(storageRow!.querySelectorAll("button")).some((b) => b.textContent === "Set budget"), "row action offers Set budget while no budget is set");
    assert.equal(view.container.querySelector(".rate-card-panel"), null, "no rate card card without providers");
  } finally {
    await dom.cleanup();
  }
});


void test("admin tenants: mixed-currency totalCurrent renders unavailable in the footer", { timeout: 30_000 }, async () => {
  const alphaUsage = fullUsage({ currency: "USD", cost_micros: 2500000 });
  const betaUsage = fullUsage({ currency: "EUR", sessions: 1, active_minutes: 30, cost_micros: 1250000 });
  const { dom, view } = await renderAdminWithPayload({
    tenants: [
      {
        tenant_id: "tenant-alpha-12345",
        events: 10,
        payload_bytes: 1048576,
        usage: alphaUsage,
        current: alphaUsage,
        usage_windows_identical: true,
        rate_card_version: "rc-panel-v9",
      },
      {
        tenant_id: "tenant-beta-67890",
        events: 5,
        payload_bytes: 2097152,
        usage: betaUsage,
        current: betaUsage,
        usage_windows_identical: true,
        rate_card_version: "rc-panel-v9",
      },
    ],
    period: { from: "2026-11-06T00:00:00.000Z", to: "2026-12-06T00:00:00.000Z" },
    currentPeriod: { from: "2026-12-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" },
    totalCurrent: {
      events: 15,
      payload_bytes: 3145728,
      sessions: 3,
      minutes: null,
      active_minutes: null,
      cost_micros: null,
      legacy_sessions: 0,
      legacy_minutes: null,
      legacy_cost_micros: null,
      currency: null,
    },
    budget_bytes: null,
    rate_card: { version: "rc-panel-v9", currency: "USD", providers: [] },
  });
  try {
    const tenantsPanel = view.container.querySelector(".tenants-panel");
    assert.ok(tenantsPanel, "tenants card present");
    const totalRow = tenantsPanel.querySelector(".tenants-table tfoot tr");
    assert.ok(totalRow, "total row present");
    const totalText = totalRow.textContent || "";
    assert.ok(totalText.includes("15"), "footer events come from totalCurrent");
    assert.ok(totalText.includes("3 MB"), "footer payload comes from totalCurrent");
    assert.ok(totalText.includes("unavailable"), "footer active minutes render unavailable on currency disagreement");
    assert.equal(totalText.split("unavailable").length - 1, 2, "footer active minutes and cost both render unavailable");
    assert.equal(totalText.includes("$3.75"), false, "footer carries no summed cost labeled with a tenant currency");
    assert.equal(totalText.includes("EUR 3.75"), false, "footer carries no summed cost labeled with a tenant currency");
    assert.equal(totalText.includes("$"), false, "footer cost carries no currency symbol");
  } finally {
    await dom.cleanup();
  }
});

void test("admin tenants: budget set from an existing budget reseeds to the new value and clear stays cleared", { timeout: 30_000 }, async () => {
  let budgetBytes: number | null = 10485760;
  const usage = fullUsage();
  const payload = () => ({
    tenants: [
      {
        tenant_id: "tenant-alpha-12345",
        events: 10,
        payload_bytes: 1048576,
        usage,
        current: usage,
        usage_windows_identical: true,
        rate_card_version: "rc-panel-v9",
      },
    ],
    period: { from: "2026-11-06T00:00:00.000Z", to: "2026-12-06T00:00:00.000Z" },
    currentPeriod: { from: "2026-12-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" },
    totalCurrent: {
      events: 10,
      payload_bytes: 1048576,
      sessions: 2,
      minutes: 90,
      active_minutes: 60,
      cost_micros: 2500000,
      legacy_sessions: 0,
      legacy_minutes: 0,
      legacy_cost_micros: 0,
      currency: "USD",
    },
    budget_bytes: budgetBytes,
    rate_card: { version: "rc-panel-v9", currency: "USD", providers: [] },
  });
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/admin",
    fetchImpl: (url: string, init?: RequestInit) => {
      if (url === "/api/admin/tenants") return Promise.resolve({ ok: true, json: () => Promise.resolve(payload()) });
      if (url === "/api/admin/budget" && init?.method === "POST") {
        const rawBody = typeof init.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as { bytes: number | null };
        budgetBytes = body.bytes;
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, budget_bytes: budgetBytes }) });
      }
      if (url === "/api/admin/vault-status") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ secret_manager_configured: false, project_id: null }) });
      }
      if (url === "/api/admin/reconciler") {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ last_run_at: null, last_reaped: 0, inflight: false, candidates: 0, recent_reaps: [] }) });
      }
      if (url === "/api/system") return Promise.resolve({ ok: true, json: () => Promise.resolve({ dlq_count: 0, dlq: [] }) });
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    },
  });
  try {
    const view = dom.render(React.createElement(AdminPage));
    await dom.flush(30);
    const input = view.container.querySelector("#admin-budget-input") as HTMLInputElement;
    assert.ok(input, "budget input rendered");
    assert.equal(input.value, "10", "budget input seeds from the existing 10 MB budget");
    const byText = (label: string) =>
      Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === label);

    dom.fireEvent.change(input, { target: { value: "20" } });
    dom.fireEvent.click(byText("Set budget")!);
    await dom.flush(30);
    dom.fireEvent.click(view.container.querySelector(".tenants-confirm-slot .confirm-bar button")!);
    await dom.flush(50);
    assert.equal(budgetBytes, 20971520, "set posts the new byte value");
    assert.equal(input.value, "20", "budget input shows the new budget after set and refetch");

    dom.fireEvent.click(byText("Clear budget")!);
    await dom.flush(30);
    dom.fireEvent.click(byText("Clear budget")!);
    await dom.flush(50);
    assert.equal(budgetBytes, null, "clear posts null bytes");
    assert.equal(input.value, "", "budget input stays empty after clear and refetch");
  } finally {
    await dom.cleanup();
  }
});

void test("admin tenants (ENC-1153): separate tenants, storage budget, and rate card cards", { timeout: 30_000 }, async () => {
  const usage = fullUsage();
  const { dom, view } = await renderAdminWithPayload({
    tenants: [
      {
        tenant_id: "tenant-epsilon-24680",
        events: 3,
        payload_bytes: 524288,
        usage,
        current: usage,
        usage_windows_identical: true,
        rate_card_version: "rc-2026-01",
      },
    ],
    period: { from: "2026-11-06T00:00:00.000Z", to: "2026-12-06T00:00:00.000Z" },
    currentPeriod: { from: "2026-12-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" },
    totalCurrent: {
      events: 3,
      payload_bytes: 524288,
      sessions: 2,
      minutes: 90,
      active_minutes: 60,
      cost_micros: 2500000,
      legacy_sessions: 0,
      legacy_minutes: 0,
      legacy_cost_micros: 0,
      currency: "USD",
    },
    budget_bytes: 10485760,
    rate_card: {
      version: "rc-2026-01",
      currency: "USD",
      providers: [
        { provider: "sprites", micros_per_hour: 100000 },
        { provider: "local", micros_per_hour: 0 },
        { provider: "fly-machines", micros_per_hour: 0 },
      ],
    },
  });
  try {
    const text = view.container.textContent || "";
    const panel = view.container.querySelector(".tenants-panel");
    assert.ok(panel, "tenants panel carries the scoped card class");
    assert.equal(panel.querySelectorAll(".tenants-divider").length, 0, "no section dividers inside the single-table card (ENC-1153)");
    assert.equal(panel.querySelector(".storage-budget-panel"), null, "storage budget is not a section inside the tenants card (ENC-1153)");
    assert.equal(panel.querySelector(".rate-card-panel"), null, "rate card is not a section inside the tenants card (ENC-1153)");
    assert.ok(
      Array.from(panel.querySelectorAll(".system-table")).every((table) => table.parentElement?.classList.contains("table-wrap")),
      "tenants table is wrapped for narrow scrolling",
    );
    const h2s = Array.from(view.container.querySelectorAll("section > h2")).map((el) => el.textContent || "");
    assert.ok(h2s.includes("Tenants & budgets"), "tenants card heading");
    assert.ok(h2s.includes("Event Log Storage Budget"), "storage budget card heading (ENC-1153)");
    assert.ok(h2s.some((h) => h.startsWith("Rate card")), "rate card card heading (ENC-1153)");

    const footer = panel.querySelector(".tenants-footer-note");
    assert.ok(footer, "footer note rendered under the tenants table");
    assert.equal((footer.textContent || "").trim(), FOOTER_SENTENCE, "footer carries the ticket metering line verbatim");

    const ratePanel = view.container.querySelector(".rate-card-panel");
    assert.ok(ratePanel, "rate card renders as its own card (ENC-1153)");
    const rateHeaders = Array.from(ratePanel.querySelectorAll(".rate-card-table thead th")).map((el) => el.textContent || "");
    assert.deepEqual(rateHeaders, ["Provider", "Rate"], "rate card is a two-column Provider/Rate table (ENC-1153)");
    const rateRows = Array.from(ratePanel.querySelectorAll(".rate-card-table tbody tr"));
    assert.equal(rateRows.length, 3, "one rate row per provider");
    assert.ok((rateRows[0].textContent || "").includes("sprites") && (rateRows[0].textContent || "").includes("$0.10/hr"), "sprites rate row (ENC-1153)");
    assert.ok((rateRows[1].textContent || "").includes("local") && (rateRows[1].textContent || "").includes("$0.00/hr"), "local rate row (ENC-1153)");
    assert.equal((ratePanel.querySelector(".rate-card-table")?.textContent || "").includes("rc-2026-01"), false, "rate version stays out of the rate table");
    assert.ok(ratePanel.querySelector("h2 .rate-card-version-label"), "rate version is a small muted label on the heading (ENC-1153)");
    assert.equal((ratePanel.textContent || "").split("rc-2026-01").length - 1, 1, "version appears once in the rate card (ENC-1153)");

    const storagePanel = view.container.querySelector(".storage-budget-panel");
    assert.ok(storagePanel, "storage budget renders as its own card (ENC-1153)");
    const storageRow = storagePanel.querySelector(".storage-budget-table tbody tr");
    assert.ok(storageRow, "per-tenant storage row rendered");
    assert.ok((storageRow.textContent || "").includes("10 MB"), "storage row budget value (ENC-1153)");
    assert.ok((storageRow.textContent || "").includes("5%"), "storage row used percent (512 KB of 10 MB) (ENC-1153)");
    assert.ok(Array.from(storageRow.querySelectorAll("button")).some((b) => b.textContent === "Edit"), "storage row action offers Edit (ENC-1153)");
    assert.ok(text.includes("Caps stored event payload per tenant."), "plain budget helper as a footnote");

    const input = storagePanel.querySelector("#admin-budget-input") as HTMLInputElement;
    assert.ok(input, "budget input rendered in the storage card");
    assert.ok(input.classList.contains("admin-budget-input"), "budget input uses the standard field class");
    const budgetRow = input.closest(".admin-budget-row");
    assert.ok(budgetRow, "budget input sits in the form row");
    assert.ok(budgetRow.querySelector("#admin-budget-unit"), "unit select shares the form row");
    assert.equal(budgetRow.querySelector("#admin-budget-tenant"), null, "form row carries no tenant selector");
    assert.ok((storagePanel.textContent || "").includes("One budget applies to every tenant."), "global budget scope helper copy present");
    assert.ok(Array.from(budgetRow.querySelectorAll("button")).some((b) => b.textContent === "Set budget"), "Set budget button shares the form row");
    assert.ok(storagePanel.querySelector(".tenants-confirm-slot"), "confirm slot sits under the form row");

    assert.ok(DASHBOARD_CSS.includes("width: 10ch;"), "budget input width token");
    assert.ok(DASHBOARD_CSS.includes(".tenant-name { color: var(--text-primary);"), "tenant names use the primary text token (ENC-1153)");
    assert.ok(DASHBOARD_CSS.includes(".budget-bar-fill"), "used progress bar style exists (ENC-1153)");
    assert.equal(DASHBOARD_CSS.includes(".legacy-row"), false, "legacy row styles removed with the display (ENC-1153)");
    assert.equal(DASHBOARD_CSS.includes(".rate-card-line"), false, "run-on rate line styles removed (ENC-1153)");
    assert.ok(DASHBOARD_CSS.includes(".tenants-note { color: var(--text-secondary); font-size: 13px; }"), "card prose uses the tenants-note class");
    assert.ok(DASHBOARD_CSS.includes(".tenants-footer-note { max-width: 70ch;"), "footer note carries the 70ch measure");
    assert.equal(text.includes("CAC_TENANT_EVENT_BUDGET_BYTES"), false, "no env var name on the card");
    assert.equal(text.includes("cac.json"), false, "no config filename on the card");
    assert.equal(text.toLowerCase().includes("restart"), false, "no restart wording on the card");
  } finally {
    await dom.cleanup();
  }
});

void test("admin tenants (ENC-1153 single table): old payload without usage_windows_identical renders the one tenants table", { timeout: 30_000 }, async () => {
  const usage = fullUsage();
  const { dom, view } = await renderAdminWithPayload({
    tenants: [
      {
        tenant_id: "tenant-delta-24680",
        events: 3,
        payload_bytes: 524288,
        usage,
        current: { ...usage, sessions: 1, active_minutes: 30, cost_micros: 1250000 },
        rate_card_version: "rc-panel-v9",
      },
    ],
    period: { from: "2026-11-06T00:00:00.000Z", to: "2026-12-06T00:00:00.000Z" },
    currentPeriod: { from: "2026-12-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" },
    totalCurrent: {
      events: 3,
      payload_bytes: 524288,
      sessions: 1,
      minutes: 45,
      active_minutes: 30,
      cost_micros: 1250000,
      legacy_sessions: 0,
      legacy_minutes: 0,
      legacy_cost_micros: 0,
      currency: "USD",
    },
    budget_bytes: null,
    rate_card: { version: "rc-panel-v9", currency: "USD", providers: [] },
  });
  try {
    const text = view.container.textContent || "";
    assert.equal(text.includes("Trailing 30 days (by settlement)"), false, "no trailing table regardless of the windows flag (ENC-1153)");
    assert.equal(view.container.querySelectorAll(".tenants-panel table").length, 1, "exactly one tenants table renders");
    assert.ok(text.includes("tenant-delta…") === false && text.includes("tenant-delta-24680"), "current table renders the full tenant name (ENC-1153)");
  } finally {
    await dom.cleanup();
  }
});

void test("account usage footer matches the metered-only display (ENC-1153)", { timeout: 30_000 }, async () => {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/account",
    fetchImpl: (url: string) => {
      if (url.startsWith("/api/usage?")) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            tenantId: "tenant-a",
            period: { from: "2026-11-06T00:00:00.000Z", to: "2026-12-06T00:00:00.000Z" },
            rateCardVersion: "rc-2026-01",
            currency: "USD",
            totals: { sessions: 2, setupSessions: 0, verifyRuns: 0, lifetimeMs: 5400000, activeMs: 3600000, minutes: 90, activeMinutes: 60, costMicros: 2500000 },
            legacy: { sessions: 1, setupSessions: 0, verifyRuns: 0, lifetimeMs: 3600000, minutes: 60, costMicros: 1000000 },
            byProvider: [{ provider: "sprites", sessions: 2, lifetimeMs: 5400000, activeMs: 3600000, costMicros: 2500000 }],
            byRateCard: [],
            windowBasis: "started_at",
          }),
        });
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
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
    assert.ok(text.includes(ACCOUNT_FOOTER_SENTENCE), "account footer states the active-minutes line (ENC-1153)");
    assert.equal(text.includes("count wall-clock time"), false, "stale wall-clock-inside-active wording removed");
    assert.equal(text.includes("$2.50") && text.includes("Total"), true, "metered totals render without legacy cost folded in");
    assert.equal(view.container.querySelector("tr.legacy-row"), null, "no legacy row on the account usage table (ENC-1153)");
    assert.equal(text.includes(LEGACY_LABEL_TEXT), false, "no legacy label on the account page (ENC-1153)");
    assert.equal(text.toLowerCase().includes("legacy"), false, "no legacy wording on the account page (ENC-1153)");
    assert.equal(text.includes("No usage in this period yet."), false, "metered usage present so the empty line stays hidden");
  } finally {
    await dom.cleanup();
  }
});

async function renderAccountUsage(usagePayload: unknown) {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/account",
    fetchImpl: (url: string) => {
      if (url.startsWith("/api/usage?")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(usagePayload) });
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    },
  });
  const view = dom.render(
    React.createElement(AccountPage, {
      account: { tenantId: "tenant-a", kind: "tenant", entitlement: "entitled", managementApiVersion: 1 },
      accountResolved: true,
    }),
  );
  await dom.flush(30);
  return { dom, view };
}

function accountUsagePayload(over: Record<string, unknown> = {}) {
  return {
    tenantId: "tenant-a",
    period: { from: "2026-11-06T00:00:00.000Z", to: "2026-12-06T00:00:00.000Z" },
    rateCardVersion: "rc-2026-01",
    currency: "USD",
    totals: { sessions: 0, setupSessions: 0, verifyRuns: 0, lifetimeMs: 0, activeMs: 0, minutes: 0, activeMinutes: 0, costMicros: 0 },
    legacy: { sessions: 0, setupSessions: 0, verifyRuns: 0, lifetimeMs: 0, minutes: 0, costMicros: 0 },
    byProvider: [],
    byRateCard: [],
    windowBasis: "started_at",
    ...over,
  };
}

void test("account usage (ENC-1153 legacy only): metered-only display shows the empty line", { timeout: 30_000 }, async () => {
  const { dom, view } = await renderAccountUsage(
    accountUsagePayload({
      legacy: { sessions: 2, setupSessions: 0, verifyRuns: 0, lifetimeMs: 5400000, minutes: 90, costMicros: 1500000 },
    }),
  );
  try {
    const text = view.container.textContent || "";
    assert.equal(view.container.querySelector("tr.legacy-row"), null, "no legacy row for a legacy-only tenant (ENC-1153)");
    assert.equal(text.includes(LEGACY_LABEL_TEXT), false, "no legacy label rendered (ENC-1153)");
    assert.equal(text.toLowerCase().includes("legacy"), false, "no legacy wording rendered (ENC-1153)");
    assert.ok(text.includes("No usage in this period yet."), "metered-only display reads empty with no metered usage (ENC-1153)");
    assert.ok(text.includes(ACCOUNT_FOOTER_SENTENCE), "footer sentence still renders");
  } finally {
    await dom.cleanup();
  }
});

void test("account usage (ENC-1153 both empty): empty metered usage shows the empty line and no legacy row", { timeout: 30_000 }, async () => {
  const { dom, view } = await renderAccountUsage(accountUsagePayload());
  try {
    const text = view.container.textContent || "";
    assert.ok(text.includes("No usage in this period yet."), "both-empty tenant sees the empty line");
    assert.equal(view.container.querySelector("tr.legacy-row"), null, "no legacy row (ENC-1153)");
    assert.equal(text.includes(LEGACY_LABEL_TEXT), false, "no legacy label (ENC-1153)");
    assert.ok(text.includes(ACCOUNT_FOOTER_SENTENCE), "footer sentence still renders");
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
  assert.ok(DASHBOARD_CSS.includes(".sidebar #sidebar-sessions-expand { display: none; }"), "collapsed Sessions expand button hidden in the 760px rail where it cannot expand anything");
  assert.equal(DASHBOARD_CSS.includes(".sidebar-section-caption { flex-shrink: 0; }"), false, "redundant standalone caption flex-shrink rule removed (main caption rule already sets it)");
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
  assert.equal(DASHBOARD_CSS.includes("sidebar-all-sessions"), false, "indented smaller Dashboard row styles removed; Dashboard uses sidebar-group (ENC-1138)");
  assert.ok(
    DASHBOARD_CSS.includes('.sidebar[data-collapsed="true"] .sidebar-head { flex-direction: column; align-items: center; gap: 10px;'),
    "collapsed head stacks brand and toggle in a centered column with a real gap (ENC-1138)",
  );
  assert.ok(
    DASHBOARD_CSS.includes('.sidebar[data-collapsed="true"] .live { justify-content: center; gap: 0; padding: 4px 6px; }'),
    "collapsed live pill centers the dot without the sr-only text affecting layout (ENC-1138)",
  );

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
    assert.equal(navSessionsEl.classList.contains("sidebar-group"), true, "Dashboard is a top-level sidebar-group row (ENC-1138)");
    assert.equal(navSessionsEl.classList.contains("sidebar-all-sessions"), false, "Dashboard no longer uses the indented smaller row (ENC-1138)");
    assert.equal(navSessionsEl.getAttribute("aria-label"), "Dashboard", "Dashboard keeps its accessible name (ENC-1138)");
    assert.equal(navSessionsEl.getAttribute("title"), "Dashboard", "Dashboard carries its tooltip (ENC-1138)");
    assert.equal(navSessionsEl.classList.contains("active"), true, "Dashboard fills on the sessions route (ENC-1138)");
    assert.equal(caption().classList.contains("active"), false, "Sessions caption stays unfilled on the sessions route (ENC-1138)");
    {
      const nav = view.container.querySelector("#sidebar-nav")!;
      const order = Array.from(nav.querySelectorAll("#qj-open, #nav-envs, .sidebar-section-caption, #nav-sessions, .sidebar-tree")).map(
        (el) => el.id || el.getAttribute("data-section") || "tree",
      );
      assert.deepEqual(order, ["qj-open", "nav-envs", "sessions", "nav-sessions", "tree"], "expanded order is Search, Environments, Sessions, Dashboard, tree (ENC-1138)");
    }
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
    assert.equal(view.container.querySelector("#nav-sessions"), null, "Dashboard row is absent when Sessions section is collapsed (ENC-1138 followup)");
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
    assert.ok(view.container.querySelector("#nav-sessions"), "Dashboard row is present on expand");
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
    assert.equal(view.container.querySelector("#nav-sessions"), null, "Dashboard row stays hidden while manually collapsed on the sessions route (ENC-1138 followup)");
    dom.fireEvent.click(caption().querySelector(".sidebar-label-text")!);
    await dom.flush(15);
    assert.equal(caption().getAttribute("aria-expanded"), "true", "caption click expands on the sessions route");
    assert.ok(view.container.querySelector("#nav-sessions"), "Dashboard row returns on toggle expand (ENC-1138 followup)");
    assert.ok(view.container.querySelector(".sidebar-tree"), "tree returns on toggle");
  } finally {
    await dom.cleanup();
  }
});

void test("collapsed sidebar keeps Sessions and Settings reachable with names and tooltips (ENC-1138)", { timeout: 30_000 }, async () => {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?"))) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([]) });
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    },
  });
  try {
    let toggles = 0;
    const baseProps = {
      route: { page: "sessions" as const, sessionId: null },
      accountKind: "operator" as const,
      badges: { sessionsWaiting: 1, envsPending: 0, systemDlq: 0 },
      themePref: "auto" as const,
      onCycleTheme: () => {},
      onOpenQuickJump: () => {},
      liveState: "on" as const,
      liveText: "Live",
      hashMode: false,
      collapsed: true,
      onToggleCollapsed: () => {
        toggles += 1;
      },
      refreshTick: 0,
    };
    const view = dom.render(React.createElement(Sidebar, baseProps));
    await dom.flush(20);

    assert.equal(view.container.querySelector(".sidebar-section-caption"), null, "rail renders no caption button");
    const sessionsBtn = view.container.querySelector("#sidebar-sessions-expand")!;
    assert.ok(sessionsBtn, "rail renders a collapsed-only Sessions row");
    assert.equal(sessionsBtn.tagName, "BUTTON", "collapsed Sessions row is a button that expands the sidebar");
    assert.equal(sessionsBtn.classList.contains("sidebar-group"), true, "collapsed Sessions row uses sidebar-group so its icon displays");
    assert.ok(sessionsBtn.querySelector("svg.sidebar-icon"), "collapsed Sessions row carries the SendIcon");
    assert.equal(sessionsBtn.getAttribute("aria-label"), "Sessions", "collapsed Sessions row has an accessible name");
    assert.equal(sessionsBtn.getAttribute("title"), "Sessions", "collapsed Sessions row has a tooltip");
    dom.fireEvent.click(sessionsBtn);
    await dom.flush(15);
    assert.equal(toggles, 1, "clicking collapsed Sessions expands the sidebar");

    assert.equal(view.container.querySelector("#nav-envs")!.getAttribute("title"), "Environments", "collapsed Environments keeps its tooltip");
    assert.equal(view.container.querySelector("#qj-open")!.getAttribute("title"), "Quick jump (Ctrl+K)", "collapsed Search keeps its tooltip");
    const railDashboard = view.container.querySelector("#nav-sessions")!;
    assert.equal(railDashboard.getAttribute("href"), "/", "collapsed Dashboard links home");
    assert.equal(railDashboard.getAttribute("aria-label"), "Dashboard", "collapsed Dashboard keeps its accessible name");
    assert.equal(railDashboard.getAttribute("title"), "Dashboard", "collapsed Dashboard keeps its tooltip");
    assert.equal((view.container.querySelector("#nav-badge-sessions") as HTMLElement).textContent, "1", "collapsed Dashboard keeps the waiting badge");

    const settingsBtn = view.container.querySelector("#nav-settings")!;
    assert.equal(settingsBtn.getAttribute("aria-label"), "Settings", "Settings keeps an accessible name when its label text is hidden in the rail");
    assert.equal(settingsBtn.getAttribute("title"), "Settings", "Settings carries its tooltip in the rail");

    // Expanded: no collapsed-only Sessions button; Settings keeps its name too.
    view.rerender(React.createElement(Sidebar, { ...baseProps, collapsed: false }));
    await dom.flush(20);
    assert.equal(view.container.querySelector("#sidebar-sessions-expand"), null, "expanded sidebar renders no collapsed-only Sessions button");
    assert.equal((view.container.ownerDocument.activeElement as HTMLElement | null)?.id, "sidebar-toggle", "expanding via collapsed Sessions moves focus to the sidebar toggle instead of dropping it to the body");
    assert.equal(view.container.querySelector("#nav-settings")!.getAttribute("aria-label"), "Settings", "expanded Settings keeps its accessible name");
    assert.equal(view.container.querySelector("#nav-settings")!.getAttribute("title"), "Settings", "expanded Settings keeps its tooltip");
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
    assert.equal(view.container.querySelector("#sidebar-sessions-expand")!.getAttribute("aria-label"), "Sessions", "rail keeps a Sessions icon row that expands the sidebar (ENC-1138)");
    assert.equal(view.container.querySelector("#nav-settings")!.getAttribute("aria-label"), "Settings", "rail Settings keeps its accessible name (ENC-1138)");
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
    assert.match(liveTime.textContent || "", /^\d+m ago$/, "live row shows minutes ago");

    const zombieRow = view.container.querySelector('a[href="/sessions/cccc33334444"]')!;
    assert.ok(zombieRow.textContent?.includes("No live VM"), "zombie row keeps the No live VM label");
    const zombieTime = zombieRow.querySelector(".sidebar-tree-time");
    assert.ok(zombieTime, "zombie row trails a time span");
    assert.equal(zombieTime.textContent, "2d ago", "zombie row shows days ago");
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
    dom.fireEvent.click(page.getByRole("checkbox", { name: /Done/ }));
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

void test("sessions rows: first-line error with full-error title, duplicate-title start time, expanded copy error (ENC-1141)", { timeout: 30_000 }, async () => {
  const fullError = "boom first line\nboom second line detail";
  const sessionData = [
    { session_id: "dup-a1111111", title: "Same title", kind: "run", project: "alpha", environment: "env-one", provider: "local", status: "done", live: false, created_at: "2026-12-06T11:00:00Z", last_activity_at: "2026-12-06T12:00:00Z", event_count: 3 },
    { session_id: "dup-b2222222", title: "Same title", kind: "run", project: "alpha", environment: "env-one", provider: "local", status: "done", live: false, created_at: "2026-12-05T11:00:00Z", last_activity_at: "2026-12-05T12:00:00Z", event_count: 3 },
    { session_id: "uniq-c3333333", title: "Unique title", kind: "run", project: "beta", environment: "env-one", provider: "local", status: "failed", live: false, created_at: "2026-12-04T11:00:00Z", last_activity_at: "2026-12-04T12:00:00Z", event_count: 3, last_error: fullError },
  ];
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?")))
        return Promise.resolve({ ok: true, json: () => Promise.resolve(sessionData) });
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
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
    const rowFor = (href: string) =>
      page.container.querySelector(`.session-row:has(a[href="${href}"])`)!;

    // Duplicate titles carry a muted start-time disambiguator; unique titles do not.
    const dupTimeA = rowFor("/sessions/dup-a1111111").querySelector(".session-row-duplicate-time time")!;
    assert.equal(dupTimeA.getAttribute("title"), "2026-12-06T11:00:00Z", "duplicate row A shows its created_at");
    const dupTimeB = rowFor("/sessions/dup-b2222222").querySelector(".session-row-duplicate-time time")!;
    assert.equal(dupTimeB.getAttribute("title"), "2026-12-05T11:00:00Z", "duplicate row B shows its created_at");
    assert.notEqual(dupTimeA.textContent, dupTimeB.textContent, "duplicate disambiguators differ in visible text");
    assert.match(dupTimeA.textContent || "", /2026/, "duplicate disambiguator shows an absolute date-time");
    assert.equal(rowFor("/sessions/uniq-c3333333").querySelector(".session-row-duplicate-time"), null, "unique title shows no disambiguator");

    // Failed subline shows only the first error line; the full error rides the title.
    const subline = rowFor("/sessions/uniq-c3333333").querySelector(".session-row-subline")!;
    assert.equal(subline.textContent, "Error: boom first line", "subline shows the full first error line only");
    assert.equal(subline.getAttribute("title"), fullError, "subline title carries the full error");

    // Expanded row shows the full error and copies it verbatim.
    const expandBtn = rowFor("/sessions/uniq-c3333333").querySelector(".row-expand-btn")!;
    dom.fireEvent.click(expandBtn);
    await dom.flush(20);
    const detail = rowFor("/sessions/uniq-c3333333").closest(".session-row-wrap")!;
    assert.ok((detail.textContent || "").includes("boom second line detail"), "expanded row shows the full error");
    const copyBtn = page.getByRole("button", { name: "Copy error for session uniq-c33" });
    dom.fireEvent.click(copyBtn);
    await dom.flush(20);
    assert.deepEqual(dom.copiedTexts, [fullError], "copy-error writes the full error");
    assert.ok(toasts.includes("Copied to clipboard."), "copy-error toasts success");

    // Subline wraps to two lines instead of clipping mid-phrase. The
    // compound selector outranks the later single-class .subline rule,
    // so white-space: normal wins the cascade on rows carrying both.
    assert.match(DASHBOARD_CSS, /\.subline\.session-row-subline\s*\{[^}]*line-clamp:\s*2/, "session subline clamps to two lines");
    assert.match(DASHBOARD_CSS, /\.subline\.session-row-subline\s*\{[^}]*white-space:\s*normal/, "session subline wraps and wins over .subline nowrap");
  } finally {
    await dom.cleanup();
  }
});

void test("sessions rows: envelope duplicate counts over full set and blank-first-line error (ENC-1141)", { timeout: 30_000 }, async () => {
  const envelope = {
    sessions: [
      { session_id: "solo-d1111111", title: "Paged dup", kind: "run", project: "alpha", environment: "env-one", provider: "local", status: "failed", live: false, created_at: "2026-12-06T11:00:30Z", last_activity_at: "2026-12-06T12:00:00Z", event_count: 3, last_error: "   \n\nreal boom\nsecond detail" },
    ],
    total: 1,
    session_total: 1,
    running_total: 0,
    archivable_total: 0,
    duplicate_title_counts: { "Paged dup": 2 },
    facets: { status: {}, environments: { "env-one": 1 }, archived: 0 },
  };
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/",
    fetchImpl: (url: string) => {
      if ((url === "/api/sessions" || url.startsWith("/api/sessions?")))
        return Promise.resolve({ ok: true, json: () => Promise.resolve(envelope) });
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    },
  });
  try {
    const page = dom.render(
      React.createElement(
        DashboardActionsContext.Provider,
        { value: { navigate: () => {}, showToast: () => {}, triggerRefresh: () => {} } },
        React.createElement(SessionsPage, { urlSearch: "", refreshTick: 0, onWaitingCountChange: () => {} }),
      ),
    );
    await dom.flush(30);
    const row = page.container.querySelector('.session-row:has(a[href="/sessions/solo-d1111111"])')!;
    const dupTime = row.querySelector(".session-row-duplicate-time time")!;
    assert.ok(dupTime, "loaded row disambiguates from an envelope count over the full set");
    assert.match(dupTime.textContent || "", /2026/, "disambiguator shows absolute date-time");
    const subline = row.querySelector(".session-row-subline")!;
    assert.equal(subline.textContent, "Error: real boom", "subline skips blank first lines");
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

    // Status funnel menu: All checked by default; Done-only narrows to
    // exactly done (uncheck All, then check Done); All restores.
    const menuItem = (text: string) =>
      Array.from(page.container.querySelectorAll(".filter-menu-item")).find((el) =>
        (el.textContent || "").includes(text),
      )!;
    const menuInput = (text: string) => menuItem(text).querySelector("input") as HTMLInputElement;
    dom.fireEvent.click(page.getByRole("button", { name: "Filter by status" }));
    await dom.flush(20);
    assert.equal(menuInput("All").checked, true, "All checked by default");
    assert.equal(rowHrefs().length, 4, "all sessions visible by default");
    dom.fireEvent.click(menuInput("All"));
    await dom.flush(20);
    dom.fireEvent.click(menuInput("Done"));
    await dom.flush(20);
    assert.deepEqual(rowHrefs(), ["/sessions/done-c3333333"], "Done-only shows only done sessions");
    dom.fireEvent.click(menuInput("All"));
    await dom.flush(20);
    assert.equal(menuInput("All").checked, true, "All checked after restore");
    assert.equal(rowHrefs().length, 4, "All restores every visible session");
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

async function renderSessionDetail(
  detail: Record<string, unknown>,
  opts: {
    events?: Array<Record<string, unknown>>;
    posts?: string[];
    storage?: Record<string, string>;
    eventsFail?: boolean;
    fetchedPaths?: string[];
    urlSearch?: string;
  } = {},
) {
  const dom = await setupReactDomEnv({
    initialUrl: "http://localhost/sessions/test-detail-1",
    fetchImpl: async (url: string, init?: RequestInit) => {
      opts.fetchedPaths?.push(url);
      if (init?.method === "POST") {
        opts.posts?.push(url);
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (url === "/api/sessions/test-detail-1/events") {
        if (opts.eventsFail) {
          return { ok: false, status: 500, json: async () => ({ error: "events boom" }) };
        }
        return { ok: true, json: async () => ({ events: opts.events ?? [] }) };
      }
      if (url === "/api/sessions/test-detail-1") {
        return { ok: true, json: async () => detail };
      }
      throw new Error(`unexpected fetch: ${url}`);
    },
  });
  for (const [key, value] of Object.entries(opts.storage ?? {})) {
    dom.win.localStorage.setItem(key, value);
  }
  const win = (globalThis as unknown as { window: { Element: { prototype: Record<string, unknown> } } }).window;
  if (win?.Element?.prototype && typeof win.Element.prototype.scrollIntoView !== "function") {
    win.Element.prototype.scrollIntoView = () => {};
  }
  const draftNotesMap = new Map<string, string>();
  const toolFilterMap = new Map<string, import("../src/web/types.js").ToolCallFilterState>();
  const view = dom.render(
    React.createElement(SessionDetailPage, {
      sessionId: "test-detail-1",
      refreshTick: 0,
      urlSearch: opts.urlSearch ?? "",
      draftNotesMap,
      toolFilterMap,
    }),
  );
  await dom.flush(30);
  return { dom, view, draftNotesMap, toolFilterMap };
}

function filesChangedSection(container: ParentNode): Element | null {
  return container.querySelector("#wb-panel-files")?.querySelector('[aria-label="Files changed"]') ?? null;
}

function filesPanel(container: ParentNode): Element {
  return container.querySelector('[role="tabpanel"][aria-label="Files"]')!;
}

function processesPanel(container: ParentNode): Element {
  return container.querySelector('[role="tabpanel"][aria-label="Processes"]')!;
}

function panelButtonByText(panel: ParentNode, text: string): Element {
  const btn = Array.from(panel.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === text);
  assert.ok(btn, `panel button "${text}" renders`);
  return btn;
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
    // Files content moved into its own tab (ENC-1015): nothing renders
    // until the tab is selected.
    assert.equal(filesChangedSection(view.container), null, "Files changed stays hidden until the Files tab opens");
    const filesTab = view.getByRole("tab", { name: /Files/ });
    assert.ok((filesTab.textContent || "").includes("2"), "Files tab carries the parsed file count");
    dom.fireEvent.click(filesTab);
    await dom.flush(10);
    assert.equal(filesTab.getAttribute("aria-selected"), "true", "Files tab selects on click");

    const section = filesChangedSection(view.container);
    assert.ok(section, "renders the Files changed section");
    assert.ok(section.closest('[role="tabpanel"]'), "Files changed renders inside the Files tab panel");

    const sectionText = section.textContent || "";
    assert.ok(sectionText.includes("a.ts"), "diff mode lists the modified basename");
    assert.ok(sectionText.includes("new.ts"), "diff mode lists the added basename");
    const primaryTitles = Array.from(section.querySelectorAll(".wb-file-primary")).map((b) => b.getAttribute("title"));
    assert.ok(primaryTitles.includes("src/a.ts"), "primary block title carries the full modified path");
    assert.ok(primaryTitles.includes("src/new.ts"), "primary block title carries the full added path");
    assert.ok(sectionText.includes("Modified"), "diff mode shows the status word");
    assert.ok(sectionText.includes("Added"), "diff mode shows the added status word");
    assert.ok(sectionText.includes("+2"), "diff mode shows addition count for src/a.ts");
    assert.ok(sectionText.includes("-1"), "diff mode shows deletion count for src/a.ts");
    assert.ok(sectionText.includes("Diff truncated at capture."), "truncated note renders above the list");
    assert.equal(sectionText.includes("unrelated.ts"), false, "diff mode does not fall back to tool-call files");

    // Default collapsed: no diff body until the row chevron expands it.
    assert.equal(section.querySelector(".diff-block"), null, "diff body starts collapsed");
    const toggle = section.querySelectorAll(".tc-expand")[0];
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
      ],
    }),
  );
  try {
    dom.fireEvent.click(view.getByRole("tab", { name: /Files/ }));
    await dom.flush(10);
    const section = filesChangedSection(view.container);
    assert.ok(section, "renders the Files changed section in fallback mode");
    const panelText = filesPanel(view.container).textContent || "";
    assert.ok(panelText.includes("No diff was recorded for this session."), "fallback note renders in the toolbar");
    assert.equal(panelText.includes("npm test"), false, "session.exec targets are commands, not files");

    const rows = Array.from(section.querySelectorAll(".wb-file-row"));
    assert.equal(rows.length, 2, "edits group by target path");
    const rowTitle = (row: Element) => row.querySelector(".wb-file-primary")?.getAttribute("title");
    assert.equal(rowTitle(rows[0]), "src/a.ts", "first-seen group order keeps src/a.ts first");
    assert.ok((rows[0].textContent || "").includes("2 edits"), "group shows the edit count");
    assert.match(rows[0].querySelector(".tc-time")?.textContent || "", /\S/, "group shows the most recent edit time");
    assert.equal(rowTitle(rows[1]), "src/b.ts", "second group is src/b.ts");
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
    dom.fireEvent.click(view.getByRole("tab", { name: /Files/ }));
    await dom.flush(10);
    assert.equal(filesChangedSection(view.container), null, "Files panel shows no Files changed heading when empty");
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

test("session detail Files tab (ENC-1015 pass 7): toolbar, prefix stripping, groups, search, fallback expand, copy, and jump", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const call = (id: string, tool: string, target: string, agoMs: number) => ({
    call_id: id,
    tool,
    target,
    started_at: new Date(now - agoMs).toISOString(),
    finished_at: new Date(now - agoMs + 1000).toISOString(),
    exit_status: 0,
  });
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      diff: undefined,
      tool_calls: [
        call("c1", "session.write", "app/src/main/DatabaseKeyStore.kt", 7_200_000),
        call("c2", "session.edit", "app/src/main/DatabaseKeyStore.kt", 1_800_000),
        call("c3", "session.write", "app/src/main/db/Schema.kt", 3_600_000),
        call("c4", "session.write", "app/src/other/Notes.kt", 900_000),
        call("c5", "session.write", "app/src/test/FooTest.kt", 600_000),
      ],
    }),
  );
  try {
    dom.fireEvent.click(view.getByRole("tab", { name: /Files/ }));
    await dom.flush(10);
    const panel = filesPanel(view.container);
    const section = filesChangedSection(view.container);
    assert.ok(section, "Files section renders inside the panel");

    // Toolbar: search input plus the directory-group toggle, on by default.
    const search = panel.querySelector("#file-search") as HTMLInputElement;
    assert.ok(search, "file search renders");
    assert.equal(search.getAttribute("placeholder"), "Filter files by path");
    const groupToggle = panelButtonByText(panel, "Group by directory");
    assert.equal(groupToggle.getAttribute("aria-pressed"), "true", "group toggle defaults on");
    assert.ok((panel.textContent || "").includes("No diff was recorded for this session."), "fallback note shows in the toolbar");

    // Basename-first rows with the common prefix (app/src) stripped from dirs.
    const rows = Array.from(panel.querySelectorAll(".wb-file-row"));
    assert.equal(rows.length, 4, "one row per fallback group");
    const names = rows.map((r) => r.querySelector(".wb-file-name")?.textContent);
    assert.deepEqual(names, ["DatabaseKeyStore.kt", "Schema.kt", "Notes.kt", "FooTest.kt"]);
    assert.equal(rows[1].querySelector(".wb-file-dir")?.textContent, "main/db", "Schema dir is stripped to main/db");
    assert.equal(rows[0].querySelector(".wb-file-dir")?.textContent, "main", "DatabaseKeyStore dir is stripped to main");
    assert.ok((rows[0].textContent || "").includes("2 edits"), "fallback edits badge counts both calls");
    assert.equal(rows[0].querySelector(".wb-file-cat")?.getAttribute("title"), "source", "source category dot");
    assert.equal(rows[3].querySelector(".wb-file-cat")?.getAttribute("title"), "test", "test category dot");

    // Group headers carry shown counts; toggling off flattens the list.
    const headers = Array.from(panel.querySelectorAll(".wb-file-group")).map((h) => (h.textContent || "").trim());
    assert.deepEqual(headers, ["main (2)", "other (1)", "test (1)"], "group headers in first-appearance order with counts");
    dom.fireEvent.click(groupToggle);
    await dom.flush(10);
    assert.equal(panel.querySelector(".wb-file-group"), null, "toggle off removes group headers");
    assert.equal(groupToggle.getAttribute("aria-pressed"), "false", "toggle reports off");
    dom.fireEvent.click(panelButtonByText(panel, "Group by directory"));
    await dom.flush(10);
    assert.ok(panel.querySelector(".wb-file-group"), "toggle back on restores headers");

    // Search narrows over the full path, then reports no matches.
    dom.fireEvent.change(search, { target: { value: "schema" } });
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".wb-file-row").length, 1, "search narrows to the matching file");
    dom.fireEvent.change(search, { target: { value: "zzz-no-match" } });
    await dom.flush(10);
    assert.ok((panel.textContent || "").includes("No files match this search."), "no-match copy renders");
    dom.fireEvent.change(search, { target: { value: "" } });
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".wb-file-row").length, 4, "clearing the search restores rows");

    // Fallback chevron expands the recorded tool calls for the file.
    const firstRow = panel.querySelectorAll(".wb-file-row")[0];
    const chevron = firstRow.querySelector(".tc-expand")!;
    assert.equal(chevron.getAttribute("aria-label"), "Expand DatabaseKeyStore.kt details");
    dom.fireEvent.click(chevron);
    await dom.flush(10);
    assert.equal(chevron.getAttribute("aria-expanded"), "true", "chevron expands the row");
    const callsText = firstRow.querySelector(".wb-file-calls")?.textContent || "";
    assert.ok(callsText.includes("session.write"), "expanded fallback lists the write call");
    assert.ok(callsText.includes("session.edit"), "expanded fallback lists the edit call");

    // Copy button carries the path-copy accessible name.
    assert.ok(firstRow.querySelector('button[aria-label="Copy path"]'), "copy button renders with its aria-label");

    // Clicking the filename jumps to Tool Calls filtered by the full path.
    dom.fireEvent.click(firstRow.querySelector(".wb-file-primary")!);
    await dom.flush(10);
    assert.equal(view.getByRole("tab", { name: /Tool Calls/ }).getAttribute("aria-selected"), "true", "jump selects Tool Calls");
    const tcSearch = view.container.querySelector("#tc-search") as HTMLInputElement;
    assert.ok(tcSearch, "tool call search renders after the jump");
    assert.equal(tcSearch.value, "app/src/main/DatabaseKeyStore.kt", "jump filters tool calls by full path");
  } finally {
    await dom.cleanup();
  }
});

test("session detail Files tab (ENC-1015 pass 7): config category dot and diff-mode merged edit counts", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const call = (id: string, target: string, agoMs: number) => ({
    call_id: id,
    tool: "session.write",
    target,
    started_at: new Date(now - agoMs).toISOString(),
    finished_at: new Date(now - agoMs + 1000).toISOString(),
    exit_status: 0,
  });
  const first = await renderSessionDetail(
    detailFixture({
      diff: undefined,
      tool_calls: [
        call("c1", "app/src/main/DatabaseKeyStore.kt", 3_600_000),
        call("c2", "app/src/main/FooTest.kt", 1_800_000),
        call("c3", "build.gradle.kts", 900_000),
      ],
    }),
  );
  try {
    first.dom.fireEvent.click(first.view.getByRole("tab", { name: /Files/ }));
    await first.dom.flush(10);
    const panel = filesPanel(first.view.container);
    const dots = Array.from(panel.querySelectorAll(".wb-file-cat")).map((d) => d.getAttribute("title"));
    assert.deepEqual(dots, ["source", "test", "config"], "category dots carry source, test, and config titles");
  } finally {
    await first.dom.cleanup();
  }

  const diffText = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,1 +1,1 @@",
    "-const old = 2;",
    "+const next = 3;",
  ].join("\n");
  const second = await renderSessionDetail(
    detailFixture({
      diff: { base: "abc1234", diff: diffText, truncated: false },
      tool_calls: [call("c1", "src/a.ts", 3_600_000), call("c2", "src/a.ts", 1_800_000)],
    }),
  );
  try {
    second.dom.fireEvent.click(second.view.getByRole("tab", { name: /Files/ }));
    await second.dom.flush(10);
    const panel = filesPanel(second.view.container);
    assert.ok((panel.textContent || "").includes("2 edits"), "diff rows merge tool-call edit counts by path");
    assert.ok((panel.textContent || "").includes("Modified"), "diff row still shows the status word");
    assert.equal(
      (panel.textContent || "").includes("No diff was recorded for this session."),
      false,
      "diff mode shows no no-diff notice",
    );
  } finally {
    await second.dom.cleanup();
  }
});

test("session detail Processes tab (ENC-1015 pass 7): status pills, cd-trimmed rows, drawer, filters, and search", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      processes: [
        { process_id: "p1", command: "cd /work && sleep 60", pid: 896, started_at: new Date(now - 92_000).toISOString() },
        {
          process_id: "p2",
          command: "npm test",
          pid: 42,
          started_at: new Date(now - 120_000).toISOString(),
          exited_at: new Date(now - 60_000).toISOString(),
          exit_code: 0,
        },
        {
          process_id: "p3",
          command: "make build",
          started_at: new Date(now - 300_000).toISOString(),
          exited_at: new Date(now - 240_000).toISOString(),
          exit_code: 2,
        },
        {
          process_id: "p4",
          command: "mystery",
          pid: 7,
          started_at: new Date(now - 400_000).toISOString(),
          exited_at: new Date(now - 300_000).toISOString(),
          exit_code: null,
        },
      ],
    }),
  );
  try {
    dom.fireEvent.click(view.getByRole("tab", { name: /Processes/ }));
    await dom.flush(10);
    const panel = processesPanel(view.container);

    const search = panel.querySelector("#proc-search") as HTMLInputElement;
    assert.ok(search, "process search renders");
    assert.equal(search.getAttribute("placeholder"), "Filter processes by command or pid");
    for (const label of ["All (4)", "Running (1)", "Failed (1)", "Exited (2)"]) {
      assert.ok(panelButtonByText(panel, label), `status pill ${label} renders`);
    }
    assert.equal(panelButtonByText(panel, "All (4)").getAttribute("aria-pressed"), "true", "All pill starts active");

    const rows = Array.from(panel.querySelectorAll(".wb-proc-row"));
    assert.equal(rows.length, 4, "one row per process");
    const pillTexts = rows.map((r) => (r.querySelector(".wb-proc-status")?.textContent || "").trim());
    assert.deepEqual(pillTexts, ["running", "exit 0", "exit 2", "exited"], "status pills cover running, ok, failed, and unknown");

    // The running row trims its cd prefix; the full command stays in the title.
    const commandSpan = rows[0].querySelector(".tc-summary")!;
    assert.equal((commandSpan.textContent || "").trim(), "sleep 60", "row command strips the cd prefix");
    assert.equal(commandSpan.getAttribute("title"), "cd /work && sleep 60", "row title keeps the full command");

    assert.equal(rows[0].querySelector(".wb-proc-pid")?.textContent?.trim(), "pid 896", "pid pill renders when pid is present");
    assert.equal(rows[2].querySelector(".wb-proc-pid"), null, "no pid pill when pid is absent");
    assert.match(rows[1].querySelector(".wb-proc-duration")?.textContent || "", /\d+(ms|s|m)/, "exited row shows a duration");

    // Expanding the running row opens the drawer with the full command and live placeholders.
    const expandBtn = Array.from(panel.querySelectorAll(".tc-expand")).find(
      (b) => b.getAttribute("aria-label") === "Expand pid 896 process details",
    );
    assert.ok(expandBtn, "running row chevron names its pid");
    dom.fireEvent.click(expandBtn);
    await dom.flush(10);
    const drawer = panel.querySelector(".wb-proc-drawer");
    assert.ok(drawer, "drawer renders on expand");
    const drawerText = drawer.textContent || "";
    for (const label of ["Command", "Start", "End", "Duration", "PID", "Exit code"]) {
      assert.ok(drawerText.includes(label), `drawer shows the ${label} label`);
    }
    assert.ok(drawerText.includes("cd /work && sleep 60"), "drawer shows the full unmodified command");
    assert.ok(drawerText.includes("Still running"), "running drawer shows Still running for End and Exit code");
    assert.ok(drawerText.includes("896"), "drawer shows the pid value");

    // Status pills narrow by bucket.
    dom.fireEvent.click(panelButtonByText(panel, "Failed (1)"));
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".wb-proc-row").length, 1, "Failed pill narrows to the failed process");
    dom.fireEvent.click(panelButtonByText(panel, "All (4)"));
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".wb-proc-row").length, 4, "All pill restores every process");

    // Search matches command substrings and pid digits.
    dom.fireEvent.change(search, { target: { value: "896" } });
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".wb-proc-row").length, 1, "search matches pid digits");
    dom.fireEvent.change(search, { target: { value: "npm" } });
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".wb-proc-row").length, 1, "search matches command text");
    dom.fireEvent.change(search, { target: { value: "zzz-nope" } });
    await dom.flush(10);
    assert.ok((panel.textContent || "").includes("No processes match this filter."), "no-match copy renders");
  } finally {
    await dom.cleanup();
  }
});

test("session detail Processes tab (ENC-1015 pass 7): empty state keeps its copy and renders no toolbar", { timeout: 30_000 }, async () => {
  const { dom, view } = await renderSessionDetail(detailFixture({ processes: [] }));
  try {
    dom.fireEvent.click(view.getByRole("tab", { name: /Processes/ }));
    await dom.flush(10);
    const panel = processesPanel(view.container);
    assert.ok((panel.textContent || "").includes("No background processes."), "empty copy renders");
    assert.equal(panel.querySelector("#proc-search"), null, "no toolbar when there are no processes");
  } finally {
    await dom.cleanup();
  }
});

test("session detail workbench (ENC-1015): tabs, counts, waiting banner, Note button focus, and note append", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const posts: string[] = [];
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      status: "waiting",
      live: true,
      title: "  My Session  ",
      created_at: new Date(now - 600_000).toISOString(),
      last_activity_at: new Date(now - 60_000).toISOString(),
      completion: null,
      messages: [{ ts: new Date(now - 300_000).toISOString(), text: "hello from the user" }],
      tool_calls: [
        { call_id: "c1", tool: "session.exec", target: "npm test", started_at: new Date(now - 240_000).toISOString(), finished_at: new Date(now - 239_000).toISOString(), exit_status: 0 },
        { call_id: "c2", tool: "session.write", target: "src/x.ts", started_at: new Date(now - 180_000).toISOString(), finished_at: new Date(now - 179_000).toISOString(), exit_status: 0 },
      ],
      processes: [
        { process_id: "p1", command: "sleep 60", pid: 42, started_at: new Date(now - 120_000).toISOString() },
      ],
      todos: [
        { text: "first", status: "done" },
        { text: "second", status: "in_progress" },
      ],
      intent_notes: [{ ts: new Date(now - 90_000).toISOString(), text: "note one" }],
      waiting: { question: "Ship it?", since: new Date(now - 30_000).toISOString() },
    }),
    { posts },
  );
  try {
    // Header: trimmed title wins over project.
    const titleEl = view.container.querySelector(".wb-title")!;
    assert.equal(titleEl.textContent, "My Session", "header title uses the trimmed agent title");

    // Waiting banner keeps its own block under the narrative, outside the tabs.
    const waiting = view.container.querySelector(".wb-waiting")!;
    assert.ok(waiting, "waiting banner renders");
    assert.ok((waiting.textContent || "").includes("Waiting for Sean"));
    assert.ok((waiting.textContent || "").includes("Ship it?"));
    assert.equal(waiting.closest('[role="tabpanel"]'), null, "waiting banner sits outside the tab panels");

    // Tabs: Tool Calls selected by default, counts on Tool Calls/Messages/Files/Processes.
    const tablist = view.getByRole("tablist");
    assert.ok(tablist, "tab bar renders");
    const activityTab = view.getByRole("tab", { name: /Tool Calls/ });
    const messagesTab = view.getByRole("tab", { name: /Messages/ });
    const filesTab = view.getByRole("tab", { name: /Files/ });
    const processesTab = view.getByRole("tab", { name: /Processes/ });
    const notesTab = view.getByRole("tab", { name: /Notes & Summary/ });
    assert.equal(activityTab.getAttribute("aria-selected"), "true", "Tool Calls is the default tab");
    assert.ok((activityTab.textContent || "").includes("2"), "Tool Calls tab counts tool calls");
    assert.ok((messagesTab.textContent || "").includes("1"), "Messages tab counts messages");
    assert.ok((filesTab.textContent || "").includes("1"), "Files tab counts fallback file groups");
    assert.ok((processesTab.textContent || "").includes("1"), "Processes tab counts processes");
    assert.equal((notesTab.textContent || "").includes("1"), false, "Notes tab carries no count badge");

    // Tool Calls panel: feed only, no messages and no session-started row.
    const activityPanel = view.container.querySelector('[role="tabpanel"][aria-label="Tool Calls"]')!;
    assert.ok(activityPanel, "Tool Calls panel renders by default");
    assert.equal((activityPanel.textContent || "").includes("hello from the user"), false, "Tool Calls panel carries no message text");
    assert.equal((activityPanel.textContent || "").includes("Session started"), false, "Tool Calls panel carries no session-started row");
    assert.ok((activityPanel.textContent || "").includes("npm test"), "Tool Calls shows tool calls");

    // Messages panel: one Agent card per message.
    dom.fireEvent.click(messagesTab);
    await dom.flush(10);
    const messagesPanel = view.container.querySelector('[role="tabpanel"][aria-label="Messages"]')!;
    assert.ok((messagesPanel.textContent || "").includes("hello from the user"), "Messages panel shows the message");
    assert.ok((messagesPanel.textContent || "").includes("Agent"), "Messages card carries the Agent badge");
    assert.equal((messagesPanel.textContent || "").includes("npm test"), false, "Messages panel carries no tool rows");

    // Processes panel keeps the existing process rows.
    dom.fireEvent.click(processesTab);
    await dom.flush(10);
    assert.equal(processesTab.getAttribute("aria-selected"), "true");
    const procPanel = view.container.querySelector('[role="tabpanel"][aria-label="Processes"]')!;
    assert.ok((procPanel.textContent || "").includes("sleep 60"), "Processes panel shows the command");
    assert.ok((procPanel.textContent || "").includes("pid 42"), "Processes panel shows the pid");

    // Files panel shows the fallback grouping.
    dom.fireEvent.click(filesTab);
    await dom.flush(10);
    const filesPanelEl = view.container.querySelector('[role="tabpanel"][aria-label="Files"]')!;
    assert.ok((filesPanelEl.textContent || "").includes("x.ts"), "Files panel shows the fallback group basename");
    assert.equal(
      filesPanelEl.querySelector(".wb-file-primary")?.getAttribute("title"),
      "src/x.ts",
      "Files panel primary block carries the full fallback path",
    );

    // Notes panel: intent notes plus composer; no Outcome block without completion.
    dom.fireEvent.click(notesTab);
    await dom.flush(10);
    const notesPanel = view.container.querySelector('[role="tabpanel"][aria-label="Notes & Summary"]')!;
    assert.ok((notesPanel.textContent || "").includes("note one"), "Notes panel lists intent notes");
    assert.equal((notesPanel.textContent || "").includes("Outcome:"), false, "no Outcome block without completion or failure");
    const textarea = notesPanel.querySelector("#session-note-composer") as HTMLTextAreaElement;
    assert.ok(textarea, "note composer renders in the Notes panel");

    // Header Note button opens a popover off the Notes tab (Escape closes
    // it), and focuses the embedded composer when already on Notes.
    dom.fireEvent.click(activityTab);
    await dom.flush(10);
    dom.fireEvent.click(view.getByRole("button", { name: "Note" }));
    await dom.flush(20);
    assert.equal(notesTab.getAttribute("aria-selected"), "false", "Note popover keeps the current tab");
    const popover = view.container.querySelector('[role="dialog"]');
    assert.ok(popover, "Note popover dialog renders");
    const popTextarea = popover.querySelector("#session-note-composer") as HTMLTextAreaElement;
    assert.ok(popTextarea, "popover carries the composer textarea");
    assert.equal(dom.win.document.activeElement, popTextarea, "Note popover autofocuses its composer");
    dom.fireEvent.keyDown(view.container.querySelector(".wb-title")!, { key: "Escape" });
    await dom.flush(10);
    assert.equal(view.container.querySelector('[role="dialog"]'), null, "Escape closes the Note popover");
    dom.fireEvent.click(notesTab);
    await dom.flush(10);
    dom.fireEvent.click(view.getByRole("button", { name: "Note" }));
    await dom.flush(20);
    assert.equal(view.container.querySelector('[role="dialog"]'), null, "Note on the Notes tab opens no popover");
    const remountedTextarea = view.container.querySelector("#session-note-composer") as HTMLTextAreaElement;
    assert.ok(remountedTextarea, "composer renders in the Notes panel");
    assert.equal(dom.win.document.activeElement, remountedTextarea, "Note button focuses the embedded composer");

    // Appending a note posts it and confirms in place.
    dom.fireEvent.change(remountedTextarea, { target: { value: "please continue" } });
    dom.fireEvent.click(view.getByRole("button", { name: "Append note" }));
    await dom.flush(30);
    assert.deepEqual(posts, ["/api/sessions/test-detail-1/notes"], "note append posts to the notes route");
    const currentNotesPanel = view.container.querySelector('[role="tabpanel"][aria-label="Notes & Summary"]')!;
    assert.ok((currentNotesPanel.textContent || "").includes("Note appended."), "append confirmation shows");
  } finally {
    await dom.cleanup();
  }
});

test("session detail narrative (ENC-1015): completion summary surfaces with a Summary label, long text gets a clamp toggle", { timeout: 30_000 }, async () => {
  const longSummary = "Completed the migration and verified the full suite. ".repeat(6).trim();
  assert.ok(longSummary.length > 240, "fixture summary passes the clamp threshold");
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      completion: { summary: longSummary, at: new Date(Date.now() - 3_600_000).toISOString() },
      intent_notes: [{ ts: new Date(Date.now() - 7_200_000).toISOString(), text: "intent text that must lose" }],
      tool_calls: [
        { call_id: "c1", tool: "session.write", target: "src/a.ts", started_at: new Date(Date.now() - 7_000_000).toISOString(), finished_at: new Date(Date.now() - 6_999_000).toISOString(), exit_status: 0 },
        { call_id: "c2", tool: "session.edit", target: "src/b.ts", started_at: new Date(Date.now() - 6_000_000).toISOString(), finished_at: new Date(Date.now() - 5_999_000).toISOString(), exit_status: 0 },
      ],
    }),
  );
  try {
    const narrative = view.container.querySelector(".wb-narrative")!;
    assert.ok(narrative, "narrative strip renders");
    const textEl = narrative.querySelector(".wb-narrative-text")!;
    assert.equal(textEl.textContent, longSummary, "completion summary wins over intent notes");
    assert.equal((narrative.textContent || "").includes("intent text that must lose"), false);
    assert.equal(narrative.querySelector(".wb-narrative-label")?.textContent, "Summary", "narrative carries the Summary label pill");

    const toggle = view.getByRole("button", { name: "Show more" });
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "narrative starts clamped");
    assert.ok(textEl.classList.contains("is-clamped"), "long narrative renders clamped");
    dom.fireEvent.click(toggle);
    await dom.flush(10);
    assert.ok(view.getByRole("button", { name: "Show less" }), "toggle flips to Show less");
    assert.equal(textEl.classList.contains("is-clamped"), false, "expanded narrative drops the clamp");
  } finally {
    await dom.cleanup();
  }
});

test("session detail narrative (ENC-1015 pass 2): intent note only and message only render no strip", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const intentRender = await renderSessionDetail(
    detailFixture({
      completion: null,
      intent_notes: [
        { ts: new Date(now - 7_200_000).toISOString(), text: "older note" },
        { ts: new Date(now - 3_600_000).toISOString(), text: "latest note text" },
      ],
      messages: [{ ts: new Date(now - 7_000_000).toISOString(), text: "message text" }],
    }),
  );
  try {
    assert.equal(intentRender.view.container.querySelector(".wb-narrative"), null, "intent notes alone render no narrative strip");
  } finally {
    await intentRender.dom.cleanup();
  }

  const messageRender = await renderSessionDetail(
    detailFixture({
      completion: null,
      intent_notes: [],
      messages: [{ ts: new Date(now - 3_600_000).toISOString(), text: "first message text" }],
    }),
  );
  try {
    assert.equal(messageRender.view.container.querySelector(".wb-narrative"), null, "messages alone render no narrative strip");
  } finally {
    await messageRender.dom.cleanup();
  }

  const emptyRender = await renderSessionDetail(
    detailFixture({ completion: null, intent_notes: [], messages: [] }),
  );
  try {
    assert.equal(emptyRender.view.container.querySelector(".wb-narrative"), null, "no source text means no narrative strip");
  } finally {
    await emptyRender.dom.cleanup();
  }
});

test("session detail header (ENC-1015): zombie shows No live VM, live shows Live VM, title falls back to short id", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const zombieRender = await renderSessionDetail(
    detailFixture({
      status: "running",
      live: false,
      title: null,
      project: null,
      completion: null,
      created_at: new Date(now - 48 * 3_600_000).toISOString(),
      last_activity_at: new Date(now - 48 * 3_600_000).toISOString(),
    }),
  );
  try {
    const header = zombieRender.view.container.querySelector(".wb-header")!;
    assert.ok((header.textContent || "").includes("No live VM"), "zombie header shows No live VM");
    assert.equal((header.textContent || "").includes("Live VM"), false, "zombie header never claims a live VM");
    const titleEl = header.querySelector(".wb-title")!;
    assert.equal(titleEl.textContent, "test-det…", "unnamed projectless session falls back to the short id");
    assert.equal(titleEl.getAttribute("title"), "test-detail-1", "title element carries the full id");
    assert.ok(header.querySelector(".wb-status-pill.is-running"), "running status pill carries the pulse class");
    assert.ok(zombieRender.view.getByRole("button", { name: "Reap session" }), "zombie header offers Reap session");
  } finally {
    await zombieRender.dom.cleanup();
  }

  const liveRender = await renderSessionDetail(
    detailFixture({
      status: "running",
      live: true,
      title: "Live One",
      completion: null,
      created_at: new Date(now - 600_000).toISOString(),
      last_activity_at: new Date(now - 60_000).toISOString(),
    }),
  );
  try {
    const header = liveRender.view.container.querySelector(".wb-header")!;
    assert.ok((header.textContent || "").includes("Live VM"), "live header shows Live VM");
    assert.equal((header.textContent || "").includes("No live VM"), false);
    assert.equal(header.querySelector(".wb-title")?.textContent, "Live One");
    assert.ok(liveRender.view.getByRole("button", { name: "Stop session" }), "live header offers Stop session");
  } finally {
    await liveRender.dom.cleanup();
  }
});

test("session detail activity rows (ENC-1015): badges, summaries, exit pills, drawer shows persisted fields only", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const at = (msAgo: number) => new Date(now - msAgo).toISOString();
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      status: "running",
      live: false,
      completion: null,
      tool_calls: [
        { call_id: "c1", tool: "session.exec", target: "npm test\nnpm run build", started_at: at(600_000), finished_at: at(598_500), duration_ms: 1500, exit_status: 0 },
        { call_id: "c2", tool: "session.write", target: "src/a.ts", started_at: at(500_000), finished_at: at(499_000), duration_ms: 1000, exit_status: 0 },
        { call_id: "c3", tool: "session.edit", target: "src/b.ts", started_at: at(400_000), finished_at: at(399_000), duration_ms: 1000, exit_status: 1, error: "edit blew up" },
        { call_id: "c4", tool: "session.read", target: "src/c.ts", started_at: at(300_000) },
        { call_id: "c5", tool: "session.process_list", started_at: at(200_000), finished_at: at(199_500), duration_ms: 500, exit_status: 0 },
        { call_id: "c6", tool: "custom.tool", target: "mystery target", started_at: at(100_000), finished_at: at(99_000), duration_ms: 1000, exit_status: 3 },
      ],
    }),
  );
  try {
    const rows = Array.from(view.container.querySelectorAll(".tc-row"));
    assert.equal(rows.length, 6, "one row per tool call");
    const badges = rows.map((r) => r.querySelector(".tc-badge")?.textContent);
    assert.deepEqual(badges, ["exec", "write", "edit", "read", "proc", "custom.tool"], "badges map stored tool strings, unknown stays raw");

    const firstTime = rows[0].querySelector(".tc-time time")!;
    assert.equal(firstTime.getAttribute("title"), at(600_000), "row timestamp title is the exact datetime");
    assert.ok((firstTime.textContent || "").length > 0, "row timestamp renders compact text");

    const summaries = rows.map((r) => r.querySelector(".tc-summary")?.textContent || "");
    assert.ok(summaries[0].includes("npm test"), "exec summary is the target first line");
    assert.equal(summaries[0].includes("npm run build"), false, "exec summary truncates later lines");
    assert.equal(summaries[1], "src/a.ts", "write summary is the plain path without a diff");
    assert.equal(summaries[2], "src/b.ts modified", "edit summary names the path as modified");
    assert.equal(summaries[3], "src/c.ts", "read summary is the path");

    const pillOf = (i: number) => rows[i].querySelector(".wb-exit-pill");
    assert.equal(pillOf(0)?.textContent, "✓ exit 0", "exit 0 renders the subtle pill");
    assert.equal(pillOf(0)?.classList.contains("is-ok"), true);
    assert.equal(pillOf(2)?.textContent, "Failed", "error renders the danger Failed pill");
    assert.equal(pillOf(2)?.classList.contains("is-fail"), true);
    assert.equal(pillOf(3)?.textContent, "running", "unfinished call renders running");
    assert.equal(pillOf(5)?.textContent, "exit 3", "nonzero exit renders its status");
    assert.equal(pillOf(5)?.classList.contains("is-fail"), true);

    // Collapsed by default; expanding shows the full persisted record.
    assert.equal(view.container.querySelector(".tc-drawer"), null, "drawers start collapsed");
    const expandBtn = rows[0].querySelector(".tc-expand") as HTMLButtonElement;
    assert.equal(expandBtn.getAttribute("aria-expanded"), "false");
    dom.fireEvent.click(expandBtn);
    await dom.flush(10);
    assert.equal(expandBtn.getAttribute("aria-expanded"), "true");
    const drawer = view.container.querySelector(".tc-drawer")!;
    assert.ok(drawer, "drawer renders on expand");
    const drawerText = drawer.textContent || "";
    assert.ok(drawerText.includes("npm test"), "drawer shows the full command");
    assert.ok(drawerText.includes("npm run build"), "drawer shows every command line");
    assert.ok(drawerText.includes("session.exec"), "drawer shows the stored tool name");
    assert.ok(drawerText.includes("Started"), "drawer shows the start time");
    assert.ok(drawerText.includes("Finished"), "drawer shows the finish time");
    assert.ok(drawerText.includes("Duration"), "drawer shows the duration");
    assert.ok(drawerText.includes("1.5s"), "drawer formats the persisted duration");
    assert.ok(drawerText.includes("Exit"), "drawer shows the exit status");
    // Tool output is not persisted on the record, so the drawer must never
    // invent an output section.
    assert.equal(/stdout|stderr|output/i.test(drawerText), false, "drawer carries no fabricated output text");
  } finally {
    await dom.cleanup();
  }
});

test("session detail activity type pills (ENC-1015): Exec/Edit/Process filter ANDed with the status filter", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const at = (msAgo: number) => new Date(now - msAgo).toISOString();
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      completion: null,
      tool_calls: [
        { call_id: "c1", tool: "session.exec", target: "npm test", started_at: at(600_000), finished_at: at(599_000), exit_status: 1 },
        { call_id: "c2", tool: "session.write", target: "src/a.ts", started_at: at(500_000), finished_at: at(499_000), exit_status: 0 },
        { call_id: "c3", tool: "session.edit", target: "src/b.ts", started_at: at(400_000), finished_at: at(399_000), exit_status: 0 },
        { call_id: "c4", tool: "session.read", target: "src/c.ts", started_at: at(300_000), finished_at: at(299_000), exit_status: 0 },
        { call_id: "c5", tool: "session.process_kill", target: "proc-1", started_at: at(200_000), finished_at: at(199_000), exit_status: 0 },
      ],
    }),
  );
  try {
    const rowBadges = () =>
      Array.from(view.container.querySelectorAll(".tc-row .tc-badge")).map((b) => b.textContent);
    const pill = (name: RegExp) => view.getByRole("button", { name });

    const toolbar = view.container.querySelector(".wb-activity-toolbar")!;
    assert.ok(toolbar, "single toolbar container renders");
    assert.ok(toolbar.querySelector("#tc-search"), "toolbar contains the search input");
    assert.ok((toolbar.textContent || "").includes("Failed (1)"), "toolbar contains the Failed toggle");
    assert.ok((toolbar.textContent || "").includes("Running"), "toolbar contains the Running toggle");
    assert.ok((toolbar.textContent || "").includes("Oldest first"), "toolbar contains the direction toggle");
    assert.ok(pill(/Oldest first/).querySelector(".toolbar-sort-arrow"), "Tool Calls sort toggle carries a direction arrow");
    assert.ok(pill(/^Failed \(/).querySelector("svg"), "Failed pill carries an icon");
    assert.ok(pill(/^Running$/).querySelector("svg"), "Running pill carries an icon");
    assert.equal(pill(/^All$/).querySelector("svg"), null, "status All pill carries no icon");
    assert.ok(pill(/Exec \(1\)/).querySelector("svg"), "Exec pill carries an icon");
    assert.ok(pill(/Edit \(2\)/).querySelector("svg"), "Edit pill carries an icon");
    assert.ok(pill(/Process \(1\)/).querySelector("svg"), "Process pill carries an icon");
    assert.equal(pill(/All \(5\)/).querySelector("svg"), null, "type All pill carries no icon");
    assert.ok(pill(/All \(5\)/), "All type pill carries the total count");
    assert.ok(pill(/Exec \(1\)/), "Exec type pill carries its count");
    assert.ok(pill(/Edit \(2\)/), "Edit type pill counts write plus edit");
    assert.ok(pill(/Process \(1\)/), "Process type pill counts process tools");

    dom.fireEvent.click(pill(/Edit \(2\)/));
    await dom.flush(10);
    assert.deepEqual(rowBadges(), ["write", "edit"], "Edit pill keeps write and edit rows only");

    dom.fireEvent.click(pill(/Exec \(1\)/));
    await dom.flush(10);
    assert.deepEqual(rowBadges(), ["exec"], "Exec pill keeps exec rows only");

    dom.fireEvent.click(pill(/Process \(1\)/));
    await dom.flush(10);
    assert.deepEqual(rowBadges(), ["proc"], "Process pill keeps process rows only");

    // ANDed with the existing status filter: Failed narrows the Exec pill to nothing.
    dom.fireEvent.click(pill(/Exec \(1\)/));
    dom.fireEvent.click(pill(/^Failed \(/));
    await dom.flush(10);
    assert.deepEqual(rowBadges(), ["exec"], "Failed status keeps the failed exec row");
    dom.fireEvent.click(pill(/Edit \(2\)/));
    await dom.flush(10);
    assert.equal(view.container.querySelectorAll(".tc-row").length, 0, "Edit plus Failed matches no rows");

    dom.fireEvent.click(pill(/All \(5\)/));
    dom.fireEvent.click(pill(/^All$/));
    await dom.flush(10);
    assert.equal(view.container.querySelectorAll(".tc-row").length, 5, "clearing both filters restores every row");
  } finally {
    await dom.cleanup();
  }
});

test("session detail jump to latest (ENC-1015): live pill, button only when scrolled up, click scrolls to bottom", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const at = (msAgo: number) => new Date(now - msAgo).toISOString();
  const makeDetail = (live: boolean) =>
    detailFixture({
      status: "running",
      live,
      completion: null,
      created_at: at(600_000),
      last_activity_at: at(60_000),
      tool_calls: [
        { call_id: "c1", tool: "session.exec", target: "one", started_at: at(300_000), finished_at: at(299_000), exit_status: 0 },
        { call_id: "c2", tool: "session.exec", target: "two", started_at: at(200_000), finished_at: at(199_000), exit_status: 0 },
      ],
    });

  const live = await renderSessionDetail(makeDetail(true));
  try {
    const panel = live.view.container.querySelector(".wb-feed") as HTMLElement;
    assert.ok(panel, "tool calls feed renders");
    assert.ok((live.view.container.querySelector(".wb-live-pill")?.textContent || "").includes("Live"), "live sessions show the Live pill");
    assert.equal(live.view.container.querySelector(".wb-jump"), null, "no jump button while at the bottom");

    let scrollTopVal = 0;
    const scrollToCalls: Array<Record<string, unknown>> = [];
    Object.defineProperty(panel, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(panel, "clientHeight", { value: 200, configurable: true });
    Object.defineProperty(panel, "scrollTop", {
      get: () => scrollTopVal,
      set: (v: number) => {
        scrollTopVal = v;
      },
      configurable: true,
    });
    (panel as unknown as { scrollTo: (opts: Record<string, unknown>) => void }).scrollTo = (opts) => {
      scrollToCalls.push(opts);
    };

    // Near the bottom (within 80px of the end) the button stays hidden.
    scrollTopVal = 850;
    panel.dispatchEvent(new live.dom.win.Event("scroll", { bubbles: true }) as unknown as Event);
    await live.dom.flush(20);
    assert.equal(live.view.container.querySelector(".wb-jump"), null, "no jump button while at the bottom");

    scrollTopVal = 0;
    panel.dispatchEvent(new live.dom.win.Event("scroll", { bubbles: true }) as unknown as Event);
    await live.dom.flush(20);
    const jump = live.view.container.querySelector(".wb-jump") as HTMLButtonElement;
    assert.ok(jump, "scrolled-up live pane shows Jump to latest");

    live.dom.fireEvent.click(jump);
    await live.dom.flush(10);
    assert.deepEqual(scrollToCalls, [{ top: 1000, behavior: "smooth" }], "click scrolls the pane to its bottom");
  } finally {
    await live.dom.cleanup();
  }

  const historical = await renderSessionDetail(makeDetail(false));
  try {
    assert.equal(historical.view.container.querySelector(".wb-live-pill"), null, "historical sessions show no Live pill");
    assert.equal(historical.view.container.querySelector(".wb-jump"), null, "historical sessions show no jump button");
  } finally {
    await historical.dom.cleanup();
  }
});

test("session detail rail (ENC-1015): todo progress, sprite row env link, details grid, Events tab, vault secrets", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const at = (msAgo: number) => new Date(now - msAgo).toISOString();
  const fetchedPaths: string[] = [];
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      environment: "android-env",
      provider: "sprites",
      project: "demo",
      completion: null,
      todos: [
        { text: "first", status: "done" },
        { text: "second", status: "in_progress" },
      ],
    }),
    {
      fetchedPaths,
      events: [
        { seq: 1, type: "session.created", ts: at(7_200_000), payload: { project: "demo" } },
        { seq: 2, type: "tool_call.started", ts: at(3_600_000), payload: {} },
        { seq: 3, type: "intent.note_left", ts: at(1_800_000) },
      ],
    },
  );
  try {
    const rail = view.container.querySelector(".session-rail")!;
    assert.ok(rail, "rail renders");
    const railText = rail.textContent || "";

    // Todos: count label plus progress bar already carried by the section.
    assert.ok(railText.includes("Todos"), "rail shows todos");
    assert.equal(rail.querySelector(".wb-todo-count")?.textContent, "1/2", "todo count label shows done/total");
    const bar = rail.querySelector(".todo-progress-bar") as HTMLElement;
    assert.equal(bar.style.width, "50%", "todo progress bar reflects completions");

    // Sprite row: provider, live state, environment link.
    const sprite = rail.querySelector(".wb-sprite-row")!;
    assert.ok((sprite.textContent || "").includes("sprites"), "sprite row shows the provider");
    assert.ok((sprite.textContent || "").includes("Historical"), "sprite row shows the live state");
    const envLink = sprite.querySelector('a[href="/environments/android-env"]')!;
    assert.ok(envLink, "sprite row links the environment");

    // Details grid.
    assert.ok(railText.includes("Session details"), "rail shows session details");
    assert.ok(railText.includes("demo"), "details grid shows the project");
    const idCell = Array.from(rail.querySelectorAll(".rail-kv-row")).find(
      (r) => r.querySelector("dt")?.textContent === "Session",
    );
    assert.equal(idCell?.querySelector("dd")?.textContent, "test-det", "details grid shows the short session id");
    assert.equal(idCell?.querySelector("dd")?.getAttribute("title"), "test-detail-1", "short id carries the full id in title");

    // Vault secrets preserved below the details.
    assert.ok(railText.includes("Vault secrets"), "rail shows vault secrets");
    assert.ok(railText.includes("vault pull"), "vault section keeps its bound-environment copy");

    // Events moved out of the rail into its own tab (ENC-1015 pass 3).
    assert.equal((rail.textContent || "").includes("Recent events"), false, "rail carries no recent events section");
    assert.equal(rail.querySelector("#session-event-log"), null, "rail carries no event log anchor");
    assert.equal(view.container.querySelector("#wb-panel-events"), null, "Events panel stays hidden until its tab opens");
    // Mount preload still fetches the log once per session.
    assert.deepEqual(
      fetchedPaths,
      ["/api/sessions/test-detail-1", "/api/sessions/test-detail-1/events"],
      "mount preload fetches detail plus events",
    );

    const tabIds = Array.from(view.container.querySelectorAll('[role="tab"]')).map((t) => t.id);
    assert.deepEqual(
      tabIds,
      ["wb-tab-toolcalls", "wb-tab-events", "wb-tab-messages", "wb-tab-files", "wb-tab-processes", "wb-tab-notes"],
      "tab order is Tool Calls, Events, Messages, Files, Processes, Notes & Summary",
    );
    const eventsTab = view.getByRole("tab", { name: /Events/ });
    assert.equal(eventsTab.querySelector(".wb-tab-count")?.textContent, "3", "Events badge shows event_count");
    dom.fireEvent.click(eventsTab);
    await dom.flush(30);
    assert.equal(eventsTab.getAttribute("aria-selected"), "true", "Events tab selects on click");
    const panel = view.container.querySelector("#wb-panel-events")!;
    assert.ok(panel.querySelector("#session-event-log"), "event log anchor lives in the Events panel");
    assert.ok(
      fetchedPaths.filter((p) => p === "/api/sessions/test-detail-1/events").length >= 2,
      "opening the Events tab refetches the log",
    );

    const rows = Array.from(panel.querySelectorAll(".ev-row"));
    assert.equal(rows.length, 3, "one row per event");
    assert.equal(rows[0].querySelector(".ev-badge")?.textContent, "created", "row shows the descriptor badge");
    assert.equal(
      rows[0].querySelector(".ev-summary")?.textContent,
      "demo",
      "row summary is the human payload summary",
    );
    const timeEl = rows[0].querySelector("time")!;
    assert.equal(timeEl.getAttribute("title"), at(7_200_000), "row timestamp title is the exact event ts");
    assert.equal(rows[1].querySelector(".ev-badge")?.textContent, "tool+", "second row shows its badge");
    assert.equal(rows[1].querySelector(".ev-summary")?.textContent, "Tool call started", "empty payload summarizes from the descriptor");
    assert.equal(rows[2].querySelector(".ev-summary")?.textContent, "Note left", "missing payload summarizes from the descriptor");

    // Expand chevron reveals the pretty payload.
    assert.equal(panel.querySelector(".ev-payload"), null, "payload starts collapsed");
    const expandBtn = view.getByRole("button", { name: /Expand Session created event details/ });
    assert.equal(expandBtn.getAttribute("aria-expanded"), "false", "event row starts collapsed");
    dom.fireEvent.click(expandBtn);
    await dom.flush(10);
    assert.equal(expandBtn.getAttribute("aria-expanded"), "true", "event row expands on click");
    const payloadPre = panel.querySelector(".ev-payload")!;
    assert.ok(payloadPre.classList.contains("fade-scroll"), "payload block fades its scrollbar");
    assert.deepEqual(JSON.parse(payloadPre.textContent || ""), { project: "demo" }, "expanded payload parses to the fixture payload");

    // Missing payload expands to an empty pre instead of throwing.
    dom.fireEvent.click(rows[2].querySelector("button.tc-expand")!);
    await dom.flush(10);
    const pres = Array.from(panel.querySelectorAll(".ev-payload"));
    assert.equal(pres[pres.length - 1].textContent, "", "missing payload expands empty");
  } finally {
    await dom.cleanup();
  }
});

test("session detail Events tab (ENC-1015 pass 3): failed load offers Retry recent events and recovers", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const opts = {
    eventsFail: true,
    events: [{ seq: 1, type: "session.created", ts: new Date(now - 60_000).toISOString(), payload: { project: "demo" } }],
  };
  const { dom, view } = await renderSessionDetail(detailFixture({ completion: null }), opts);
  try {
    dom.fireEvent.click(view.getByRole("tab", { name: /Events/ }));
    await dom.flush(30);
    const panel = view.container.querySelector("#wb-panel-events")!;
    assert.ok((panel.textContent || "").includes("Load failed (events boom)"), "failed load shows the error");
    const retry = view.getByRole("button", { name: "Retry recent events" });
    opts.eventsFail = false;
    dom.fireEvent.click(retry);
    await dom.flush(30);
    assert.ok((panel.textContent || "").includes("demo"), "retry loads the log");
    assert.equal(panel.querySelector(".ev-row")?.querySelector(".ev-badge")?.textContent, "created", "rows render after retry");
  } finally {
    await dom.cleanup();
  }
});

test("session detail Events tab (ENC-1015 pass 3): zero event_count carries no badge", { timeout: 30_000 }, async () => {
  const { dom, view } = await renderSessionDetail(detailFixture({ completion: null, event_count: 0 }));
  try {
    const eventsTab = view.getByRole("tab", { name: /Events/ });
    assert.equal(eventsTab.querySelector(".wb-tab-count"), null, "no badge at zero events");
    dom.fireEvent.click(eventsTab);
    await dom.flush(10);
    const panel = view.container.querySelector("#wb-panel-events")!;
    assert.ok((panel.textContent || "").includes("No events recorded yet."), "empty log shows the muted empty state");
    assert.equal(panel.querySelector("#ev-search"), null, "no Events toolbar while the log is empty");
  } finally {
    await dom.cleanup();
  }
});

test("session detail Events tab filter (ENC-1015 pass 6): search, type popover with select-all header, sort, no-match, clearing restores", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const at = (msAgo: number) => new Date(now - msAgo).toISOString();
  const { dom, view } = await renderSessionDetail(detailFixture({ completion: null, event_count: 4 }), {
    events: [
      { seq: 1, type: "session.created", ts: at(4_000_000), payload: { project: "demo" } },
      { seq: 2, type: "tool_call.started", ts: at(3_000_000), payload: {} },
      { seq: 3, type: "session.created", ts: at(2_000_000), payload: { project: "other" } },
      { seq: 4, type: "note.added", ts: at(1_000_000), payload: { text: "hello" } },
    ],
  });
  try {
    dom.fireEvent.click(view.getByRole("tab", { name: /Events/ }));
    await dom.flush(30);
    const panel = view.container.querySelector("#wb-panel-events")!;
    const rowTypes = () =>
      Array.from(panel.querySelectorAll(".ev-row .ev-badge")).map((el) => el.textContent);
    const search = panel.querySelector("#ev-search") as HTMLElement;
    assert.ok(search, "Events toolbar shows the search input once events load");
    assert.equal(search.getAttribute("placeholder"), "Filter events by type or payload", "search placeholder names type and payload");
    assert.ok(view.getByRole("button", { name: "Oldest first" }), "sort toggle starts at Oldest first");
    assert.ok(
      view.getByRole("button", { name: "Oldest first" }).querySelector(".toolbar-sort-arrow"),
      "Events sort toggle carries a direction arrow",
    );

    const typesButton = () => view.getByRole("button", { name: "Filter by event types" });
    const typeDot = () => typesButton().querySelector(".toolbar-filter-dot");
    assert.equal(
      panel.querySelector(".wb-activity-toolbar .wb-type-pills"),
      null,
      "Events toolbar has no type pills row",
    );
    assert.ok((typesButton().textContent || "").includes("Event types"), "Event types button is present");
    assert.equal(typesButton().getAttribute("aria-haspopup"), "true", "Event types button declares a popup");
    assert.equal(typesButton().getAttribute("aria-expanded"), "false", "type popover starts closed");
    assert.equal(typeDot(), null, "no active dot in All mode");
    assert.ok(typesButton().querySelector("svg"), "Event types button carries a filter icon");
    assert.equal(panel.querySelector(".filter-menu-pop"), null, "no popover panel before opening");
    assert.deepEqual(
      rowTypes(),
      ["created", "tool+", "created", "?"],
      "default order is the fetched order",
    );

    // Search narrows on payload content.
    dom.fireEvent.change(search, { target: { value: "demo" } });
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".ev-row").length, 1, "payload search narrows to one row");
    assert.equal(rowTypes()[0], "created", "remaining row is the demo event");
    dom.fireEvent.change(search, { target: { value: "" } });
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".ev-row").length, 4, "clearing search restores rows");

    // Opening the popover shows one checkbox row per type, all checked in All mode.
    dom.fireEvent.click(typesButton());
    await dom.flush(10);
    assert.equal(typesButton().getAttribute("aria-expanded"), "true", "button reports the popover open");
    const popRows = () =>
      Array.from(panel.querySelectorAll(".filter-menu-item")).slice(1).map((el) => ({
        label: el.querySelector("span")?.textContent,
        count: el.querySelector(".filter-menu-count")?.textContent,
        checked: el.querySelector<HTMLInputElement>("input[type='checkbox']")?.checked,
      }));
    const headerCheckbox = () =>
      view.getByRole("checkbox", { name: "Select all event types" }) as HTMLInputElement;
    assert.deepEqual(
      popRows(),
      [
        { label: "Session created", count: "2", checked: true },
        { label: "Unknown event (note.added)", count: "1", checked: true },
        { label: "Tool call started", count: "1", checked: true },
      ],
      "popover rows carry counts ordered by count desc then name asc, all checked",
    );
    const headerRow = panel.querySelector(".filter-menu-pop .filter-menu-item")!;
    assert.ok(headerRow, "select-all header row renders at the top of the popover");
    assert.equal(
      panel.querySelector(".filter-menu-pop")!.firstElementChild,
      headerRow,
      "header row is the first row in the popover",
    );
    assert.equal((headerRow.textContent || "").trim(), "", "header row carries no visible text label");
    assert.equal(headerCheckbox().checked, true, "header starts checked in All mode");
    assert.equal(headerCheckbox().indeterminate, false, "header starts not indeterminate");

    // Unchecking one type hides its rows, gains the active dot, and keeps the popover open.
    dom.fireEvent.click(view.getByRole("checkbox", { name: /Session created/ }));
    await dom.flush(10);
    assert.deepEqual(rowTypes(), ["tool+", "?"], "unchecked type hides its rows");
    assert.ok(typeDot(), "active dot shows for a partial selection");
    assert.ok(panel.querySelector(".filter-menu-pop"), "toggling a checkbox does not close the popover");
    assert.equal(popRows()[0].checked, false, "unchecked type stays unchecked in the popover");
    assert.equal(headerCheckbox().indeterminate, true, "header is indeterminate after unchecking one type");
    assert.equal(headerCheckbox().checked, false, "header checked reflects the partial selection");

    // Checking it back restores every row. The selection is now an explicit
    // full set (not the null All mode), so the active dot shows.
    dom.fireEvent.click(view.getByRole("checkbox", { name: /Session created/ }));
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".ev-row").length, 4, "re-checking restores all rows");
    assert.ok(typeDot(), "active dot shows for an explicit full set");
    assert.equal(headerCheckbox().checked, true, "header checked again at the full set");
    assert.equal(headerCheckbox().indeterminate, false, "header not indeterminate at the full set");

    // Clicking the header when all-selected unchecks everything.
    dom.fireEvent.click(headerCheckbox());
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".ev-row").length, 0, "header uncheck-all leaves no event rows");
    assert.ok(
      (panel.textContent || "").includes("No events match this filter."),
      "none-selected state shows the no-match copy",
    );
    assert.equal(headerCheckbox().checked, false, "header unchecked when none selected");
    assert.equal(headerCheckbox().indeterminate, false, "header not indeterminate when none selected");
    assert.ok(typeDot(), "active dot shows for an explicit empty selection");
    assert.deepEqual(
      popRows().map((r) => r.checked),
      [false, false, false],
      "every type row is unchecked in the none state",
    );

    // Clicking the header from none re-checks all (back to the null All mode).
    dom.fireEvent.click(headerCheckbox());
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".ev-row").length, 4, "header click from none restores all rows");
    assert.equal(typeDot(), null, "active dot cleared back in All mode");
    assert.equal(headerCheckbox().checked, true, "header checked after re-checking all");

    // Clicking the header while indeterminate selects all.
    dom.fireEvent.click(view.getByRole("checkbox", { name: /Session created/ }));
    await dom.flush(10);
    assert.equal(headerCheckbox().indeterminate, true, "header indeterminate before the select-all click");
    dom.fireEvent.click(headerCheckbox());
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".ev-row").length, 4, "header click while indeterminate selects all rows");
    assert.equal(typeDot(), null, "active dot cleared after header select-all");
    assert.equal(headerCheckbox().checked, true, "header checked after select-all");
    assert.equal(headerCheckbox().indeterminate, false, "header not indeterminate after select-all");

    // From All mode, unchecking a second type excludes both.
    dom.fireEvent.click(view.getByRole("checkbox", { name: /Session created/ }));
    await dom.flush(10);
    dom.fireEvent.click(view.getByRole("checkbox", { name: /Tool call started/ }));
    await dom.flush(10);
    assert.deepEqual(rowTypes(), ["?"], "unchecking two types from All excludes both");
    assert.ok(typeDot(), "active dot shows for the single remaining type");
    dom.fireEvent.click(view.getByRole("checkbox", { name: /Session created/ }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: /Tool call started/ }));
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".ev-row").length, 4, "re-checking both restores rows");
    assert.ok(typeDot(), "active dot shows once the full set is an explicit selection");

    // Unchecking every type individually also yields the none state.
    dom.fireEvent.click(view.getByRole("checkbox", { name: /Session created/ }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: /Unknown event/ }));
    dom.fireEvent.click(view.getByRole("checkbox", { name: /Tool call started/ }));
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".ev-row").length, 0, "individual uncheck-to-none leaves no rows");
    assert.ok(typeDot(), "active dot shows after individual uncheck-to-none");
    assert.equal(headerCheckbox().checked, false, "header unchecked after individual uncheck-to-none");
    assert.equal(headerCheckbox().indeterminate, false, "header not indeterminate after individual uncheck-to-none");
    dom.fireEvent.click(headerCheckbox());
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".ev-row").length, 4, "header click restores rows from the none state");
    assert.equal(typeDot(), null, "active dot cleared back in All mode after restore");

    // Escape closes the popover.
    dom.fireEvent.keyDown(document, { key: "Escape" });
    await dom.flush(10);
    assert.equal(panel.querySelector(".filter-menu-pop"), null, "Escape closes the type popover");
    assert.equal(typesButton().getAttribute("aria-expanded"), "false", "button reports closed after Escape");

    // A second button click closes it.
    dom.fireEvent.click(typesButton());
    await dom.flush(10);
    assert.ok(panel.querySelector(".filter-menu-pop"), "popover reopens");
    dom.fireEvent.click(typesButton());
    await dom.flush(10);
    assert.equal(panel.querySelector(".filter-menu-pop"), null, "second button click closes the popover");

    // Clicking outside closes it.
    dom.fireEvent.click(typesButton());
    await dom.flush(10);
    assert.ok(panel.querySelector(".filter-menu-pop"), "popover reopened for outside-click check");
    dom.fireEvent.click(document.body);
    await dom.flush(10);
    assert.equal(panel.querySelector(".filter-menu-pop"), null, "outside click closes the popover");
    assert.equal(typesButton().getAttribute("aria-expanded"), "false", "button reports closed after outside click");

    // Sort toggle reverses row order.
    dom.fireEvent.click(view.getByRole("button", { name: "Oldest first" }));
    await dom.flush(10);
    assert.ok(view.getByRole("button", { name: "Newest first" }), "sort toggle now reads Newest first");
    assert.deepEqual(
      rowTypes(),
      ["?", "created", "tool+", "created"],
      "newest-first reverses the fetched order",
    );
    assert.equal(
      panel.querySelectorAll(".ev-row")[0].querySelector(".ev-summary")?.textContent,
      JSON.stringify({ text: "hello" }),
      "newest-first puts the last fetched event first",
    );

    // No-match copy, then clearing restores.
    const searchAgain = panel.querySelector("#ev-search") as HTMLElement;
    dom.fireEvent.change(searchAgain, { target: { value: "zzz-no-match" } });
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".ev-row").length, 0, "no-match search shows no rows");
    assert.ok((panel.textContent || "").includes("No events match this filter."), "no-match copy shows");
    assert.ok(panel.querySelector("#session-event-log"), "event log anchor survives the no-match state");
    dom.fireEvent.change(searchAgain, { target: { value: "" } });
    await dom.flush(10);
    assert.equal(panel.querySelectorAll(".ev-row").length, 4, "clearing a no-match search restores rows");
  } finally {
    await dom.cleanup();
  }
});

test("session detail rail resize (ENC-1015 pass 3): drag, clamp, dblclick reset, arrow keys over the width var", { timeout: 30_000 }, async () => {
  const { dom, view } = await renderSessionDetail(detailFixture({ completion: null }), {
    storage: { cac_detail_rail_width: "280" },
  });
  try {
    const root = view.container.querySelector(".session-workbench") as HTMLElement;
    const handle = view.container.querySelector(".session-rail-handle") as HTMLElement;
    assert.ok(handle, "resize handle renders inside the rail");
    assert.equal(handle.getAttribute("role"), "separator");
    assert.equal(handle.getAttribute("aria-orientation"), "vertical");
    assert.equal(handle.getAttribute("aria-label"), "Resize inspector panel");
    assert.equal(handle.getAttribute("tabindex"), "0");
    assert.equal(handle.getAttribute("aria-valuemin"), "240");
    assert.equal(handle.getAttribute("aria-valuemax"), "520");
    assert.equal(handle.getAttribute("aria-valuenow"), "280", "stored width initializes state");
    assert.equal(root.style.getPropertyValue("--detail-rail-width"), "280px");
    const widthVar = () => root.style.getPropertyValue("--detail-rail-width");
    const dispatchWindowPointer = (type: "pointermove" | "pointerup", clientX: number) => {
      dom.act(() => {
        dom.win.dispatchEvent(new dom.win.MouseEvent(type, { clientX, bubbles: true, cancelable: true }));
      });
    };

    // Dragging the left-edge handle left widens the rail; persist on pointerup only.
    dom.fireEvent.pointerDown(handle, { clientX: 400, button: 0 });
    dispatchWindowPointer("pointermove", 340);
    await dom.flush(15);
    assert.equal(widthVar(), "340px", "pointermove grows the rail width var live");
    assert.equal(handle.getAttribute("aria-valuenow"), "340");
    assert.equal(dom.win.document.body.classList.contains("detail-rail-resizing"), true, "body gains resizing class during drag");
    assert.equal(dom.win.localStorage.getItem("cac_detail_rail_width"), "280", "width not persisted mid-drag");
    dispatchWindowPointer("pointerup", 340);
    await dom.flush(15);
    assert.equal(dom.win.localStorage.getItem("cac_detail_rail_width"), "340", "width persisted on pointerup");
    assert.equal(dom.win.document.body.classList.contains("detail-rail-resizing"), false, "body resizing class removed on pointerup");

    // Clamps at 520 and 240.
    dom.fireEvent.pointerDown(handle, { clientX: 340, button: 0 });
    dispatchWindowPointer("pointermove", -9999);
    dispatchWindowPointer("pointerup", -9999);
    await dom.flush(15);
    assert.equal(widthVar(), "520px", "drag clamps at 520px");
    assert.equal(dom.win.localStorage.getItem("cac_detail_rail_width"), "520");
    dom.fireEvent.pointerDown(handle, { clientX: 520, button: 0 });
    dispatchWindowPointer("pointermove", 9999);
    dispatchWindowPointer("pointerup", 9999);
    await dom.flush(15);
    assert.equal(widthVar(), "240px", "drag clamps at 240px");
    assert.equal(dom.win.localStorage.getItem("cac_detail_rail_width"), "240");

    // Double-click resets to the 320px default and persists.
    dom.fireEvent.doubleClick(handle);
    await dom.flush(15);
    assert.equal(widthVar(), "320px", "double-click resets width");
    assert.equal(dom.win.localStorage.getItem("cac_detail_rail_width"), "320");

    // Arrow keys move the handle: Left widens, Right narrows, both persist.
    dom.fireEvent.keyDown(handle, { key: "ArrowLeft" });
    await dom.flush(15);
    assert.equal(widthVar(), "336px", "ArrowLeft widens by 16px");
    assert.equal(dom.win.localStorage.getItem("cac_detail_rail_width"), "336");
    dom.fireEvent.keyDown(handle, { key: "ArrowRight" });
    await dom.flush(15);
    assert.equal(widthVar(), "320px", "ArrowRight narrows by 16px");
    assert.equal(dom.win.localStorage.getItem("cac_detail_rail_width"), "320");
  } finally {
    await dom.cleanup();
  }
});

test("session detail rail collapse (ENC-1015 pass 3): header toggle hides the rail, persists, and restores", { timeout: 30_000 }, async () => {
  const { dom, view } = await renderSessionDetail(detailFixture({ completion: null }));
  try {
    const toggle = view.getByRole("button", { name: "Collapse inspector panel" });
    assert.equal(toggle.getAttribute("aria-expanded"), "true", "toggle starts expanded");
    assert.equal(toggle.textContent?.trim(), "", "toggle shows an icon and no visible text");
    assert.ok(toggle.querySelector("svg"), "toggle carries the panel-right icon");
    const rail = view.container.querySelector(".session-rail")!;
    assert.equal(rail.classList.contains("is-collapsed"), false, "rail starts visible");

    dom.fireEvent.click(toggle);
    await dom.flush(15);
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "toggle collapses");
    assert.equal(toggle.getAttribute("aria-label"), "Expand inspector panel", "collapsed toggle offers Expand");
    assert.ok(rail.classList.contains("is-collapsed"), "collapsed rail carries is-collapsed (display none at >=1024px in CSS)");
    assert.equal(rail.getAttribute("data-collapsed"), "true");
    assert.equal(view.container.querySelector(".session-rail-handle"), null, "handle unmounts while collapsed");
    assert.equal(dom.win.localStorage.getItem("cac_detail_rail_collapsed"), "1", "collapse persisted");

    dom.fireEvent.click(view.getByRole("button", { name: "Expand inspector panel" }));
    await dom.flush(15);
    assert.equal(rail.classList.contains("is-collapsed"), false, "second click restores the rail");
    assert.ok(view.container.querySelector(".session-rail-handle"), "handle returns with the rail");
    assert.equal(dom.win.localStorage.getItem("cac_detail_rail_collapsed"), "0", "restore persisted");
  } finally {
    await dom.cleanup();
  }

  const stored = await renderSessionDetail(detailFixture({ completion: null }), {
    storage: { cac_detail_rail_collapsed: "1" },
  });
  try {
    const rail = stored.view.container.querySelector(".session-rail")!;
    assert.ok(rail.classList.contains("is-collapsed"), "stored collapse initializes the rail collapsed");
    assert.equal(
      stored.view.getByRole("button", { name: "Expand inspector panel" }).getAttribute("aria-expanded"),
      "false",
      "stored collapse starts the toggle collapsed",
    );
  } finally {
    await stored.dom.cleanup();
  }
});

test("session detail messages panel (ENC-1015 pass 2): Agent cards, headline, bullets, code chips, clamp, empty state", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const longText = ["Headline line", "- first bullet", "• second bullet with `code-span`", "line four", "line five", "line six", "line seven"].join("\n");
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      completion: null,
      messages: [
        { ts: new Date(now - 300_000).toISOString(), text: longText },
        { ts: new Date(now - 120_000).toISOString(), text: "single line message" },
      ],
    }),
  );
  try {
    dom.fireEvent.click(view.getByRole("tab", { name: /Messages/ }));
    await dom.flush(10);
    const cards = Array.from(view.container.querySelectorAll(".msg-card"));
    assert.equal(cards.length, 2, "one card per message");
    assert.equal(cards[0].querySelector(".msg-sender-badge")?.textContent, "Agent", "card badge is always Agent");
    const timeEl = cards[0].querySelector(".msg-card-time") as HTMLElement;
    assert.ok(timeEl, "card carries a timestamp");
    assert.equal(timeEl.getAttribute("title"), new Date(now - 300_000).toISOString(), "timestamp title is the exact datetime");
    assert.match(timeEl.textContent || "", /\d+m ago/, "timestamp renders relative");
    const headline = cards[0].querySelector(".msg-line-headline");
    assert.equal(headline?.textContent, "Headline line", "first line renders as the headline");
    assert.equal(cards[1].querySelector(".msg-line-headline"), null, "single-line message has no headline line");
    const bullets = Array.from(cards[0].querySelectorAll(".msg-line-bullet"));
    assert.equal(bullets.length, 2, "dash and bullet lines render as bullet rows");
    assert.equal(cards[0].querySelector(".msg-code")?.textContent, "code-span", "backtick span renders as a code chip");
    const body = cards[0].querySelector(".msg-card-body")!;
    assert.ok(body.classList.contains("is-clamped"), "long message body starts clamped");
    const toggle = view.getByRole("button", { name: "Read more" });
    dom.fireEvent.click(toggle);
    await dom.flush(10);
    assert.equal(body.classList.contains("is-clamped"), false, "Read more expands the card");
    assert.ok(view.getByRole("button", { name: "Show less" }), "expanded card offers Show less");
  } finally {
    await dom.cleanup();
  }

  const empty = await renderSessionDetail(detailFixture({ completion: null, messages: [] }));
  try {
    empty.dom.fireEvent.click(empty.view.getByRole("tab", { name: /Messages/ }));
    await empty.dom.flush(10);
    const panel = empty.view.container.querySelector('[role="tabpanel"][aria-label="Messages"]')!;
    assert.ok((panel.textContent || "").includes("No messages yet."), "empty Messages panel shows the muted empty state");
    const messagesTab = empty.view.getByRole("tab", { name: /Messages/ });
    assert.equal((messagesTab.textContent || "").trim(), "Messages", "Messages tab carries no count when empty");
    assert.equal(panel.querySelector("#msg-search"), null, "no Messages toolbar while there are no messages");
  } finally {
    await empty.dom.cleanup();
  }
});

test("session detail messages filter (ENC-1015 pass 4): search, sort, no-match, expansion stays on its message after sorting", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const longLines = (headline: string) =>
    [headline, "line two", "line three", "line four", "line five", "line six", "line seven"].join("\n");
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      completion: null,
      messages: [
        { ts: new Date(now - 300_000).toISOString(), text: longLines("Alpha headline") },
        { ts: new Date(now - 200_000).toISOString(), text: longLines("Beta headline") },
        { ts: new Date(now - 100_000).toISOString(), text: "gamma simple" },
      ],
    }),
  );
  try {
    dom.fireEvent.click(view.getByRole("tab", { name: /Messages/ }));
    await dom.flush(10);
    const panel = view.container.querySelector('[role="tabpanel"][aria-label="Messages"]')!;
    const cards = () => Array.from(panel.querySelectorAll(".msg-card"));
    const cardTexts = () => cards().map((c) => c.textContent || "");
    const search = panel.querySelector("#msg-search") as HTMLElement;
    assert.ok(search, "Messages toolbar shows the search input when messages exist");
    assert.equal(search.getAttribute("placeholder"), "Search messages", "search placeholder");
    assert.ok(view.getByRole("button", { name: "Oldest first" }), "sort toggle starts at Oldest first");
    assert.ok(
      view.getByRole("button", { name: "Oldest first" }).querySelector(".toolbar-sort-arrow"),
      "Messages sort toggle carries a direction arrow",
    );
    assert.ok(cardTexts()[0].includes("Alpha headline"), "default order starts with the first message");
    assert.ok(cardTexts()[1].includes("Beta headline"), "default order keeps the second message second");

    // Search narrows cards.
    dom.fireEvent.change(search, { target: { value: "beta" } });
    await dom.flush(10);
    assert.equal(cards().length, 1, "search narrows to the matching card");
    assert.ok(cardTexts()[0].includes("Beta headline"), "remaining card is Beta");
    dom.fireEvent.change(search, { target: { value: "" } });
    await dom.flush(10);
    assert.equal(cards().length, 3, "clearing search restores every card");

    // Sort toggle reverses card order.
    dom.fireEvent.click(view.getByRole("button", { name: "Oldest first" }));
    await dom.flush(10);
    assert.ok(view.getByRole("button", { name: "Newest first" }), "sort toggle now reads Newest first");
    assert.ok(cardTexts()[0].includes("gamma simple"), "newest-first puts the last message first");
    assert.ok(cardTexts()[1].includes("Beta headline"), "newest-first puts Beta second");
    assert.ok(cardTexts()[2].includes("Alpha headline"), "newest-first puts Alpha last");

    // Expansion stays attached to Alpha after sorting: its Read more is now on the last card.
    const alphaCard = cards()[2];
    const alphaToggle = Array.from(alphaCard.querySelectorAll("button")).find(
      (b) => b.textContent === "Read more",
    )!;
    assert.ok(alphaToggle, "Alpha card offers Read more after sorting");
    dom.fireEvent.click(alphaToggle);
    await dom.flush(10);
    const after = cards();
    assert.ok(
      after[2].querySelector(".msg-card-body")!.classList.contains("is-clamped") === false,
      "Read more after sorting expands Alpha itself",
    );
    assert.ok(
      after[1].querySelector(".msg-card-body")!.classList.contains("is-clamped"),
      "Beta stays clamped when Alpha expands after sorting",
    );
    assert.ok(
      Array.from(after[2].querySelectorAll("button")).some((b) => b.textContent === "Show less"),
      "expanded Alpha offers Show less",
    );

    // No-match copy, then clearing restores.
    const searchAgain = panel.querySelector("#msg-search") as HTMLElement;
    dom.fireEvent.change(searchAgain, { target: { value: "zzz-no-match" } });
    await dom.flush(10);
    assert.equal(cards().length, 0, "no-match search shows no cards");
    assert.ok((panel.textContent || "").includes("No messages match this search."), "no-match copy shows");
    dom.fireEvent.change(searchAgain, { target: { value: "" } });
    await dom.flush(10);
    assert.equal(cards().length, 3, "clearing a no-match search restores cards");
  } finally {
    await dom.cleanup();
  }
});

test("session detail todos all done (ENC-1015 pass 2): collapsed behind Show completed, expands on click", { timeout: 30_000 }, async () => {
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      completion: null,
      todos: [
        { text: "alpha done", status: "done" },
        { text: "beta done", status: "done" },
      ],
    }),
  );
  try {
    const rail = view.container.querySelector(".session-rail")!;
    assert.equal(rail.querySelector(".wb-todo-count")?.textContent, "2/2", "todo count shows done over total");
    assert.equal(rail.querySelectorAll(".todo-item").length, 0, "all-done rows start hidden");
    const toggle = view.getByRole("button", { name: "Show completed (2)" });
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "toggle starts collapsed");
    dom.fireEvent.click(toggle);
    await dom.flush(10);
    assert.equal(rail.querySelectorAll(".todo-item").length, 2, "expanding shows the completed rows");
    assert.ok(rail.querySelector(".todo-done"), "done rows carry the done class");
    assert.ok((rail.querySelector(".todo-done .todo-ind")?.textContent || "").includes("✓"), "done rows carry the check glyph");
  } finally {
    await dom.cleanup();
  }
});

test("session detail workbench CSS (ENC-1015 pass 2 + pass 3): one scroller per panel, tabbar fade, rail resize and collapse, locked height chain", async () => {
  assert.equal(/\.wb-tabbar\s*\{[^}]*position:\s*sticky/.test(DASHBOARD_CSS), false, "tabbar is not sticky");
  assert.equal(/\.wb-activity-toolbar\s*\{[^}]*position:\s*sticky/.test(DASHBOARD_CSS), false, "toolbar is not sticky");
  assert.match(DASHBOARD_CSS, /\.wb-feed\s*\{[^}]*overflow-y:\s*auto/, "feed scrolls internally");
  assert.match(DASHBOARD_CSS, /\.wb-panel-body\s*\{[^}]*overflow-y:\s*auto/, "panel bodies scroll internally");
  assert.match(DASHBOARD_CSS, /\.fade-scroll\s*\{[^}]*scrollbar-width:\s*thin/, "fade-scroll utility exists");
  assert.match(DASHBOARD_CSS, /\.fade-scroll::-webkit-scrollbar\s*\{[^}]*height:\s*8px/, "fade-scroll covers the horizontal scrollbar too");
  assert.match(DASHBOARD_CSS, /\.rail-kv\s*\{[^}]*grid-template-columns:\s*1fr 1fr/, "details render as a two column grid");
  assert.match(DASHBOARD_CSS, /\.wb-todos-scroll\s*\{[^}]*max-height:\s*42vh/, "todo list is capped in a scroll container");
  assert.match(DASHBOARD_CSS, /\.session-workbench\s*\{[^}]*height:\s*calc\(100dvh - 48px\)/, "workbench height math is unchanged");
  assert.match(DASHBOARD_CSS, /\.wb-feed-wrap\s*\{[^}]*position:\s*relative/, "feed wrap anchors the jump button");

  // Phantom scrollbar fix (pass 3): the tabbar declares overflow-x auto, which
  // computes overflow-y to auto and rendered a native vertical thumb over the
  // one-row tab strip. Pin overflow-y hidden; the fade-scroll class on the
  // element (asserted in the DOM below) fades the horizontal thumb.
  assert.match(DASHBOARD_CSS, /\.wb-tabbar\s*\{[^}]*overflow-x:\s*auto[^}]*overflow-y:\s*hidden/, "tabbar cannot scroll vertically");
  assert.match(DASHBOARD_CSS, /\.ev-payload\s*\{[^}]*overflow-x:\s*auto/, "event payload scrolls horizontally");
  assert.match(DASHBOARD_CSS, /\.ev-drawer \.tc-drawer-fields dt\s*\{[^}]*flex:\s*0 1 188px[^}]*min-width:\s*0[^}]*white-space:\s*nowrap[^}]*overflow-wrap:\s*anywhere/, "event drawer labels keep one line in the widened shrinkable 188px column (ENC-1139)");
  assert.match(DASHBOARD_CSS, /@media \(max-width:\s*640px\)\s*\{\s*\.ev-drawer \.tc-drawer-fields dt\s*\{[^}]*flex:\s*0 1 112px[^}]*white-space:\s*normal/, "event drawer labels shrink and wrap on narrow viewports (ENC-1139)");
  assert.match(DASHBOARD_CSS, /\.tc-drawer-fields dt\s*\{[^}]*flex:\s*0 0 64px/, "tool-call drawer labels keep the short 64px column (ENC-1139)");
  assert.doesNotMatch(DASHBOARD_CSS, /\.env-page \.env-card\s*\{[^}]*padding:/, "no redundant .env-page .env-card padding override duplicates the canonical .env-card rule (ENC-1136)");
  assert.match(DASHBOARD_CSS, /^\s*\.env-card\s*\{[^}]*padding:\s*16px 18px/m, "base env-card padding is 16px 18px (ENC-1136)");
  assert.match(DASHBOARD_CSS, /@media \(max-width: 640px\) \{[\s\S]*?\.env-card \{ padding: 16px 18px; \}/, "mobile env-card padding stays 16px 18px so cards keep >=16px padding at every width (ENC-1136)");
  assert.match(DASHBOARD_CSS, /\.diff-block\s*\{[^}]*overflow-x:\s*auto/, "diff block scrolls horizontally");

  // Height chain at desktop width: the detail main column is locked to the
  // viewport height so the document itself never scrolls.
  assert.match(
    DASHBOARD_CSS,
    /\.main-column:has\(> main > \.session-workbench\)\s*\{[^}]*height:\s*100dvh[^}]*overflow:\s*hidden/,
    "detail main column fills the viewport and clips",
  );
  assert.match(DASHBOARD_CSS, /\.wb-body\s*\{[^}]*min-height:\s*0/, "wb-body can shrink inside the workbench");
  assert.match(DASHBOARD_CSS, /\.session-rail\s*\{[^}]*min-height:\s*0/, "rail can shrink inside wb-body");

  // Rail resize handle mirrors the sidebar handle values.
  assert.match(DASHBOARD_CSS, /\.session-rail-handle\s*\{[^}]*left:\s*-6px[^}]*width:\s*12px[^}]*cursor:\s*col-resize/, "rail handle straddles the rail left edge");
  assert.match(DASHBOARD_CSS, /\.session-rail-handle:hover::after[^{]*\{[^}]*background:\s*var\(--accent-base\)/, "rail handle line shows on hover");
  assert.match(DASHBOARD_CSS, /body\.detail-rail-resizing\s*\{[^}]*user-select:\s*none/, "drag locks text selection");
  assert.match(DASHBOARD_CSS, /\.session-rail\s*\{[^}]*flex:\s*0 0 var\(--detail-rail-width/, "rail width rides the workbench var");
  assert.match(DASHBOARD_CSS, /\.session-rail\.is-collapsed\s*\{[^}]*display:\s*none/, "collapsed rail hides at desktop width");
  assert.ok(DASHBOARD_CSS.includes(".session-rail.is-collapsed { display: block; }"), "collapsed rail stays visible in the stacked layout");
  assert.ok(DASHBOARD_CSS.includes(".session-rail-handle { display: none; }"), "rail handle hidden below 1024px");
  assert.ok(DASHBOARD_CSS.includes(".wb-rail-toggle { display: none; }"), "rail toggle hidden below 1024px");
  assert.match(DASHBOARD_CSS, /button\.wb-file-call\s*\{[^}]*appearance:\s*none[^}]*border-radius:\s*6px[^}]*min-height:\s*0/, "clickable file-call rows reset the global button pill chrome");
  assert.ok(DASHBOARD_CSS.includes("button.wb-file-call:hover { background: var(--surface-3); }"), "clickable file-call rows keep a hover affordance");

  // DOM side: the tabbar wears fade-scroll, and Tool Calls has exactly one
  // vertical scroller (the feed) with no panel-body wrapper around it.
  const { dom, view } = await renderSessionDetail(detailFixture({ completion: null }));
  try {
    const tabbar = view.container.querySelector(".wb-tabbar")!;
    assert.ok(tabbar.classList.contains("fade-scroll"), "tabbar fades its horizontal scrollbar");
    const toolsPanel = view.container.querySelector("#wb-panel-toolcalls")!;
    assert.equal(toolsPanel.querySelector(".wb-panel-body"), null, "Tool Calls panel has no panel-body scroller");
    const feed = toolsPanel.querySelector(".wb-feed")!;
    assert.ok(feed.classList.contains("fade-scroll"), "feed is the Tool Calls scroller and fades");
    assert.equal(toolsPanel.querySelector(".wb-feed-wrap .wb-feed-wrap"), null, "feed wrap does not nest a second feed");
  } finally {
    await dom.cleanup();
  }
});

test("session detail archive flow (ENC-1015): header Archive session posts and Copy ID pill shows the short id", { timeout: 30_000 }, async () => {
  const posts: string[] = [];
  const { dom, view } = await renderSessionDetail(detailFixture({}), { posts });
  try {
    const copyBtn = view.getByRole("button", { name: /^Copy ID test-det$/ });
    assert.equal(copyBtn.getAttribute("title"), "test-detail-1", "Copy ID pill carries the full id as title");
    assert.ok(copyBtn.classList.contains("wb-copy-pill"), "Copy ID renders as the mono pill");

    dom.fireEvent.click(view.getByRole("button", { name: "Archive session" }));
    await dom.flush(30);
    assert.deepEqual(posts, ["/api/sessions/test-detail-1/archive"], "Archive session posts to the archive route");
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
    { session_id: "eeee55556666", title: null, kind: "run", project: "beta", environment: "env-two", provider: "local", status: "completing", live: false, created_at: "2026-12-06T07:00:00Z", last_activity_at: "2026-12-06T08:00:00Z", event_count: 3 },
  ];
  const categoryOf = (s: PagedRow): string =>
    s.status === "waiting" ? "waiting" : s.status === "completing" ? "completing" : s.status === "done" ? "done" : s.status === "failed" ? "failed" : s.status === "stopped" ? "stopped" : "active";
  const facets = {
    status: { active: 3, waiting: 0, completing: 2, done: 7, failed: 0, stopped: 0 },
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
            session_total: 5,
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
    assert.ok(heading.includes("5 sessions"), `heading uses envelope session_total (got: ${heading})`);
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
    const funnelCountFor = (text: string) =>
      Array.from(view.container.querySelectorAll(".filter-menu-item"))
        .find((el) => (el.textContent || "").startsWith(text))
        ?.querySelector(".filter-menu-count")?.textContent;
    assert.equal(funnelCountFor("Done"), "7", `status funnel count from facets (toolbar: ${toolbarText})`);
    assert.equal(funnelCountFor("Completing"), "2", `completing funnel count from facets (toolbar: ${toolbarText})`);
    assert.equal(funnelCountFor("Archived"), "4", `archived funnel count from facets (toolbar: ${toolbarText})`);
    assert.ok(statusMenuText.length >= 0);
    dom.fireEvent.click(statusBtn);
    await dom.flush(10);
    const envBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === "Filter by environment",
    )!;
    dom.fireEvent.click(envBtn);
    await dom.flush(10);
    assert.equal(funnelCountFor("env-two"), "9", "environment funnel count from facets");
    dom.fireEvent.click(envBtn);
    await dom.flush(10);

    // Load more appends the next offset, deduped by session_id.
    const loadMore = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Load more");
    assert.ok(loadMore, "load more button shows while loaded < total");
    dom.fireEvent.click(loadMore);
    await dom.flush(30);
    assert.ok(gets.some((g) => g.includes("offset=2")), "load more fetches offset=loaded count");
    assert.deepEqual(rowHrefs(), ["/sessions/aaaa11112222", "/sessions/bbbb22223333", "/sessions/cccc33334444"], "append dedupes the shifted duplicate");

    // A filter change resets to offset 0 with the new params. Via the
    // status menu: uncheck All, then check Done (Done-only).
    const sessMenuInput = (text: string) => {
      const item = Array.from(view.container.querySelectorAll(".filter-menu-item")).find((el) =>
        (el.textContent || "").includes(text),
      );
      assert.ok(item, `filter menu item "${text}" renders`);
      const input = item.querySelector("input");
      assert.ok(input, `filter menu item "${text}" carries an input`);
      return input;
    };
    dom.fireEvent.click(statusBtn);
    await dom.flush(10);
    dom.fireEvent.click(sessMenuInput("All"));
    await dom.flush(10);
    dom.fireEvent.click(sessMenuInput("Done"));
    await dom.flush(30);
    const lastGet = gets[gets.length - 1];
    assert.ok(lastGet.includes("offset=0") && lastGet.includes("status=done"), `filter change resets paging (got: ${lastGet})`);
    assert.deepEqual(rowHrefs(), ["/sessions/bbbb22223333", "/sessions/cccc33334444"]);

    // Archive finished: envelope count as a badge beside the verb, one
    // bulk POST, toast carries the returned count.
    const archiveBtn = Array.from(view.container.querySelectorAll("button")).find(
      (b) => (b.textContent || "").startsWith("Archive finished"),
    );
    assert.ok(archiveBtn, "archive finished button renders");
    assert.equal(
      archiveBtn.querySelector(".count-badge")?.textContent,
      "2",
      "archive finished carries the envelope archivable_total as a badge",
    );
    dom.fireEvent.click(archiveBtn);
    await dom.flush(10);
    assert.ok((view.container.textContent || "").includes("Archive 2 finished sessions?"), "confirm prompt carries the count");
    const confirmBtn = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Archive all");
    assert.ok(confirmBtn, "archive all confirm button renders");
    dom.fireEvent.click(confirmBtn);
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
    dom.fireEvent.click(loadMore);
    await dom.flush(30);
    assert.ok(gets.some((g) => g.includes("scope=all") && g.includes("offset=2")), "hooks load more fetches the next offset");
    assert.equal(view.container.querySelectorAll(".system-table tbody tr").length, 4, "load more appends the second page");

    const markAll = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === "Mark all delivered");
    assert.ok(markAll, "mark all button renders");
    dom.fireEvent.click(markAll);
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

function uiToolCall(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    call_id: "call-1",
    tool: "session.exec",
    target: "gradle build",
    started_at: new Date(now - 3_600_000).toISOString(),
    finished_at: new Date(now - 3_599_000).toISOString(),
    exit_status: 0,
    ...overrides,
  };
}

function uiProcess(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    process_id: "proc-1",
    command: "sleep 60",
    pid: 4242,
    started_at: new Date(now - 3_600_000).toISOString(),
    exited_at: new Date(now - 3_540_000).toISOString(),
    exit_code: 0,
    ...overrides,
  };
}

function buttonByLabel(container: ParentNode, label: string): Element {
  const btn = Array.from(container.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === label);
  assert.ok(btn, `button with aria-label "${label}" renders`);
  return btn;
}

test("session detail URL seeding (ENC-1015): tab params seed panels and filters", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const procRender = await renderSessionDetail(
    detailFixture({ completion: null, processes: [uiProcess()] }),
    { urlSearch: "?tab=processes" },
  );
  try {
    assert.equal(procRender.view.getByRole("tab", { name: /Processes/ }).getAttribute("aria-selected"), "true", "processes tab seeds active");
    assert.ok(procRender.view.container.querySelector('[role="tabpanel"][aria-label="Processes"]'), "processes panel renders");
  } finally {
    await procRender.dom.cleanup();
  }

  const tcRender = await renderSessionDetail(
    detailFixture({
      completion: null,
      tool_calls: [
        uiToolCall({ call_id: "c-fail", target: "gradle build", exit_status: 1, error: "boom" }),
        uiToolCall({ call_id: "c-ok", tool: "session.write", target: "src/zzz-unique.ts" }),
      ],
    }),
    { urlSearch: "?tab=tool-calls&q=gradle&status=failed&type=exec" },
  );
  try {
    const search = tcRender.view.container.querySelector("#tc-search") as HTMLInputElement;
    assert.equal(search.value, "gradle", "tc query seeds from q");
    const panel = tcRender.view.container.querySelector('[role="tabpanel"][aria-label="Tool Calls"]')!;
    assert.ok((panel.textContent || "").includes("gradle build"), "matching exec call shows");
    assert.equal((panel.textContent || "").includes("zzz-unique"), false, "non-matching write call filtered out");
    const pressed = Array.from(panel.querySelectorAll("button")).filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent || "");
    assert.ok(pressed.some((t) => t.includes("Failed")), "failed status pill pressed");
    assert.ok(pressed.some((t) => t.includes("Exec")), "exec type pill pressed");
  } finally {
    await tcRender.dom.cleanup();
  }

  const evRender = await renderSessionDetail(detailFixture({ completion: null, event_count: 3 }), {
    urlSearch: "?tab=events&type=tool_call.finished,process.started",
    events: [
      { seq: 1, type: "tool_call.finished", ts: new Date(now - 1_000).toISOString(), payload: { call_id: "c1" } },
      { seq: 2, type: "process.started", ts: new Date(now - 2_000).toISOString(), payload: { process_id: "p1" } },
      { seq: 3, type: "session.created", ts: new Date(now - 3_000).toISOString(), payload: {} },
    ],
  });
  try {
    const panel = evRender.view.container.querySelector('[role="tabpanel"][aria-label="Events"]')!;
    assert.ok(panel, "events panel renders from seeded tab");
    const dot = panel.querySelector("#wb-panel-events .toolbar-filter-btn .toolbar-filter-dot");
    assert.ok(dot, "event type filter shows the active dot for seeded types");
    assert.equal(panel.querySelectorAll(".ev-row").length, 2, "events filtered to seeded types");
  } finally {
    await evRender.dom.cleanup();
  }

  const msgRender = await renderSessionDetail(
    detailFixture({
      completion: null,
      messages: [
        { ts: new Date(now - 5_000).toISOString(), text: "hello from the agent" },
        { ts: new Date(now - 4_000).toISOString(), text: "unrelated words" },
      ],
    }),
    { urlSearch: "?tab=messages&q=hello" },
  );
  try {
    const search = msgRender.view.container.querySelector("#msg-search") as HTMLInputElement;
    assert.equal(search.value, "hello", "message query seeds from q");
    const panel = msgRender.view.container.querySelector('[role="tabpanel"][aria-label="Messages"]')!;
    assert.ok((panel.textContent || "").includes("hello from the agent"), "matching message shows");
    assert.equal((panel.textContent || "").includes("unrelated words"), false, "non-matching message filtered out");
  } finally {
    await msgRender.dom.cleanup();
  }
});

test("session detail URL focus (ENC-1015): call, process, and event focus expand and highlight rows", { timeout: 30_000 }, async () => {
  const callRender = await renderSessionDetail(
    detailFixture({ completion: null, tool_calls: [uiToolCall({ call_id: "call-42" })] }),
    { urlSearch: "?focus=call-42" },
  );
  try {
    assert.equal(callRender.view.getByRole("tab", { name: /Tool Calls/ }).getAttribute("aria-selected"), "true", "call focus selects toolcalls");
    const row = callRender.view.container.querySelector("#tc-row-call-42");
    assert.ok(row, "tool call row carries its anchor id");
    assert.ok(row.classList.contains("wb-focus-target"), "focused tool call row is highlighted");
    assert.ok(row.querySelector(".tc-drawer"), "focused tool call row expands its drawer");
  } finally {
    await callRender.dom.cleanup();
  }

  const procRender = await renderSessionDetail(
    detailFixture({ completion: null, processes: [uiProcess({ process_id: "proc-9" })] }),
    { urlSearch: "?focus=proc-9" },
  );
  try {
    assert.equal(procRender.view.getByRole("tab", { name: /Processes/ }).getAttribute("aria-selected"), "true", "process focus selects processes");
    const row = procRender.view.container.querySelector("#proc-row-proc-9");
    assert.ok(row, "process row carries its anchor id");
    assert.ok(row.classList.contains("wb-focus-target"), "focused process row is highlighted");
    assert.ok((row.querySelector(".wb-proc-drawer")?.textContent || "").includes("sleep 60"), "focused process row expands its drawer");
  } finally {
    await procRender.dom.cleanup();
  }

  const evRender = await renderSessionDetail(detailFixture({ completion: null, event_count: 1 }), {
    urlSearch: "?focus=ev-7",
    events: [
      { seq: 7, type: "tool_call.finished", ts: new Date(Date.now() - 1_000).toISOString(), payload: { call_id: "call-42" } },
    ],
  });
  try {
    assert.equal(evRender.view.getByRole("tab", { name: /Events/ }).getAttribute("aria-selected"), "true", "event focus selects events");
    const row = evRender.view.container.querySelector("#ev-row-7");
    assert.ok(row, "event row carries its anchor id");
    assert.ok(row.classList.contains("wb-focus-target"), "focused event row is highlighted");
    assert.ok((row.querySelector(".ev-payload")?.textContent || "").includes("call-42"), "focused event row expands its payload");
  } finally {
    await evRender.dom.cleanup();
  }
});

test("session detail URL sync (ENC-1015): prop change switches tab and tab click pushes search", { timeout: 30_000 }, async () => {
  const { dom, view, draftNotesMap, toolFilterMap } = await renderSessionDetail(
    detailFixture({ completion: null, tool_calls: [uiToolCall()] }),
    { urlSearch: "?tab=tool-calls" },
  );
  try {
    view.rerender(
      React.createElement(SessionDetailPage, {
        sessionId: "test-detail-1",
        refreshTick: 0,
        urlSearch: "?tab=files",
        draftNotesMap,
        toolFilterMap,
      }),
    );
    await dom.flush(30);
    assert.equal(view.getByRole("tab", { name: /Files/ }).getAttribute("aria-selected"), "true", "new urlSearch prop switches the tab");
    dom.fireEvent.click(view.getByRole("tab", { name: /Events/ }));
    await dom.flush(20);
    assert.ok((dom.win.location.search || "").includes("tab=events"), "tab click pushes tab=events into location.search");
  } finally {
    await dom.cleanup();
  }
});

test("session detail cross-links (ENC-1015): files, starter exec, process tools, and event jumps focus target rows", { timeout: 30_000 }, async () => {
  const now = Date.now();
  const { dom, view } = await renderSessionDetail(
    detailFixture({
      completion: null,
      tool_calls: [
        uiToolCall({ call_id: "call-file", tool: "session.write", target: "src/thing.ts" }),
        uiToolCall({ call_id: "call-bg", tool: "session.exec", target: "sleep 30", process_id: "proc-bg" }),
        uiToolCall({ call_id: "call-log", tool: "session.process_log", target: "proc-bg", finished_at: new Date(now - 1_000).toISOString() }),
        uiToolCall({ call_id: "call-plain", target: "ls plain" }),
      ],
      processes: [uiProcess({ process_id: "proc-bg", command: "sleep 30" })],
    }),
    {
      events: [
        { seq: 11, type: "tool_call.finished", ts: new Date(now - 1_000).toISOString(), payload: { call_id: "call-bg" } },
        { seq: 12, type: "process.started", ts: new Date(now - 2_000).toISOString(), payload: { process_id: "proc-bg" } },
      ],
    },
  );
  try {
    const container = view.container;
    // Historical plain call: no View process button on its row.
    const plainRow = container.querySelector("#tc-row-call-plain")!;
    assert.equal(plainRow.querySelector('[aria-label^="View process"]'), null, "historical call without process_id has no View process button");
    // Starter exec row offers View process.
    uiButtonClick(dom, buttonByLabel(container, "View process proc-bg"));
    await dom.flush(30);
    const procRow = container.querySelector("#proc-row-proc-bg");
    assert.ok(procRow?.classList.contains("wb-focus-target"), "View process focuses the process row");
    // Process row offers View tool call back to the starter exec.
    uiButtonClick(dom, buttonByLabel(container, "View tool call call-bg"));
    await dom.flush(30);
    assert.ok(container.querySelector("#tc-row-call-bg")?.classList.contains("wb-focus-target"), "View tool call focuses the starter row");
    // process_log row offers View process via its target.
    uiButtonClick(dom, buttonByLabel(container.querySelector("#tc-row-call-log")!, "View process proc-bg"));
    await dom.flush(30);
    assert.ok(container.querySelector("#proc-row-proc-bg")?.classList.contains("wb-focus-target"), "process_log View process focuses the process row");
    // Files fallback inline edit jumps to the focused tool call.
    dom.fireEvent.click(view.getByRole("tab", { name: /Files/ }));
    await dom.flush(10);
    const fileRow = Array.from(container.querySelectorAll(".wb-file-row")).find((r) => (r.textContent || "").includes("thing.ts"))!;
    dom.fireEvent.click(fileRow.querySelector(".tc-expand")!);
    await dom.flush(10);
    const inlineEdit = fileRow.querySelector("button.wb-file-call")!;
    assert.ok(inlineEdit, "fallback expanded edit is a button");
    dom.fireEvent.click(inlineEdit);
    await dom.flush(30);
    assert.ok(container.querySelector("#tc-row-call-file")?.classList.contains("wb-focus-target"), "fallback edit focuses its tool call");
    // Filename jump filters by the full path.
    dom.fireEvent.click(view.getByRole("tab", { name: /Files/ }));
    await dom.flush(10);
    const fileRow2 = Array.from(container.querySelectorAll(".wb-file-row")).find((r) => (r.textContent || "").includes("thing.ts"))!;
    dom.fireEvent.click(fileRow2.querySelector(".wb-file-primary")!);
    await dom.flush(20);
    assert.equal((container.querySelector("#tc-search") as HTMLInputElement).value, "src/thing.ts", "filename jump uses the full path");
    // Event rows jump to their tool call and process.
    dom.fireEvent.click(view.getByRole("tab", { name: /Events/ }));
    await dom.flush(30);
    uiButtonClick(dom, buttonByLabel(container, "View tool call call-bg"));
    await dom.flush(30);
    assert.ok(container.querySelector("#tc-row-call-bg")?.classList.contains("wb-focus-target"), "event View tool call focuses the tool call");
    dom.fireEvent.click(view.getByRole("tab", { name: /Events/ }));
    await dom.flush(30);
    uiButtonClick(dom, buttonByLabel(container, "View process proc-bg"));
    await dom.flush(30);
    assert.ok(container.querySelector("#proc-row-proc-bg")?.classList.contains("wb-focus-target"), "event View process focuses the process");
  } finally {
    await dom.cleanup();
  }
});

function uiButtonClick(dom: Awaited<ReturnType<typeof renderSessionDetail>>["dom"], btn: Element): void {
  dom.fireEvent.click(btn);
}

test("session detail Note popover (ENC-1015): outside click closes and submit posts then closes", { timeout: 30_000 }, async () => {
  const posts: string[] = [];
  const { dom, view } = await renderSessionDetail(detailFixture({ completion: null }), { posts });
  try {
    dom.fireEvent.click(view.getByRole("button", { name: "Note" }));
    await dom.flush(10);
    const dialog = view.container.querySelector('[role="dialog"]');
    assert.ok(dialog, "Note opens the popover dialog");
    dom.fireEvent.mouseDown(view.container.querySelector(".wb-title")!);
    await dom.flush(10);
    assert.equal(view.container.querySelector('[role="dialog"]'), null, "outside mousedown closes the popover");
    dom.fireEvent.click(view.getByRole("button", { name: "Note" }));
    await dom.flush(10);
    const textarea = view.container.querySelector('[role="dialog"] textarea') as HTMLTextAreaElement;
    assert.ok(textarea, "reopened popover carries the composer");
    dom.fireEvent.change(textarea, { target: { value: "hello agent" } });
    await dom.flush(5);
    dom.fireEvent.click(view.getByRole("button", { name: "Append note" }));
    await dom.flush(30);
    assert.deepEqual(posts, ["/api/sessions/test-detail-1/notes"], "popover submit posts the note");
    assert.equal(view.container.querySelector('[role="dialog"]'), null, "popover closes after a successful submit");
  } finally {
    await dom.cleanup();
  }
});
