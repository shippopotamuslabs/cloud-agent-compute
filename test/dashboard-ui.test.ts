import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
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
    for (const st of ["provisioning", "running", "waiting", "done", "failed", "stopped", "publishing"]) {
      assert.ok(dashHtml.includes(`.st-${st}`), `status pill style .st-${st}`);
    }
    assert.ok(dashHtml.includes("live-dot"), "SSE live indicator dot");
    assert.ok(dashHtml.includes("todo-in-progress"), "todo in-progress state");
    assert.ok(dashHtml.includes("exit-ok") && dashHtml.includes("exit-fail"), "tool-call exit status colors");
    assert.ok(loginHtml.includes(":focus-visible") && dashHtml.includes(":focus-visible"), "keyboard focus states");
    assert.match(dashHtml, /@media\s*\(\s*max-width:\s*640px\s*\)/, "phone-width responsive rules");
    assert.ok(dashHtml.includes('class="skip-link"'), "skip to content link");
    assert.ok(dashHtml.includes("aria-current"), "nav aria-current support");
    assert.ok(dashHtml.includes('id="nav-sessions" href="/"'), "nav links to Sessions");
    assert.ok(dashHtml.includes('id="nav-envs" href="/environments"'), "nav links to Environments");
    assert.ok(dashHtml.includes('id="nav-system" href="/system"'), "nav links to System");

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

    // PR 2 Gospel UI foundation checks: theme overrides, mobile bottom glass nav, toast host, sign out in hash mode
    assert.ok(dashHtml.includes('[data-theme="dark"]'), "explicit dark theme override");
    assert.ok(dashHtml.includes('[data-theme="light"]'), "explicit light theme override");
    assert.ok(dashHtml.includes("bottom-nav") && dashHtml.includes("blur(20px)"), "mobile bottom glass nav bar");
    assert.ok(dashHtml.includes('id="toast-host"'), "toast host container");
    assert.ok(dashHtml.includes('action="/logout"') && dashHtml.includes("Sign out"), "hash mode renders Sign out button");
    assert.ok(dashHtml.includes('<span class="sub">Session log</span>'), "clean Wumbo subtitle");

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

test("dashboard client routes isolate pages, support back navigation, dedupe environments, and guard concurrent refreshes", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-routes-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: "routes-token", port: 0 });
    const res = await fetch(`http://127.0.0.1:${dash.port}/`, {
      headers: { authorization: "Bearer routes-token" },
    });
    assert.equal(res.status, 200);
    const html = await res.text();
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, "expected inline <script>");

    const makeStubEl = (tag: string, id = "") => {
      const attrs = new Map<string, string>();
      const classes = new Set<string>();
      const listeners: Record<string, Array<() => Promise<void> | void>> = {};
      const node: any = {
        tag,
        tagName: tag.toUpperCase(),
        id,
        dataset: {},
        children: [],
        parentElement: null,
        _textContent: "",
        get textContent() {
          return this._textContent;
        },
        set textContent(v: string) {
          this._textContent = v;
        },
        set className(v: string) {
          classes.clear();
          for (const c of String(v || "").split(/\s+/).filter(Boolean)) classes.add(c);
        },
        get className() {
          return [...classes].join(" ");
        },
        classList: {
          toggle(c: string, force?: boolean) {
            if (force === undefined) {
              if (classes.has(c)) classes.delete(c);
              else classes.add(c);
            } else if (force) classes.add(c);
            else classes.delete(c);
          },
          add(c: string) {
            classes.add(c);
          },
          contains(c: string) {
            return classes.has(c);
          },
        },
        appendChild(c: any) {
          if (c && typeof c === "object") c.parentElement = this;
          this.children.push(c);
          return c;
        },
        replaceChildren(...args: any[]) {
          this.children = [];
          for (const a of args) this.appendChild(a);
        },
        addEventListener(type: string, fn: () => Promise<void> | void) {
          (listeners[type] ||= []).push(fn);
        },
        listeners,
        setAttribute(k: string, v: string) {
          attrs.set(k, String(v));
        },
        removeAttribute(k: string) {
          attrs.delete(k);
        },
        getAttribute(k: string) {
          if (k === "href") return this.href ?? attrs.get(k) ?? null;
          return k === "datetime" ? this.dateTime : attrs.get(k) ?? null;
        },
        hasAttribute(k: string) {
          return attrs.has(k);
        },
      };
      return node;
    };

    const collectText = (node: any): string => {
      if (!node) return "";
      if (typeof node.text === "string") return node.text;
      const parts = [node.textContent || ""];
      for (const ch of node.children || []) parts.push(collectText(ch));
      return parts.join(" ");
    };

    const sectionTitles = (mainNode: any): string[] =>
      (mainNode.children || [])
        .filter((c: any) => c.tag === "section")
        .map((s: any) => s.children?.[0]?.textContent || "");

    const mainNode = makeStubEl("main", "main");
    const liveNode = makeStubEl("span", "live");
    const liveTextNode = makeStubEl("span", "live-text");
    const navSessions = makeStubEl("a", "nav-sessions");
    navSessions.href = "/";
    const navEnvs = makeStubEl("a", "nav-envs");
    navEnvs.href = "/environments";
    const navSystem = makeStubEl("a", "nav-system");
    navSystem.href = "/system";
    const elementsById: Record<string, any> = {
      main: mainNode,
      live: liveNode,
      "live-text": liveTextNode,
      "nav-sessions": navSessions,
      "nav-envs": navEnvs,
      "nav-system": navSystem,
    };

    const docListeners: Record<string, Array<(e: any) => void>> = {};
    const winListeners: Record<string, Array<(e: any) => void>> = {};
    const historyStack: string[] = ["/"];
    let historyIdx = 0;

    const locationObj: any = {
      origin: "http://localhost",
      get pathname() {
        return historyStack[historyIdx];
      },
      get href() {
        return "http://localhost" + historyStack[historyIdx];
      },
    };
    const historyObj: any = {
      pushState(_state: unknown, _title: string, nextPath: string) {
        historyStack.splice(historyIdx + 1);
        historyStack.push(nextPath);
        historyIdx = historyStack.length - 1;
      },
    };

    const fetchedPaths: string[] = [];
    let pendingResponses: Array<{ path: string; resolve: (val: unknown) => void }> = [];
    let deferFetch = false;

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
      throw new Error("unexpected fetch: " + path);
    };

    const documentStub: any = {
      title: "",
      getElementById: (id: string) => elementsById[id] || makeStubEl("div", id),
      createElement: (tag: string) => makeStubEl(tag),
      createTextNode: (text: string) => ({ text }),
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (e: any) => void) => {
        (docListeners[type] ||= []).push(fn);
      },
    };
    const windowStub: any = {
      addEventListener: (type: string, fn: (e: any) => void) => {
        (winListeners[type] ||= []).push(fn);
      },
    };

    const ctx: Record<string, unknown> = {
      Intl,
      Date,
      Math,
      Number,
      String,
      Array,
      Map,
      Set,
      URL,
      Error,
      document: documentStub,
      window: windowStub,
      location: locationObj,
      history: historyObj,
      fetch: (path: string) => {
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
      EventSource: class {
        onopen() {}
        onerror() {}
        onmessage() {}
      },
      setInterval: () => 0,
      setTimeout: () => 0,
      encodeURIComponent,
      decodeURIComponent,
    };

    vm.runInNewContext(scriptMatch[1], ctx);
    const flushMicrotasks = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    await flushMicrotasks();

    // 1. Initial route "/" renders ONLY Sessions
    assert.deepEqual(fetchedPaths, ["/api/sessions"]);
    assert.deepEqual(sectionTitles(mainNode), ["Sessions"]);
    assert.equal(navSessions.classList.contains("active"), true);
    assert.equal(navSessions.getAttribute("aria-current"), "page");
    assert.equal(navEnvs.classList.contains("active"), false);
    assert.equal(navSystem.classList.contains("active"), false);

    // 2. Click "Environments" nav link -> client-side route to /environments, deduped cards
    fetchedPaths.length = 0;
    const clickEnv = { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, target: navEnvs, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of docListeners.click || []) fn(clickEnv);
    await flushMicrotasks();
    assert.equal(clickEnv.defaultPrevented, true);
    assert.equal(locationObj.pathname, "/environments");
    assert.deepEqual(fetchedPaths, ["/api/environments"]);
    assert.deepEqual(sectionTitles(mainNode), ["Environments"]);
    assert.equal(navEnvs.classList.contains("active"), true);
    assert.equal(navEnvs.getAttribute("aria-current"), "page");
    assert.equal(navSessions.classList.contains("active"), false);

    // Verify dedupe: "default", "android" (v1 published kept), and "verifying-env" (publishing state)
    const envSection = mainNode.children[0];
    const envBody = envSection.children[1];
    const envListWrap = envBody.children.find((c: any) => c.classList?.contains("env-list"));
    assert.ok(envListWrap, "expected .env-list wrapper");
    assert.equal(envListWrap.children.length, 3, "three unique environments rendered once each");
    const renderedNames = envListWrap.children.map((card: any) => card.children[0].children[0].textContent);
    assert.deepEqual(renderedNames, ["default", "android", "verifying-env"]);
    assert.ok(collectText(envListWrap.children[1]).includes("v1 published"), "dedupe picks higher version");
    const pubCardText = collectText(envListWrap.children[2]);
    assert.ok(pubCardText.includes("publishing"), "renders publishing status badge");
    assert.ok(pubCardText.includes("Clean-room verification running"), "renders publishing banner");
    assert.ok(pubCardText.includes("Verifying script"), "renders verifying script label");
    assert.equal(pubCardText.includes("Approve"), false, "no Approve button while publishing");

    // 3. Click "System" nav link -> client-side route to /system, renders ONLY System
    fetchedPaths.length = 0;
    const clickSys = { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, target: navSystem, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of docListeners.click || []) fn(clickSys);
    await flushMicrotasks();
    assert.equal(locationObj.pathname, "/system");
    assert.deepEqual(fetchedPaths, ["/api/system"]);
    assert.deepEqual(sectionTitles(mainNode), ["System"]);
    assert.equal(navSystem.classList.contains("active"), true);
    assert.equal(navSystem.getAttribute("aria-current"), "page");

    // Ctrl+click is NOT intercepted
    const ctrlClick = { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, target: navSessions, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of docListeners.click || []) fn(ctrlClick);
    assert.equal(ctrlClick.defaultPrevented, false);

    // 4. Browser back button (popstate) returns to /environments, then /
    historyIdx -= 1;
    for (const fn of winListeners.popstate || []) fn({});
    await flushMicrotasks();
    assert.equal(locationObj.pathname, "/environments");
    assert.deepEqual(sectionTitles(mainNode), ["Environments"]);
    assert.equal(navEnvs.classList.contains("active"), true);

    historyIdx -= 1;
    for (const fn of winListeners.popstate || []) fn({});
    await flushMicrotasks();
    assert.equal(locationObj.pathname, "/");
    assert.deepEqual(sectionTitles(mainNode), ["Sessions"]);
    assert.equal(navSessions.classList.contains("active"), true);

    // 5. Session detail route /sessions/<id> renders detail and keeps Sessions nav active
    fetchedPaths.length = 0;
    (ctx as any).navigate("/sessions/sess-11112222");
    await flushMicrotasks();
    assert.deepEqual(fetchedPaths, ["/api/sessions/sess-11112222"]);
    assert.equal(navSessions.classList.contains("active"), true);
    assert.equal(sectionTitles(mainNode).includes("Environments"), false);
    assert.equal(sectionTitles(mainNode).includes("System"), false);

    // 6. Overlapping refresh() race on /environments renders only ONE Environments section
    deferFetch = true;
    pendingResponses = [];
    (ctx as any).navigate("/environments");
    const p1 = (ctx as any).refresh();
    const p2 = (ctx as any).refresh();
    assert.equal(pendingResponses.length, 3);
    // Resolve newest first, then stale calls
    pendingResponses[2].resolve(dataForPath("/api/environments"));
    await flushMicrotasks();
    pendingResponses[0].resolve(dataForPath("/api/environments"));
    pendingResponses[1].resolve(dataForPath("/api/environments"));
    await Promise.all([p1, p2]);
    assert.deepEqual(sectionTitles(mainNode), ["Environments"]);
    const raceEnvList = mainNode.children[0].children[1].children.find((c: any) => c.classList?.contains("env-list"));
    assert.equal(raceEnvList.children.length, 3);

    // 7. Stale cross-route fetch does not overwrite new route
    pendingResponses = [];
    const slowSessions = (ctx as any).navigate("/");
    void slowSessions;
    const fastSystem = (ctx as any).navigate("/system");
    void fastSystem;
    assert.equal(pendingResponses.length, 2);
    pendingResponses[1].resolve(dataForPath("/api/system"));
    await flushMicrotasks();
    pendingResponses[0].resolve(dataForPath("/api/sessions"));
    await flushMicrotasks();
    assert.equal(locationObj.pathname, "/system");
    assert.deepEqual(sectionTitles(mainNode), ["System"]);

    // 8. Draft intent note survives refresh() on session detail
    deferFetch = false;
    (ctx as any).navigate("/sessions/sess-11112222");
    await flushMicrotasks();
    const findTag = (n: any, tag: string): any => {
      if (!n || typeof n !== "object") return null;
      if (n.tag === tag) return n;
      for (const c of n.children || []) {
        const hit = findTag(c, tag);
        if (hit) return hit;
      }
      return null;
    };
    const ta1 = findTag(mainNode, "textarea");
    assert.ok(ta1, "expected note textarea");
    ta1.value = "unsent draft note";
    assert.ok(ta1.listeners.input?.length, "textarea registers input listener");
    ta1.listeners.input[0]();
    await (ctx as any).refresh();
    await flushMicrotasks();
    const ta2 = findTag(mainNode, "textarea");
    assert.equal(ta2.value, "unsent draft note", "draft note preserved across refresh");
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard sessions discovery, management actions, detail event log, and quick-jump", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-sess-ui-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: "sess-ui-tok", port: 0 });
    const html = await (
      await fetch(`http://127.0.0.1:${dash.port}/`, { headers: { authorization: "Bearer sess-ui-tok" } })
    ).text();
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch);

    const makeStubEl = (tag: string, id = "") => {
      const attrs = new Map<string, string>();
      const classes = new Set<string>();
      const listeners: Record<string, Array<(e?: any) => Promise<void> | void>> = {};
      const node: any = {
        tag,
        tagName: tag.toUpperCase(),
        id,
        dataset: {},
        children: [],
        parentElement: null,
        hidden: false,
        value: "",
        _textContent: "",
        get textContent() {
          return this._textContent;
        },
        set textContent(v: string) {
          this._textContent = v;
        },
        set className(v: string) {
          classes.clear();
          for (const c of String(v || "").split(/\s+/).filter(Boolean)) classes.add(c);
        },
        get className() {
          return [...classes].join(" ");
        },
        classList: {
          toggle(c: string, force?: boolean) {
            if (force === undefined) classes.has(c) ? classes.delete(c) : classes.add(c);
            else if (force) classes.add(c);
            else classes.delete(c);
          },
          add(c: string) {
            classes.add(c);
          },
          contains(c: string) {
            return classes.has(c);
          },
        },
        appendChild(c: any) {
          if (c && typeof c === "object") c.parentElement = this;
          this.children.push(c);
          return c;
        },
        removeChild(c: any) {
          this.children = this.children.filter((x: any) => x !== c);
        },
        replaceChildren(...args: any[]) {
          this.children = [];
          for (const a of args) this.appendChild(a);
        },
        addEventListener(type: string, fn: (e?: any) => Promise<void> | void) {
          (listeners[type] ||= []).push(fn);
        },
        listeners,
        setAttribute(k: string, v: string) {
          attrs.set(k, String(v));
        },
        removeAttribute(k: string) {
          attrs.delete(k);
        },
        getAttribute(k: string) {
          return k === "href" ? this.href ?? null : k === "datetime" ? this.dateTime : attrs.get(k) ?? null;
        },
        hasAttribute(k: string) {
          return attrs.has(k);
        },
        focus() {},
      };
      return node;
    };
    const collectText = (n: any): string =>
      !n ? "" : typeof n.text === "string" ? n.text : [n.textContent || "", ...(n.children || []).map(collectText)].join(" ");
    const findAll = (n: any, pred: (x: any) => boolean): any[] =>
      !n || typeof n !== "object" ? [] : [...(pred(n) ? [n] : []), ...(n.children || []).flatMap((c: any) => findAll(c, pred))];

    const mainNode = makeStubEl("main", "main");
    const qjOpen = makeStubEl("button", "qj-open");
    const qjRoot = makeStubEl("div", "qj-root");
    const elementsById: Record<string, any> = {
      main: mainNode,
      live: makeStubEl("span", "live"),
      "live-text": makeStubEl("span", "live-text"),
      "nav-sessions": makeStubEl("a", "nav-sessions"),
      "nav-envs": makeStubEl("a", "nav-envs"),
      "nav-system": makeStubEl("a", "nav-system"),
      "qj-open": qjOpen,
      "qj-root": qjRoot,
      "toast-host": makeStubEl("div", "toast-host"),
    };

    const historyStack: string[] = ["/"];
    let historyIdx = 0;
    const locationObj: any = {
      origin: "http://localhost",
      get pathname() {
        return historyStack[historyIdx].split("?")[0];
      },
      get search() {
        const idx = historyStack[historyIdx].indexOf("?");
        return idx === -1 ? "" : historyStack[historyIdx].slice(idx);
      },
      get href() {
        return "http://localhost" + historyStack[historyIdx];
      },
    };
    const posts: string[] = [];
    const ctx: Record<string, unknown> = {
      Intl, Date, Math, Number, String, Array, Map, Set, URL, URLSearchParams, Error, JSON,
      document: {
        title: "",
        documentElement: makeStubEl("html"),
        getElementById: (id: string) => elementsById[id] || makeStubEl("div", id),
        createElement: (tag: string) => makeStubEl(tag),
        createTextNode: (text: string) => ({ text }),
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      window: { addEventListener: () => {} },
      location: locationObj,
      history: {
        pushState(_s: unknown, _t: string, p: string) {
          historyStack.splice(historyIdx + 1);
          historyStack.push(p);
          historyIdx = historyStack.length - 1;
        },
        replaceState(_s: unknown, _t: string, p: string) {
          historyStack[historyIdx] = p;
        },
      },
      fetch: (url: string, opts?: any) => {
        if (opts?.method === "POST") {
          posts.push(url);
          return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
        }
        if (url === "/api/sessions") {
          return Promise.resolve({
            ok: true,
            json: async () => [
              {
                session_id: "run-live-1111",
                kind: "run",
                status: "waiting",
                live: true,
                archived: false,
                environment: "android",
                project: "stratum",
                provider: "sprites",
                last_activity_at: "2026-12-06T12:00:00Z",
                event_count: 8,
                waiting_question: "Ship release?",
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
            ],
          });
        }
        if (url === "/api/environments") {
          return Promise.resolve({
            ok: true,
            json: async () => [{ name: "android", provider: "sprites", status: "published", version: 1, script_history: [] }],
          });
        }
        if (url === "/api/sessions/run-live-1111") {
          return Promise.resolve({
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
          });
        }
        if (url === "/api/sessions/run-live-1111/events") {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              session_id: "run-live-1111",
              events: [{ seq: 1, type: "session.created", ts: "2026-12-06T11:50:00Z", payload: { project: "stratum" } }],
            }),
          });
        }
        throw new Error("unexpected fetch: " + url);
      },
      EventSource: class { onopen() {} onerror() {} onmessage() {} },
      setInterval: () => 0,
      setTimeout: () => 0,
      encodeURIComponent,
      decodeURIComponent,
    };
    vm.runInNewContext(scriptMatch[1], ctx);
    const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
    await flush();

    // Sessions page renders unarchived sessions + waiting banner + KPI pills
    const pageText = collectText(mainNode);
    assert.ok(pageText.includes("stratum"));
    assert.ok(pageText.includes("bloviate"));
    assert.equal(pageText.includes("old-proj"), false, "archived hidden by default");
    assert.ok(pageText.includes("Ship release?"), "waiting banner shown");

    // Click Archived (1) KPI pill shows only old-proj in the table
    const archKpi = findAll(mainNode, (n) => n.tag === "button" && n.textContent === "Archived (1)")[0];
    assert.ok(archKpi);
    archKpi.listeners.click[0]();
    const archTable = findAll(mainNode, (n) => n.tag === "table")[0];
    assert.ok(archTable);
    assert.ok(collectText(archTable).includes("old-proj"));
    assert.equal(collectText(archTable).includes("stratum"), false);

    // Switch back to All (2) and trigger Stop inline confirm + Confirm stop
    const allKpi = findAll(mainNode, (n) => n.tag === "button" && n.textContent === "All (2)")[0];
    allKpi.listeners.click[0]();
    const stopBtn = findAll(mainNode, (n) => n.tag === "button" && n.textContent === "Stop")[0];
    assert.ok(stopBtn);
    stopBtn.listeners.click[0]();
    const confirmStop = findAll(mainNode, (n) => n.tag === "button" && n.textContent === "Confirm stop")[0];
    assert.ok(confirmStop);
    await confirmStop.listeners.click[0]();
    await flush();
    assert.ok(posts.includes("/api/sessions/run-live-1111/stop"));

    // Navigate to detail, filter tool calls to Failed, load event log
    (ctx as any).navigate("/sessions/run-live-1111");
    await flush();
    const failedChip = findAll(mainNode, (n) => n.tag === "button" && String(n.textContent).startsWith("Failed ("))[0];
    assert.ok(failedChip);
    failedChip.listeners.click[0]();
    const tcText = collectText(mainNode);
    assert.ok(tcText.includes("npm test"));
    assert.equal(tcText.includes("README.md"), false, "passed tool call filtered out");

    const loadEvBtn = findAll(mainNode, (n) => n.tag === "button" && n.textContent === "Load event log")[0];
    assert.ok(loadEvBtn);
    loadEvBtn.listeners.click[0]();
    await flush();
    assert.ok(collectText(mainNode).includes("session.created"));

    // Quick-jump modal opens, loads sessions & environments, and navigates
    await qjOpen.listeners.click[0]();
    await flush();
    const qjText = collectText(qjRoot);
    assert.ok(qjText.includes("android") && qjText.includes("stratum"));
    const envBtn = findAll(qjRoot, (n) => n.tag === "button" && collectText(n).includes("android"))[0];
    assert.ok(envBtn);
    envBtn.listeners.click[0]();
    assert.equal(locationObj.pathname, "/environments/android");
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard environments management, detail page history, and system overview/providers/wakes", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-envsys-ui-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: "envsys-tok", port: 0 });
    const html = await (
      await fetch(`http://127.0.0.1:${dash.port}/`, { headers: { authorization: "Bearer envsys-tok" } })
    ).text();
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch);

    const makeStubEl = (tag: string, id = "") => {
      const attrs = new Map<string, string>();
      const classes = new Set<string>();
      const listeners: Record<string, Array<(e?: any) => Promise<void> | void>> = {};
      const node: any = {
        tag,
        tagName: tag.toUpperCase(),
        id,
        dataset: {},
        children: [],
        parentElement: null,
        hidden: false,
        value: "",
        _textContent: "",
        get textContent() { return this._textContent; },
        set textContent(v: string) { this._textContent = v; },
        set className(v: string) {
          classes.clear();
          for (const c of String(v || "").split(/\s+/).filter(Boolean)) classes.add(c);
        },
        get className() { return [...classes].join(" "); },
        classList: {
          toggle(c: string, force?: boolean) {
            if (force === undefined) classes.has(c) ? classes.delete(c) : classes.add(c);
            else if (force) classes.add(c);
            else classes.delete(c);
          },
          add(c: string) { classes.add(c); },
          contains(c: string) { return classes.has(c); },
        },
        appendChild(c: any) { if (c && typeof c === "object") c.parentElement = this; this.children.push(c); return c; },
        removeChild(c: any) { this.children = this.children.filter((x: any) => x !== c); },
        replaceChildren(...args: any[]) { this.children = []; for (const a of args) this.appendChild(a); },
        addEventListener(type: string, fn: (e?: any) => Promise<void> | void) { (listeners[type] ||= []).push(fn); },
        listeners,
        setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
        removeAttribute(k: string) { attrs.delete(k); },
        getAttribute(k: string) { return k === "href" ? this.href ?? null : k === "datetime" ? this.dateTime : attrs.get(k) ?? null; },
        hasAttribute(k: string) { return attrs.has(k); },
        focus() {},
      };
      return node;
    };
    const collectText = (n: any): string =>
      !n ? "" : typeof n.text === "string" ? n.text : [n.textContent || "", ...(n.children || []).map(collectText)].join(" ");
    const findAll = (n: any, pred: (x: any) => boolean): any[] =>
      !n || typeof n !== "object" ? [] : [...(pred(n) ? [n] : []), ...(n.children || []).flatMap((c: any) => findAll(c, pred))];

    const mainNode = makeStubEl("main", "main");
    const elementsById: Record<string, any> = {
      main: mainNode,
      live: makeStubEl("span", "live"),
      "live-text": makeStubEl("span", "live-text"),
      "nav-sessions": makeStubEl("a", "nav-sessions"),
      "nav-envs": makeStubEl("a", "nav-envs"),
      "nav-system": makeStubEl("a", "nav-system"),
      "qj-open": makeStubEl("button", "qj-open"),
      "qj-root": makeStubEl("div", "qj-root"),
      "toast-host": makeStubEl("div", "toast-host"),
    };
    let curPath = "/environments";
    const posts: Array<{ url: string; body: unknown }> = [];
    const ctx: Record<string, unknown> = {
      Intl, Date, Math, Number, String, Array, Map, Set, URL, URLSearchParams, Error, JSON,
      document: {
        title: "",
        documentElement: makeStubEl("html"),
        getElementById: (id: string) => elementsById[id] || makeStubEl("div", id),
        createElement: (tag: string) => makeStubEl(tag),
        createTextNode: (text: string) => ({ text }),
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      window: { addEventListener: () => {} },
      location: {
        origin: "http://localhost",
        get pathname() { return curPath; },
        search: "",
        get href() { return "http://localhost" + curPath; },
      },
      history: {
        pushState(_s: unknown, _t: string, p: string) { curPath = p.split("?")[0]; },
        replaceState() {},
      },
      fetch: (url: string, opts?: any) => {
        if (opts?.method === "POST") {
          posts.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
          return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
        }
        if (url === "/api/environments") {
          return Promise.resolve({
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
          });
        }
        if (url === "/api/environments/approved-env") {
          return Promise.resolve({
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
          });
        }
        if (url === "/api/sessions") {
          return Promise.resolve({
            ok: true,
            json: async () => [{ session_id: "run-9999", status: "done", environment: "approved-env", project: "demo", provider: "sprites", last_activity_at: "2026-12-06T02:00:00Z", event_count: 5 }],
          });
        }
        if (url === "/api/system") {
          return Promise.resolve({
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
          });
        }
        throw new Error("unexpected fetch: " + url);
      },
      EventSource: class { onopen() {} onerror() {} onmessage() {} },
      setInterval: () => 0,
      setTimeout: () => 0,
      encodeURIComponent,
      decodeURIComponent,
    };
    vm.runInNewContext(scriptMatch[1], ctx);
    const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
    await flush();

    // Environments list shows approved-env (not archived-env), Publish button sends exact revision + sha256
    const envText = collectText(mainNode);
    assert.ok(envText.includes("approved-env"));
    assert.ok(envText.includes("2 sessions (1 live)"));
    assert.equal(envText.includes("archived-env"), false);

    const pubBtn = findAll(mainNode, (n) => n.tag === "button" && n.textContent === "Publish")[0];
    assert.ok(pubBtn);
    await pubBtn.listeners.click[0]();
    await flush();
    assert.deepEqual(posts[0], {
      url: "/api/environments/approved-env/publish",
      body: { script_revision: 1, script_sha256: "d".repeat(64) },
    });

    // Click Archived (1) -> Restore button sends /unarchive
    const archKpi = findAll(mainNode, (n) => n.tag === "button" && n.textContent === "Archived (1)")[0];
    archKpi.listeners.click[0]();
    assert.ok(collectText(mainNode).includes("archived-env"));
    const restoreBtn = findAll(mainNode, (n) => n.tag === "button" && n.textContent === "Restore")[0];
    assert.ok(restoreBtn);
    await restoreBtn.listeners.click[0]();
    await flush();
    assert.equal(posts[1].url, "/api/environments/archived-env/unarchive");

    // Navigate to /environments/approved-env detail page -> summary, history, sessions
    (ctx as any).navigate("/environments/approved-env");
    await flush();
    const detailText = collectText(mainNode);
    assert.ok(detailText.includes("Environment summary"));
    assert.ok(detailText.includes("Script revision history"));
    assert.ok(detailText.includes("rev 1"));
    assert.ok(detailText.includes("demo"));

    // Navigate to /system -> Overview, Compute providers, Wake feed, DLQ
    (ctx as any).navigate("/system");
    await flush();
    const sysText = collectText(mainNode);
    assert.ok(sysText.includes("Cloudflare Queues"));
    assert.ok(sysText.includes("sprites") && sysText.includes("disabled in service mode"));
    assert.ok(sysText.includes("session.waiting"));
    assert.ok(sysText.includes("Dead-letter queue is empty. Every published event landed in the log."));
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
