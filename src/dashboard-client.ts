// Dependency-free HTML/JS shell for the CAC dashboard and login page.
// All session and environment content is rendered with textContent (never
// DOM HTML string injection) so commands/messages/scripts stay plain text.

import {
  computeSessionCounts,
  dedupeEnvironments,
  filterSessions,
  filterToolCalls,
  formatDuration,
  formatLocalTime,
  formatRelativeTime,
  formatTimestamp,
  resolveDashboardRoute,
  sortSessions,
  sortSessionsByActivity,
} from "./dashboard-format.js";
import { DASHBOARD_CSS, THEME_CSS } from "./dashboard-styles.js";

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function buildLoginPage(error?: string): string {
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="dark light"><title>CAC dashboard: Log in</title>` +
    `<style>${THEME_CSS}</style></head>` +
    `<body><main class="login-shell"><div class="login-card">` +
    `<div><div class="login-brand">CAC</div><h1>CAC dashboard</h1></div>` +
    `<form method="post" action="/login" class="login-form">` +
    (error ? `<p role="alert" class="login-error">${escapeHtml(error)}</p>` : "") +
    `<label class="login-field">Password` +
    `<input type="password" name="password" autocomplete="current-password" required autofocus></label>` +
    `<button type="submit" class="btn-primary">Log in</button>` +
    `</form></div></main></body></html>`
  );
}

export function buildDashboardPage(opts: { hashMode: boolean }): string {
  const logoutHtml = opts.hashMode
    ? `<form method="post" action="/logout" class="logout-form"><button type="submit" class="btn-ghost btn-sm">Sign out</button></form>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>CAC session harness</title>
<style>
${DASHBOARD_CSS}
</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<header>
  <span class="brand">CAC</span>
  <span class="sub">Session harness</span>
  <nav aria-label="Primary">
    <a id="nav-sessions" href="/">Sessions<span id="nav-badge-sessions" class="nav-badge" hidden></span></a>
    <a id="nav-envs" href="/environments">Environments<span id="nav-badge-envs" class="nav-badge" hidden></span></a>
    <a id="nav-system" href="/system">System<span id="nav-badge-system" class="nav-badge danger" hidden></span></a>
  </nav>
  <div class="header-right">
    <button type="button" id="qj-open" class="btn-ghost btn-sm" title="Quick jump (Ctrl+K)">Search</button>
    <button type="button" id="theme-toggle" class="btn-ghost btn-sm" title="Switch color theme">Theme: Auto</button>
    <span class="live" id="live" aria-live="polite"><span class="live-dot" aria-hidden="true"></span><span id="live-text">Connecting...</span></span>
    ${logoutHtml}
  </div>
</header>
<main id="main" tabindex="-1"><p class="muted">Loading...</p></main>
<nav class="bottom-nav" aria-label="Mobile navigation">
  <a id="mnav-sessions" href="/">Sessions</a>
  <a id="mnav-envs" href="/environments">Environments</a>
  <a id="mnav-system" href="/system">System</a>
</nav>
<div id="toast-host" class="toast-host" aria-live="polite"></div>
<div id="qj-root"></div>
<script>
"use strict";
const main = document.getElementById("main");
const liveEl = document.getElementById("live");
const liveTextEl = document.getElementById("live-text");
const navSessions = document.getElementById("nav-sessions");
const navEnvs = document.getElementById("nav-envs");
const navSystem = document.getElementById("nav-system");
const mnavSessions = document.getElementById("mnav-sessions");
const mnavEnvs = document.getElementById("mnav-envs");
const mnavSystem = document.getElementById("mnav-system");
const navBadgeSessions = document.getElementById("nav-badge-sessions");
const navBadgeEnvs = document.getElementById("nav-badge-envs");
const navBadgeSystem = document.getElementById("nav-badge-system");
const themeToggleBtn = document.getElementById("theme-toggle");
const qjOpenBtn = document.getElementById("qj-open");
const qjRoot = document.getElementById("qj-root");
const toastHost = document.getElementById("toast-host");
${formatLocalTime.toString()}
${formatRelativeTime.toString()}
${formatTimestamp.toString()}
${formatDuration.toString()}
${sortSessionsByActivity.toString()}
${resolveDashboardRoute.toString()}
${dedupeEnvironments.toString()}
${filterSessions.toString()}
${sortSessions.toString()}
${computeSessionCounts.toString()}
${filterToolCalls.toString()}

const draftNotesBySession = new Map();
const toolFilterBySession = new Map();
const eventLogCacheBySession = new Map();
const eventLogOpenBySession = new Map();
let activeInlineConfirm = null;
let sessionsFilter = {
  query: "",
  status: "all",
  environment: "all",
  provider: "all",
  kind: "all",
  sortBy: "activity",
  archivedMode: "exclude",
};

function readSessionsFilterFromUrl() {
  if (typeof location === "undefined" || typeof location.search !== "string" || typeof URLSearchParams === "undefined") return;
  const p = new URLSearchParams(location.search);
  sessionsFilter = {
    query: p.get("q") || "",
    status: p.get("status") || "all",
    environment: p.get("env") || "all",
    provider: p.get("provider") || "all",
    kind: p.get("kind") || "all",
    sortBy: p.get("sort") || "activity",
    archivedMode: p.get("archived") === "only" ? "only" : p.get("archived") === "include" ? "include" : "exclude",
  };
}

function syncSessionsFilterToUrl() {
  if (typeof history === "undefined" || typeof history.replaceState !== "function" || typeof URLSearchParams === "undefined") return;
  if (location.pathname !== "/") return;
  const p = new URLSearchParams();
  if (sessionsFilter.query) p.set("q", sessionsFilter.query);
  if (sessionsFilter.status !== "all") p.set("status", sessionsFilter.status);
  if (sessionsFilter.environment !== "all") p.set("env", sessionsFilter.environment);
  if (sessionsFilter.provider !== "all") p.set("provider", sessionsFilter.provider);
  if (sessionsFilter.kind !== "all") p.set("kind", sessionsFilter.kind);
  if (sessionsFilter.sortBy !== "activity") p.set("sort", sessionsFilter.sortBy);
  if (sessionsFilter.archivedMode !== "exclude") p.set("archived", sessionsFilter.archivedMode);
  const qs = p.toString();
  const next = qs ? "/?" + qs : "/";
  const cur = location.pathname + (typeof location.search === "string" ? location.search : "");
  if (next !== cur) history.replaceState(null, "", next);
}

readSessionsFilterFromUrl();

function readThemePref() {
  try {
    if (typeof localStorage !== "undefined") {
      const v = localStorage.getItem("cac_theme");
      if (v === "dark" || v === "light" || v === "auto") return v;
    }
  } catch {}
  return "auto";
}

function applyThemePref(mode) {
  const root = document.documentElement;
  if (root && typeof root.setAttribute === "function") {
    if (mode === "dark" || mode === "light") root.setAttribute("data-theme", mode);
    else if (typeof root.removeAttribute === "function") root.removeAttribute("data-theme");
  }
  if (themeToggleBtn) {
    themeToggleBtn.textContent = mode === "dark" ? "Theme: Dark" : mode === "light" ? "Theme: Light" : "Theme: Auto";
  }
}

let themePref = readThemePref();
applyThemePref(themePref);
if (themeToggleBtn && typeof themeToggleBtn.addEventListener === "function") {
  themeToggleBtn.addEventListener("click", () => {
    themePref = themePref === "auto" ? "dark" : themePref === "dark" ? "light" : "auto";
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem("cac_theme", themePref);
    } catch {}
    applyThemePref(themePref);
  });
}

function showToast(message, tone) {
  if (!toastHost || typeof document.createElement !== "function") return;
  const item = el("div", "toast" + (tone === "ok" ? " toast-ok" : tone === "err" ? " toast-err" : ""), message);
  toastHost.appendChild(item);
  if (typeof setTimeout === "function") {
    setTimeout(() => {
      if (item.parentElement && typeof item.parentElement.removeChild === "function") {
        item.parentElement.removeChild(item);
      }
    }, 3600);
  }
}

function inlineConfirm(container, promptText, confirmLabel, confirmCls, onConfirm) {
  if (activeInlineConfirm && activeInlineConfirm.parentElement && typeof activeInlineConfirm.parentElement.removeChild === "function") {
    activeInlineConfirm.parentElement.removeChild(activeInlineConfirm);
  }
  const bar = el("div", "confirm-bar");
  bar.appendChild(el("span", null, promptText));
  const yesBtn = el("button", confirmCls + " btn-sm", confirmLabel);
  yesBtn.type = "button";
  const cancelBtn = el("button", "btn-ghost btn-sm", "Cancel");
  cancelBtn.type = "button";
  cancelBtn.addEventListener("click", () => {
    if (bar.parentElement && typeof bar.parentElement.removeChild === "function") bar.parentElement.removeChild(bar);
    if (activeInlineConfirm === bar) activeInlineConfirm = null;
  });
  yesBtn.addEventListener("click", async () => {
    yesBtn.disabled = true;
    cancelBtn.disabled = true;
    try {
      await onConfirm();
      if (bar.parentElement && typeof bar.parentElement.removeChild === "function") bar.parentElement.removeChild(bar);
      if (activeInlineConfirm === bar) activeInlineConfirm = null;
    } catch (e) {
      yesBtn.disabled = false;
      cancelBtn.disabled = false;
      showToast("Action failed (" + (e && e.message ? e.message : String(e)) + "). Try again.", "err");
    }
  });
  bar.appendChild(yesBtn);
  bar.appendChild(cancelBtn);
  container.appendChild(bar);
  activeInlineConfirm = bar;
}

async function copyText(text, btn) {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      if (btn) {
        const prev = btn.textContent;
        btn.textContent = "Copied";
        if (typeof setTimeout === "function") setTimeout(() => { btn.textContent = prev; }, 1400);
      }
      showToast("Copied to clipboard.", "ok");
    }
  } catch {
    showToast("Copy unavailable in this browser context.", "err");
  }
}

function updateBadgeEl(node, count) {
  if (!node) return;
  if (count > 0) {
    node.textContent = String(count);
    node.hidden = false;
    if (typeof node.removeAttribute === "function") node.removeAttribute("hidden");
  } else {
    node.textContent = "";
    node.hidden = true;
    if (typeof node.setAttribute === "function") node.setAttribute("hidden", "");
  }
}

function setNavState(link, active) {
  if (!link) return;
  link.classList.toggle("active", active);
  if (active) link.setAttribute("aria-current", "page");
  else link.removeAttribute("aria-current");
}

function updateNav(route) {
  const page = route ? route.page : "sessions";
  const isSessions = page === "sessions" || page === "session_detail";
  const isEnvs = page === "environments" || page === "environment_detail";
  const isSys = page === "system";
  setNavState(navSessions, isSessions);
  setNavState(navEnvs, isEnvs);
  setNavState(navSystem, isSys);
  setNavState(mnavSessions, isSessions);
  setNavState(mnavEnvs, isEnvs);
  setNavState(mnavSystem, isSys);
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function timeEl(iso, includeRelative, cls) {
  if (!iso) return el("span", cls || "muted", "-");
  const fmt = formatTimestamp(iso, { includeRelative: !!includeRelative });
  const t = el("time", cls || null, fmt.text);
  t.dateTime = iso;
  t.title = fmt.title;
  if (includeRelative) t.dataset.rel = "1";
  return t;
}

function refreshRelativeTimes() {
  for (const t of document.querySelectorAll('time[data-rel="1"]')) {
    const iso = t.getAttribute("datetime");
    if (iso) t.textContent = formatTimestamp(iso, { includeRelative: true }).text;
  }
}

async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) {
    let msg = path + " -> " + r.status;
    try {
      const errBody = await r.json();
      if (errBody && errBody.error) msg = errBody.error;
    } catch {}
    const err = new Error(msg);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

function badge(status) {
  const label = String(status || "unknown").replace(/_/g, " ");
  const b = el("span", "badge st-" + status, label);
  return b;
}

function truncCell(label, value) {
  const td = el("td");
  td.dataset.label = label;
  if (!value) {
    td.appendChild(el("span", "muted", "-"));
    return td;
  }
  const s = el("span", "trunc", value);
  s.title = value;
  td.appendChild(s);
  return td;
}

function sectionEl(title) {
  const s = el("section");
  s.appendChild(el("h2", null, title));
  const body = el("div", "body");
  s.appendChild(body);
  return { s, body };
}

let latestSessionsCache = [];

function isTerminalStatus(status) {
  return status === "done" || status === "failed" || status === "stopped";
}

function resetSessionsFilter() {
  sessionsFilter = {
    query: "",
    status: "all",
    environment: "all",
    provider: "all",
    kind: "all",
    sortBy: "activity",
    archivedMode: "exclude",
  };
  syncSessionsFilterToUrl();
}

function isSessionsFiltered() {
  return (
    Boolean(sessionsFilter.query) ||
    sessionsFilter.status !== "all" ||
    sessionsFilter.environment !== "all" ||
    sessionsFilter.provider !== "all" ||
    sessionsFilter.kind !== "all" ||
    sessionsFilter.sortBy !== "activity" ||
    sessionsFilter.archivedMode !== "exclude"
  );
}

function populateSessionsBody(body, sessions) {
  const counts = computeSessionCounts(sessions);
  const waitingSessions = sessions.filter((x) => !x.archived && x.status === "waiting");

  const nodes = [];
  if (waitingSessions.length) {
    const alert = el("div", "confirm-bar");
    alert.appendChild(el("span", "badge st-waiting", waitingSessions.length + " waiting"));
    const first = waitingSessions[0];
    const link = el("a", null, (first.project || first.session_id.slice(0, 8)) + ": " + (first.waiting_question || "Needs your answer"));
    link.href = "/sessions/" + encodeURIComponent(first.session_id);
    alert.appendChild(link);
    if (waitingSessions.length > 1) {
      alert.appendChild(el("span", "muted small", "+" + (waitingSessions.length - 1) + " more"));
    }
    nodes.push(alert);
  }

  const kpi = el("div", "kpi-strip");
  const mkKpi = (label, active, warn, onClick) => {
    const cls = "kpi-pill" + (active ? " active" : "") + (warn ? " warn" : "");
    const b = el("button", cls, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  };
  kpi.appendChild(
    mkKpi("All (" + counts.total + ")", sessionsFilter.archivedMode === "exclude" && sessionsFilter.status === "all", false, () => {
      sessionsFilter.archivedMode = "exclude";
      sessionsFilter.status = "all";
      syncSessionsFilterToUrl();
      populateSessionsBody(body, latestSessionsCache);
    }),
  );
  kpi.appendChild(
    mkKpi(
      "Active (" + counts.active + (counts.live > 0 ? ", " + counts.live + " live" : "") + ")",
      sessionsFilter.archivedMode === "exclude" && sessionsFilter.status === "active",
      false,
      () => {
        sessionsFilter.archivedMode = "exclude";
        sessionsFilter.status = sessionsFilter.status === "active" ? "all" : "active";
        syncSessionsFilterToUrl();
        populateSessionsBody(body, latestSessionsCache);
      },
    ),
  );
  kpi.appendChild(
    mkKpi("Waiting (" + counts.waiting + ")", sessionsFilter.archivedMode === "exclude" && sessionsFilter.status === "waiting", counts.waiting > 0, () => {
      sessionsFilter.archivedMode = "exclude";
      sessionsFilter.status = sessionsFilter.status === "waiting" ? "all" : "waiting";
      syncSessionsFilterToUrl();
      populateSessionsBody(body, latestSessionsCache);
    }),
  );
  for (const [stKey, stLabel, stCount] of [
    ["done", "Done", counts.done],
    ["failed", "Failed", counts.failed],
    ["stopped", "Stopped", counts.stopped],
  ]) {
    kpi.appendChild(
      mkKpi(stLabel + " (" + stCount + ")", sessionsFilter.archivedMode === "exclude" && sessionsFilter.status === stKey, false, () => {
        sessionsFilter.archivedMode = "exclude";
        sessionsFilter.status = sessionsFilter.status === stKey ? "all" : stKey;
        syncSessionsFilterToUrl();
        populateSessionsBody(body, latestSessionsCache);
      }),
    );
  }
  kpi.appendChild(
    mkKpi("Archived (" + counts.archived + ")", sessionsFilter.archivedMode === "only", false, () => {
      sessionsFilter.archivedMode = sessionsFilter.archivedMode === "only" ? "exclude" : "only";
      sessionsFilter.status = "all";
      syncSessionsFilterToUrl();
      populateSessionsBody(body, latestSessionsCache);
    }),
  );
  nodes.push(kpi);

  const toolbar = el("div", "toolbar");
  const search = el("input", "search-input");
  search.id = "sess-search";
  search.type = "search";
  search.placeholder = "Filter by project, environment, provider, or ID";
  search.value = sessionsFilter.query;
  search.addEventListener("input", () => {
    sessionsFilter.query = search.value;
    syncSessionsFilterToUrl();
    renderSessionsResults(resultsWrap, confirmSlot, latestSessionsCache);
    if (clearBtn) clearBtn.hidden = !isSessionsFiltered();
  });
  toolbar.appendChild(search);

  const mkSelect = (id, label, options, currentVal, onChange) => {
    const sel = el("select", "filter-select");
    sel.id = id;
    sel.setAttribute("aria-label", label);
    for (const [val, text] of options) {
      const opt = el("option", null, text);
      opt.value = val;
      if (val === currentVal) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener("change", () => onChange(sel.value));
    return sel;
  };

  const envOptions = [["all", "All environments"]];
  const seenEnvs = new Set();
  for (const x of sessions) {
    if (x.environment && !seenEnvs.has(x.environment)) {
      seenEnvs.add(x.environment);
      envOptions.push([x.environment, x.environment]);
    }
  }
  toolbar.appendChild(
    mkSelect("sess-env-filter", "Environment", envOptions, sessionsFilter.environment, (v) => {
      sessionsFilter.environment = v;
      syncSessionsFilterToUrl();
      populateSessionsBody(body, latestSessionsCache);
    }),
  );

  const provOptions = [["all", "All providers"]];
  const seenProvs = new Set();
  for (const x of sessions) {
    if (x.provider && !seenProvs.has(x.provider)) {
      seenProvs.add(x.provider);
      provOptions.push([x.provider, x.provider]);
    }
  }
  toolbar.appendChild(
    mkSelect("sess-prov-filter", "Provider", provOptions, sessionsFilter.provider, (v) => {
      sessionsFilter.provider = v;
      syncSessionsFilterToUrl();
      populateSessionsBody(body, latestSessionsCache);
    }),
  );

  toolbar.appendChild(
    mkSelect(
      "sess-kind-filter",
      "Session kind",
      [
        ["all", "All kinds"],
        ["run", "Run"],
        ["setup", "Setup"],
      ],
      sessionsFilter.kind,
      (v) => {
        sessionsFilter.kind = v;
        syncSessionsFilterToUrl();
        populateSessionsBody(body, latestSessionsCache);
      },
    ),
  );

  toolbar.appendChild(
    mkSelect(
      "sess-sort",
      "Sort order",
      [
        ["activity", "Last activity"],
        ["created", "Newest"],
        ["events", "Most events"],
        ["project", "Project A-Z"],
      ],
      sessionsFilter.sortBy,
      (v) => {
        sessionsFilter.sortBy = v;
        syncSessionsFilterToUrl();
        populateSessionsBody(body, latestSessionsCache);
      },
    ),
  );

  const clearBtn = el("button", "btn-ghost btn-sm", "Clear filters");
  clearBtn.type = "button";
  clearBtn.hidden = !isSessionsFiltered();
  clearBtn.addEventListener("click", () => {
    resetSessionsFilter();
    populateSessionsBody(body, latestSessionsCache);
  });
  toolbar.appendChild(clearBtn);

  const filteredForBulk = filterSessions(sessions, sessionsFilter);
  const archivable = filteredForBulk.filter((x) => !x.archived && !x.live && isTerminalStatus(x.status));
  if (sessionsFilter.archivedMode !== "only" && archivable.length > 0) {
    const bulkBtn = el("button", "btn-ghost btn-sm", "Archive finished (" + archivable.length + ")");
    bulkBtn.type = "button";
    bulkBtn.addEventListener("click", () => {
      inlineConfirm(
        confirmSlot,
        "Archive " + archivable.length + " finished " + (archivable.length === 1 ? "session" : "sessions") + "? Their event logs remain readable under Archived.",
        "Archive all",
        "btn-primary",
        async () => {
          let doneCount = 0;
          for (const target of archivable) {
            await api("/api/sessions/" + encodeURIComponent(target.session_id) + "/archive", { method: "POST" });
            doneCount += 1;
          }
          showToast("Archived " + doneCount + " " + (doneCount === 1 ? "session" : "sessions") + ".", "ok");
          refresh();
        },
      );
    });
    toolbar.appendChild(bulkBtn);
  }
  nodes.push(toolbar);

  const confirmSlot = el("div");
  nodes.push(confirmSlot);

  const resultsWrap = el("div");
  renderSessionsResults(resultsWrap, confirmSlot, sessions);
  nodes.push(resultsWrap);

  body.replaceChildren(...nodes);
}

function renderSessionsResults(container, confirmSlot, sessions) {
  const filtered = sortSessions(filterSessions(sessions, sessionsFilter), sessionsFilter.sortBy);
  if (!sessions.length) {
    container.replaceChildren(el("p", "muted", "No sessions yet. Start a session through MCP and it shows up here."));
    return;
  }
  if (!filtered.length) {
    const empty = el("div", "env-actions");
    empty.appendChild(el("span", "muted", "No sessions match these filters."));
    const resetBtn = el("button", "btn-ghost btn-sm", "Reset filters");
    resetBtn.type = "button";
    resetBtn.addEventListener("click", () => {
      resetSessionsFilter();
      if (container.parentElement) populateSessionsBody(container.parentElement, latestSessionsCache);
    });
    empty.appendChild(resetBtn);
    container.replaceChildren(empty);
    return;
  }

  const wrap = el("div", "table-wrap");
  const table = el("table", "sessions-table");
  const thead = el("thead");
  const head = el("tr");
  for (const h of ["Status", "Project", "Environment", "Provider", "Last activity", "Events", "Session", "Actions"]) {
    head.appendChild(el("th", null, h));
  }
  thead.appendChild(head);
  table.appendChild(thead);
  const tbody = el("tbody");
  for (const sess of filtered) {
    const tr = el("tr");
    const tdStatus = el("td");
    tdStatus.dataset.label = "Status";
    tdStatus.appendChild(badge(sess.status));
    if (sess.live) {
      tdStatus.appendChild(document.createTextNode(" "));
      tdStatus.appendChild(el("span", "tag tag-live", "Live VM"));
    }
    if (sess.kind === "setup") {
      tdStatus.appendChild(document.createTextNode(" "));
      tdStatus.appendChild(el("span", "tag tag-setup", "Setup"));
    }
    if (sess.archived) {
      tdStatus.appendChild(document.createTextNode(" "));
      tdStatus.appendChild(el("span", "tag tag-archived", "Archived"));
    }
    tr.appendChild(tdStatus);

    const tdProj = el("td");
    tdProj.dataset.label = "Project";
    if (sess.project) {
      const pSpan = el("span", "trunc", sess.project);
      pSpan.title = sess.project;
      tdProj.appendChild(pSpan);
    } else {
      tdProj.appendChild(el("span", "muted", "-"));
    }
    const subText = sess.waiting_question
      ? "Waiting: " + sess.waiting_question
      : sess.last_error
        ? "Error: " + sess.last_error
        : sess.todo_progress && sess.todo_progress.total > 0
          ? "Todos: " + sess.todo_progress.done + "/" + sess.todo_progress.total
          : "";
    if (subText) {
      const sub = el("div", "subline", subText);
      sub.title = subText;
      tdProj.appendChild(sub);
    }
    tr.appendChild(tdProj);

    const tdEnv = el("td");
    tdEnv.dataset.label = "Environment";
    if (!sess.environment) {
      tdEnv.appendChild(el("span", "muted", "-"));
    } else if (sess.environment !== "default") {
      const ea = el("a", "trunc", sess.environment);
      ea.href = "/environments/" + encodeURIComponent(sess.environment);
      ea.title = sess.environment;
      tdEnv.appendChild(ea);
    } else {
      const esSpan = el("span", "trunc", sess.environment);
      esSpan.title = sess.environment;
      tdEnv.appendChild(esSpan);
    }
    tr.appendChild(tdEnv);

    tr.appendChild(truncCell("Provider", sess.provider));

    const tdLast = el("td", "muted small");
    tdLast.dataset.label = "Last activity";
    tdLast.appendChild(timeEl(sess.last_activity_at, true, "ts"));
    tr.appendChild(tdLast);

    const tdEvents = el("td", "mono");
    tdEvents.dataset.label = "Events";
    tdEvents.textContent = String(sess.event_count);
    tr.appendChild(tdEvents);

    const tdId = el("td");
    tdId.dataset.label = "Session";
    const idRow = el("div", "row-actions");
    const a = el("a", "mono", sess.session_id.slice(0, 8) + "…");
    a.href = "/sessions/" + encodeURIComponent(sess.session_id);
    a.title = sess.session_id;
    idRow.appendChild(a);
    const copyBtn = el("button", "btn-ghost btn-sm", "Copy");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => copyText(sess.session_id, copyBtn));
    idRow.appendChild(copyBtn);
    tdId.appendChild(idRow);
    tr.appendChild(tdId);

    const tdAct = el("td");
    tdAct.dataset.label = "Actions";
    const actRow = el("div", "row-actions");
    if (sess.live || !isTerminalStatus(sess.status)) {
      const stopBtn = el("button", "btn-danger btn-sm", "Stop");
      stopBtn.type = "button";
      stopBtn.addEventListener("click", () => {
        inlineConfirm(
          confirmSlot,
          "Stops the VM and marks session " + sess.session_id.slice(0, 8) + " stopped. Its event log stays here.",
          "Confirm stop",
          "btn-danger",
          async () => {
            await api("/api/sessions/" + encodeURIComponent(sess.session_id) + "/stop", { method: "POST" });
            showToast("Session stopped.", "ok");
            refresh();
          },
        );
      });
      actRow.appendChild(stopBtn);
    } else if (!sess.archived) {
      const archBtn = el("button", "btn-ghost btn-sm", "Archive");
      archBtn.type = "button";
      archBtn.addEventListener("click", async () => {
        archBtn.disabled = true;
        try {
          await api("/api/sessions/" + encodeURIComponent(sess.session_id) + "/archive", { method: "POST" });
          showToast("Session archived.", "ok");
          refresh();
        } catch (e) {
          archBtn.disabled = false;
          showToast("Archive failed (" + e.message + "). Try again.", "err");
        }
      });
      actRow.appendChild(archBtn);
    } else {
      const restBtn = el("button", "btn-ghost btn-sm", "Restore");
      restBtn.type = "button";
      restBtn.addEventListener("click", async () => {
        restBtn.disabled = true;
        try {
          await api("/api/sessions/" + encodeURIComponent(sess.session_id) + "/unarchive", { method: "POST" });
          showToast("Session restored.", "ok");
          refresh();
        } catch (e) {
          restBtn.disabled = false;
          showToast("Restore failed (" + e.message + "). Try again.", "err");
        }
      });
      actRow.appendChild(restBtn);
    }
    tdAct.appendChild(actRow);
    tr.appendChild(tdAct);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  container.replaceChildren(wrap);
}

async function renderSessionsPage(seq) {
  const sessions = sortSessionsByActivity(await api("/api/sessions"));
  if (seq !== renderSeq) return;
  latestSessionsCache = sessions;
  updateBadgeEl(navBadgeSessions, sessions.filter((x) => !x.archived && x.status === "waiting").length);
  document.title = "CAC: Sessions";

  const activeEl = typeof document.activeElement !== "undefined" ? document.activeElement : null;
  const keepSearchFocus = activeEl && activeEl.id === "sess-search";
  const selStart = keepSearchFocus && typeof activeEl.selectionStart === "number" ? activeEl.selectionStart : null;
  const selEnd = keepSearchFocus && typeof activeEl.selectionEnd === "number" ? activeEl.selectionEnd : null;

  const { s, body } = sectionEl("Sessions");
  populateSessionsBody(body, sessions);
  main.replaceChildren(s);

  if (keepSearchFocus && typeof document.getElementById === "function") {
    const nextSearch = document.getElementById("sess-search");
    if (nextSearch && typeof nextSearch.focus === "function") {
      nextSearch.focus();
      if (selStart !== null && selEnd !== null && typeof nextSearch.setSelectionRange === "function") {
        nextSearch.setSelectionRange(selStart, selEnd);
      }
    }
  }
}

function buildSystemSection(sys) {
  const dlq = (sys && sys.dlq) || [];
  updateBadgeEl(navBadgeSystem, dlq.length);
  const { s, body } = sectionEl("System");
  if (!dlq.length) {
    body.appendChild(el("p", "muted", "Dead-letter queue is empty. Every published event landed in the log."));
    return s;
  }
  s.classList.add("dlq-alert");
  body.appendChild(el("p", "err", dlq.length + " dead-lettered " + (dlq.length === 1 ? "message" : "messages") + ". " + (dlq.length === 1 ? "This event" : "These events") + " failed validation and stayed out of the log."));
  for (const m of dlq) {
    const d = el("div", "call");
    d.appendChild(el("span", "tool", m.type));
    const meta = el("span", "meta", "  · session " + String(m.session_id).slice(0, 8) + "… · seq " + m.seq + " · attempts " + m.attempts + " · dead-lettered ");
    meta.appendChild(timeEl(m.dead_lettered_at, true));
    d.appendChild(meta);
    d.appendChild(el("div", "err small", m.last_error || ""));
    body.appendChild(d);
  }
  return s;
}

async function renderSystemPage(seq) {
  const sys = await api("/api/system");
  if (seq !== renderSeq) return;
  document.title = "CAC: System";
  main.replaceChildren(buildSystemSection(sys));
}

function shortSha(sha) {
  return sha ? String(sha).slice(0, 12) : "";
}

function buildEnvironmentsSection(envs) {
  updateBadgeEl(navBadgeEnvs, envs.filter((x) => !x.archived && x.status === "pending_approval").length);
  const { s, body } = sectionEl("Environments");
  if (!envs.length) {
    body.appendChild(el("p", "muted", "No environments yet. Tensor starts them with env.setup_start."));
    return s;
  }
  for (const env of envs) {
    const wrap = el("div", "call");
    const head = el("div");
    head.appendChild(el("span", "tool", env.name));
    head.appendChild(el("span", null, "  "));
    head.appendChild(badge(env.status));
    const meta = [];
    meta.push(env.provider || "");
    meta.push(env.version > 0 ? "v" + env.version + " published" : "unpublished");
    if (env.script_revision) meta.push("script rev " + env.script_revision + " of " + env.script_history.length);
    const metaEl = el("span", "meta", "  · " + meta.filter(Boolean).join(" · "));
    const envTs = env.updated_at || env.created_at;
    if (envTs) {
      metaEl.appendChild(document.createTextNode(env.updated_at ? " · updated " : " · created "));
      metaEl.appendChild(timeEl(envTs, true));
    }
    head.appendChild(metaEl);
    wrap.appendChild(head);

    if (env.status === "publishing") {
      const pub = env.publishing || {};
      const pubBox = el("div", "env-publishing");
      const pubParts = ["Clean-room verification running"];
      if (pub.script_revision != null) pubParts.push("rev " + pub.script_revision);
      if (pub.target_version != null) pubParts.push("v" + pub.target_version);
      const line = el("div", null, pubParts.join(" · ") + (pub.started_at ? " · started " : ""));
      if (pub.started_at) line.appendChild(timeEl(pub.started_at, true));
      pubBox.appendChild(line);
      wrap.appendChild(pubBox);
    }

    if (env.last_publish_error) {
      const pe = env.last_publish_error;
      const errBox = el("div", "env-error");
      const errHead = ["Publish verification failed"];
      if (pe.script_revision != null) errHead.push("rev " + pe.script_revision);
      if (pe.exit_code != null) errHead.push("exit " + pe.exit_code);
      if (pe.duration_ms != null) errHead.push(formatDuration(pe.duration_ms));
      const headLine = el("div", null, errHead.join(" · ") + (pe.at ? " · " : ""));
      if (pe.at) headLine.appendChild(timeEl(pe.at, true));
      errBox.appendChild(headLine);
      if (pe.message) errBox.appendChild(el("div", "mono", pe.message));
      wrap.appendChild(errBox);
    }

    const hasPublishedScript = env.version > 0 && env.published_script != null;
    const draftDiffersFromPublished =
      hasPublishedScript &&
      (env.status !== "published" ||
        (env.published_script_revision != null && env.script_revision !== env.published_script_revision) ||
        (env.published_script_sha256 && env.script_sha256 && env.script_sha256 !== env.published_script_sha256));

    if (hasPublishedScript) {
      const pubBlock = el("div", "env-script-block");
      const pubParts = ["Published script (v" + env.version];
      if (env.published_script_revision != null) pubParts.push("rev " + env.published_script_revision);
      if (env.published_script_sha256) pubParts.push("sha256 " + shortSha(env.published_script_sha256));
      const pubLabel = el("div", "env-script-label", pubParts.join(" · ") + ")");
      if (env.published_script_sha256) pubLabel.title = env.published_script_sha256;
      pubBlock.appendChild(pubLabel);
      pubBlock.appendChild(el("pre", "script", env.published_script));
      wrap.appendChild(pubBlock);
    }

    if (!hasPublishedScript || draftDiffersFromPublished) {
      const curBlock = el("div", "env-script-block");
      const pubInfo = env.publishing || null;
      const curSha = (pubInfo && pubInfo.script_sha256) || env.pending_script_sha256 || env.approved_script_sha256 || env.script_sha256;
      const curRev = (pubInfo && pubInfo.script_revision) || env.pending_script_revision || env.approved_script_revision || env.script_revision;
      const roleLabel =
        env.status === "pending_approval" ? "Pending approval script"
        : env.status === "publishing" ? "Verifying script"
        : env.status === "approved" ? "Approved script"
        : hasPublishedScript ? "Draft script (unpublished)"
        : "Setup script";
      if (env.current_script != null) {
        const curParts = [roleLabel];
        if (curRev) curParts.push("rev " + curRev);
        if (curSha) curParts.push("sha256 " + shortSha(curSha));
        const curLabel = el("div", "env-script-label", curParts.join(" · "));
        if (curSha) curLabel.title = curSha;
        curBlock.appendChild(curLabel);
      }
      curBlock.appendChild(el("pre", "script", env.current_script != null ? env.current_script : "No setup script recorded yet."));
      wrap.appendChild(curBlock);
    }

    if (env.status === "pending_approval") {
      const actions = el("div", "env-actions");
      const status = el("span", "muted small", "");
      const pendingRev = env.pending_script_revision != null ? env.pending_script_revision : env.script_revision;
      const pendingSha = env.pending_script_sha256 || env.script_sha256;
      const mkBtn = (label, cls, action) => {
        const b = el("button", cls, label);
        b.addEventListener("click", async () => {
          b.disabled = true;
          try {
            await api("/api/environments/" + encodeURIComponent(env.name) + "/" + action, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ script_revision: pendingRev, script_sha256: pendingSha }),
            });
            status.textContent = action === "approve" ? "Approved. Event appended to the log." : "Rejected. Event appended to the log.";
            showToast(status.textContent, "ok");
            refresh();
          } catch (e) {
            if (e && e.status === 409) {
              status.textContent = "Script changed before approval saved. Reloading the latest revision.";
              showToast(status.textContent, "err");
              refresh();
            } else {
              status.textContent = "Save failed (" + e.message + "). Try again.";
              b.disabled = false;
            }
          }
        });
        return b;
      };
      actions.appendChild(mkBtn("Approve", "btn-approve", "approve"));
      actions.appendChild(mkBtn("Reject", "btn-reject", "reject"));
      actions.appendChild(status);
      actions.appendChild(el("span", "muted small", "Appends one decision event. Tensor publishes the verified environment separately."));
      wrap.appendChild(actions);
    }
    body.appendChild(wrap);
  }
  return s;
}

async function renderEnvironmentsPage(seq) {
  const envs = dedupeEnvironments(await api("/api/environments"));
  if (seq !== renderSeq) return;
  document.title = "CAC: Environments";
  main.replaceChildren(buildEnvironmentsSection(envs));
}

async function renderDetail(id, seq) {
  const st = await api("/api/sessions/" + encodeURIComponent(id));
  if (seq !== renderSeq) return;
  document.title = "CAC: " + (st.project || id.slice(0, 8));
  const nodes = [];

  const head = el("div", "detail-head");
  head.appendChild(badge(st.status));
  head.appendChild(el("span", st.live ? "tag tag-live" : "tag", st.live ? "Live VM" : "Historical"));
  if (st.kind === "setup") head.appendChild(el("span", "tag tag-setup", "Setup"));
  if (st.archived) head.appendChild(el("span", "tag tag-archived", "Archived"));
  if (st.project) {
    const pLink = el("a", "trunc", st.project);
    pLink.href = "/?q=" + encodeURIComponent(st.project);
    pLink.title = "Filter sessions by project " + st.project;
    head.appendChild(pLink);
  }
  if (st.environment) {
    if (st.environment !== "default") {
      const eLink = el("a", "trunc", st.environment);
      eLink.href = "/environments/" + encodeURIComponent(st.environment);
      eLink.title = "Open environment " + st.environment;
      head.appendChild(eLink);
    } else {
      head.appendChild(el("span", "trunc muted", st.environment));
    }
  }
  if (st.provider) head.appendChild(el("span", "muted small", st.provider));
  const headMeta = el("span", "muted small");
  if (st.created_at) {
    headMeta.appendChild(document.createTextNode("created "));
    headMeta.appendChild(timeEl(st.created_at, false));
    headMeta.appendChild(document.createTextNode(" · "));
  }
  headMeta.appendChild(document.createTextNode("last activity "));
  headMeta.appendChild(timeEl(st.last_activity_at, true));
  headMeta.appendChild(document.createTextNode(" · " + st.event_count + " events"));
  head.appendChild(headMeta);
  const back = el("a", "back-link", "All sessions"); back.href = "/";
  head.appendChild(back);
  nodes.push(head);

  const mgmtWrap = el("div");
  const mgmtRow = el("div", "env-actions");
  mgmtRow.style = "margin: 0 0 12px;";
  mgmtRow.appendChild(el("span", "mono small muted", id));
  const copyIdBtn = el("button", "btn-ghost btn-sm", "Copy ID");
  copyIdBtn.type = "button";
  copyIdBtn.addEventListener("click", () => copyText(id, copyIdBtn));
  mgmtRow.appendChild(copyIdBtn);
  const detailConfirmSlot = el("div");
  if (st.live || !isTerminalStatus(st.status)) {
    const stopBtn = el("button", "btn-danger btn-sm", "Stop session");
    stopBtn.type = "button";
    stopBtn.addEventListener("click", () => {
      inlineConfirm(
        detailConfirmSlot,
        "Stops the VM and marks this session stopped. Its event log stays here.",
        "Confirm stop",
        "btn-danger",
        async () => {
          await api("/api/sessions/" + encodeURIComponent(id) + "/stop", { method: "POST" });
          showToast("Session stopped.", "ok");
          refresh();
        },
      );
    });
    mgmtRow.appendChild(stopBtn);
  } else if (!st.archived) {
    const archBtn = el("button", "btn-ghost btn-sm", "Archive session");
    archBtn.type = "button";
    archBtn.addEventListener("click", async () => {
      archBtn.disabled = true;
      try {
        await api("/api/sessions/" + encodeURIComponent(id) + "/archive", { method: "POST" });
        showToast("Session archived.", "ok");
        refresh();
      } catch (e) {
        archBtn.disabled = false;
        showToast("Archive failed (" + e.message + "). Try again.", "err");
      }
    });
    mgmtRow.appendChild(archBtn);
  } else {
    const restBtn = el("button", "btn-ghost btn-sm", "Restore session");
    restBtn.type = "button";
    restBtn.addEventListener("click", async () => {
      restBtn.disabled = true;
      try {
        await api("/api/sessions/" + encodeURIComponent(id) + "/unarchive", { method: "POST" });
        showToast("Session restored.", "ok");
        refresh();
      } catch (e) {
        restBtn.disabled = false;
        showToast("Restore failed (" + e.message + "). Try again.", "err");
      }
    });
    mgmtRow.appendChild(restBtn);
  }
  mgmtWrap.appendChild(mgmtRow);
  mgmtWrap.appendChild(detailConfirmSlot);
  nodes.push(mgmtWrap);

  if (st.waiting) {
    const { s, body } = sectionEl("Waiting for Sean");
    s.classList.add("waiting");
    body.appendChild(el("div", "waiting-q", st.waiting.question));
    const wp = el("p", "muted small");
    wp.appendChild(document.createTextNode("Waiting since "));
    wp.appendChild(timeEl(st.waiting.since, true));
    wp.appendChild(document.createTextNode(". Answer in the Muse or leave a note below."));
    body.appendChild(wp);
    nodes.push(s);
  }

  if (st.completion || st.failure) {
    const { s, body } = sectionEl(st.completion ? "Outcome: Completed" : "Outcome: Failed");
    const info = st.completion || st.failure;
    const text = st.completion ? st.completion.summary : st.failure.error;
    body.appendChild(el("div", null, text || "No summary recorded."));
    const op = el("p", "muted small");
    op.appendChild(document.createTextNode(st.completion ? "Completed " : "Failed "));
    op.appendChild(timeEl(info.at, true));
    body.appendChild(op);
    nodes.push(s);
  }

  {
    const doneCount = st.todos.filter((t) => t.status === "done").length;
    const title = st.todos.length ? "Todos (" + doneCount + "/" + st.todos.length + " done)" : "Todos";
    const { s, body } = sectionEl(title);
    if (!st.todos.length) body.appendChild(el("p", "muted", "No todos yet."));
    else {
      const prog = el("div", "todo-progress");
      const bar = el("div", "todo-progress-bar");
      bar.style = "width: " + Math.round((doneCount / st.todos.length) * 100) + "%;";
      prog.appendChild(bar);
      body.appendChild(prog);
      const ul = el("ul", "todo-list");
      for (const t of st.todos) {
        const isDone = t.status === "done";
        const isProg = t.status === "in_progress" || t.status === "in-progress";
        const rowCls = isDone ? "todo-item todo-done" : isProg ? "todo-item todo-in-progress" : "todo-item todo-pending";
        const li = el("li", rowCls);
        li.appendChild(el("span", "todo-ind", isDone ? "✓" : isProg ? "•" : "○"));
        li.appendChild(el("span", "badge st-" + (isDone ? "done" : isProg ? "waiting" : "idle"), isDone ? "done" : isProg ? "in progress" : String(t.status || "pending").replace(/_/g, " ")));
        li.appendChild(el("span", "todo-text", t.text));
        ul.appendChild(li);
      }
      body.appendChild(ul);
    }
    nodes.push(s);
  }

  {
    const { s, body } = sectionEl("Messages");
    if (!st.messages.length) body.appendChild(el("p", "muted", "No messages yet."));
    for (const m of st.messages) {
      const d = el("div", "msg");
      d.appendChild(timeEl(m.ts, false, "ts"));
      d.appendChild(el("span", null, m.text));
      body.appendChild(d);
    }
    nodes.push(s);
  }

  {
    const tcFilter = toolFilterBySession.get(id) || { query: "", status: "all", newestFirst: false };
    toolFilterBySession.set(id, tcFilter);
    const failedTotal = filterToolCalls(st.tool_calls, { status: "failed" }).length;
    const finishedDurs = st.tool_calls.filter((c) => typeof c.duration_ms === "number").map((c) => c.duration_ms);
    const avgMs = finishedDurs.length ? Math.round(finishedDurs.reduce((a, b) => a + b, 0) / finishedDurs.length) : null;
    const summaryParts = [st.tool_calls.length + " calls"];
    if (failedTotal > 0) summaryParts.push(failedTotal + " failed");
    if (avgMs !== null) summaryParts.push("avg " + formatDuration(avgMs));

    const { s, body } = sectionEl("Tool calls");
    if (!st.tool_calls.length) {
      body.appendChild(el("p", "muted", "No tool calls yet."));
    } else {
      body.appendChild(el("div", "muted small", summaryParts.join(" · ")));
      const tcToolbar = el("div", "toolbar");
      tcToolbar.style = "margin-top: 8px;";
      const tcSearch = el("input", "search-input");
      tcSearch.id = "tc-search";
      tcSearch.type = "search";
      tcSearch.placeholder = "Filter tool calls by tool, target, or error";
      tcSearch.value = tcFilter.query;
      const tcListWrap = el("div");
      const drawToolCalls = () => {
        const shown = filterToolCalls(st.tool_calls, tcFilter);
        if (!shown.length) {
          tcListWrap.replaceChildren(el("p", "muted small", "No tool calls match this filter."));
          return;
        }
        const items = [];
        for (const c of shown) {
          const d = el("div", "call");
          d.appendChild(timeEl(c.started_at, false, "ts"));
          d.appendChild(el("span", "tool", c.tool));
          if (c.target) d.appendChild(el("span", "target", "  " + c.target));
          const metaEl = el("span", "meta");
          if (c.finished_at) {
            const dur = formatDuration(c.duration_ms);
            if (dur) metaEl.appendChild(document.createTextNode("  · " + dur));
            if (c.exit_status !== undefined) {
              metaEl.appendChild(document.createTextNode("  · "));
              const ok = c.exit_status === 0 || c.exit_status === "0" || c.exit_status === "ok";
              metaEl.appendChild(el("span", ok ? "exit-ok" : "exit-fail", "exit " + c.exit_status));
            }
          } else {
            metaEl.appendChild(document.createTextNode("  · "));
            metaEl.appendChild(el("span", "exit-run", "running"));
          }
          d.appendChild(metaEl);
          if (c.error) d.appendChild(el("div", "err small", c.error));
          items.push(d);
        }
        tcListWrap.replaceChildren(...items);
      };
      tcSearch.addEventListener("input", () => {
        tcFilter.query = tcSearch.value;
        drawToolCalls();
      });
      tcToolbar.appendChild(tcSearch);

      const mkTcChip = (label, statusKey) => {
        const b = el("button", "kpi-pill" + (tcFilter.status === statusKey ? " active" : ""), label);
        b.type = "button";
        b.addEventListener("click", () => {
          tcFilter.status = statusKey;
          for (const sib of tcToolbar.querySelectorAll ? [] : []) void sib;
          for (const child of tcToolbar.children) {
            if (child.dataset && child.dataset.tcStatus) {
              child.className = "kpi-pill" + (child.dataset.tcStatus === tcFilter.status ? " active" : "");
            }
          }
          drawToolCalls();
        });
        b.dataset.tcStatus = statusKey;
        return b;
      };
      tcToolbar.appendChild(mkTcChip("All", "all"));
      tcToolbar.appendChild(mkTcChip("Failed (" + failedTotal + ")", "failed"));
      tcToolbar.appendChild(mkTcChip("Running", "running"));
      const orderBtn = el("button", "btn-ghost btn-sm", tcFilter.newestFirst ? "Newest first" : "Oldest first");
      orderBtn.type = "button";
      orderBtn.addEventListener("click", () => {
        tcFilter.newestFirst = !tcFilter.newestFirst;
        orderBtn.textContent = tcFilter.newestFirst ? "Newest first" : "Oldest first";
        drawToolCalls();
      });
      tcToolbar.appendChild(orderBtn);
      body.appendChild(tcToolbar);
      drawToolCalls();
      body.appendChild(tcListWrap);
    }
    nodes.push(s);
  }

  {
    const { s, body } = sectionEl("Processes");
    if (!st.processes.length) body.appendChild(el("p", "muted", "No background processes."));
    for (const p of st.processes) {
      const d = el("div", "call");
      d.appendChild(el("span", "tool", p.command || "Unknown command"));
      const pm = el("span", "meta", "  · pid " + (p.pid != null ? p.pid : "?") + " · ");
      if (p.exited_at) {
        const stateText = "exited" + (p.exit_code != null ? " (" + p.exit_code + ")" : "");
        const stateCls = p.exit_code === 0 ? "exit-ok" : p.exit_code != null ? "exit-fail" : null;
        pm.appendChild(el("span", stateCls, stateText));
      } else {
        pm.appendChild(el("span", "exit-run", "running"));
      }
      pm.appendChild(document.createTextNode(" · started "));
      pm.appendChild(timeEl(p.started_at, true));
      if (p.exited_at) {
        pm.appendChild(document.createTextNode(" · exited "));
        pm.appendChild(timeEl(p.exited_at, true));
      }
      d.appendChild(pm);
      body.appendChild(d);
    }
    nodes.push(s);
  }

  {
    const { s, body } = sectionEl("Event log (" + st.event_count + ")");
    const evControls = el("div", "env-actions");
    const isOpen = !!eventLogOpenBySession.get(id);
    const evToggleBtn = el("button", "btn-ghost btn-sm", isOpen ? "Hide event log" : "Load event log");
    evToggleBtn.type = "button";
    const evWrap = el("div");
    const renderEventsRows = (events) => {
      if (!events.length) {
        evWrap.replaceChildren(el("p", "muted small", "No events recorded yet."));
        return;
      }
      const rows = [];
      for (const ev of events) {
        const row = el("div", "call");
        row.appendChild(el("span", "meta", "#" + ev.seq + " "));
        row.appendChild(timeEl(ev.ts, false, "ts"));
        row.appendChild(el("span", "tool", ev.type));
        let summary = "";
        try {
          summary = JSON.stringify(ev.payload || {});
        } catch {
          summary = "";
        }
        if (summary && summary !== "{}") {
          if (summary.length > 220) summary = summary.slice(0, 217) + "...";
          row.appendChild(el("div", "meta", summary));
        }
        rows.push(row);
      }
      evWrap.replaceChildren(...rows);
    };
    const loadEvents = async () => {
      evToggleBtn.disabled = true;
      try {
        const res = await api("/api/sessions/" + encodeURIComponent(id) + "/events");
        eventLogCacheBySession.set(id, res.events || []);
        eventLogOpenBySession.set(id, true);
        evToggleBtn.textContent = "Hide event log";
        renderEventsRows(res.events || []);
      } catch (e) {
        evWrap.replaceChildren(el("p", "err small", "Load failed (" + e.message + "). Try again."));
      } finally {
        evToggleBtn.disabled = false;
      }
    };
    evToggleBtn.addEventListener("click", () => {
      if (eventLogOpenBySession.get(id)) {
        eventLogOpenBySession.set(id, false);
        evToggleBtn.textContent = "Load event log";
        evWrap.replaceChildren();
      } else {
        void loadEvents();
      }
    });
    evControls.appendChild(evToggleBtn);
    body.appendChild(evControls);
    if (isOpen) {
      const cached = eventLogCacheBySession.get(id);
      if (cached) renderEventsRows(cached);
      void loadEvents();
    }
    body.appendChild(evWrap);
    nodes.push(s);
  }

  {
    const { s, body } = sectionEl("Intent notes for Tensor");
    for (const n of st.intent_notes || []) {
      const d = el("div", "note");
      d.appendChild(timeEl(n.ts, true, "ts muted small"));
      d.appendChild(document.createTextNode("  "));
      d.appendChild(el("span", null, n.text));
      body.appendChild(d);
    }
    const p = el("p", "muted small", "Appends a note to this session's event log for Tensor to read on its next turn.");
    body.appendChild(p);
    const ta = el("textarea");
    ta.placeholder = "Write a note for Tensor";
    const savedDraft = draftNotesBySession.get(id);
    if (savedDraft) ta.value = savedDraft;
    ta.addEventListener("input", () => {
      if (ta.value) draftNotesBySession.set(id, ta.value);
      else draftNotesBySession.delete(id);
    });
    const btn = el("button", "btn-primary", "Append note");
    const status = el("span", "muted small", "");
    btn.addEventListener("click", async () => {
      const text = ta.value.trim();
      if (!text) return;
      btn.disabled = true;
      try {
        await api("/api/sessions/" + encodeURIComponent(id) + "/notes", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
        });
        ta.value = "";
        draftNotesBySession.delete(id);
        status.textContent = "Note appended.";
        showToast("Note appended.", "ok");
        refresh();
      } catch (e) {
        status.textContent = "Save failed (" + e.message + "). Your text stays in the box. Try again.";
      } finally {
        btn.disabled = false;
      }
    });
    body.appendChild(ta);
    const actions = el("div", "note-actions");
    actions.appendChild(btn);
    actions.appendChild(status);
    body.appendChild(actions);
    nodes.push(s);
  }
  main.replaceChildren(...nodes);
}

let renderSeq = 0;
let renderedRouteKey = "";

async function refresh() {
  const seq = ++renderSeq;
  const route = resolveDashboardRoute(location.pathname) || { page: "sessions", sessionId: null };
  updateNav(route);
  const routeKey = route.page + ":" + (route.sessionId || "") + ":" + (route.envName || "");
  if (routeKey !== renderedRouteKey) {
    renderedRouteKey = routeKey;
    main.replaceChildren(el("p", "muted", "Loading..."));
  }
  try {
    if (route.page === "session_detail" && route.sessionId) await renderDetail(route.sessionId, seq);
    else if (route.page === "environments") await renderEnvironmentsPage(seq);
    else if (route.page === "system") await renderSystemPage(seq);
    else await renderSessionsPage(seq);
  } catch (e) {
    if (seq !== renderSeq) return;
    main.replaceChildren(el("p", "err", "Load failed (" + e.message + "). Reload to try again."));
  }
}

function navigate(pathname) {
  let targetPath = pathname;
  let targetSearch = "";
  const qIdx = pathname.indexOf("?");
  if (qIdx !== -1) {
    targetPath = pathname.slice(0, qIdx);
    targetSearch = pathname.slice(qIdx);
  }
  const curSearch = typeof location.search === "string" ? location.search : "";
  if (targetPath === location.pathname && targetSearch === curSearch) return;
  if (typeof history !== "undefined" && typeof history.pushState === "function") {
    history.pushState(null, "", pathname);
    if (targetPath === "/") readSessionsFilterFromUrl();
    refresh();
  }
}

let qjIsOpen = false;
function closeQuickJump() {
  qjIsOpen = false;
  if (qjRoot) qjRoot.replaceChildren();
}

async function openQuickJump() {
  if (!qjRoot || qjIsOpen) return;
  qjIsOpen = true;
  const scrim = el("div", "qj-scrim");
  const dialog = el("div", "qj-dialog");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", "Quick jump");
  const head = el("div", "code-head");
  head.appendChild(el("strong", null, "Quick jump"));
  const closeBtn = el("button", "btn-ghost btn-sm", "Esc");
  closeBtn.type = "button";
  closeBtn.addEventListener("click", closeQuickJump);
  head.appendChild(closeBtn);
  dialog.appendChild(head);

  const input = el("input");
  input.id = "qj-input";
  input.type = "search";
  input.placeholder = "Jump to a session, environment, or page";
  dialog.appendChild(input);

  const list = el("div", "qj-list");
  list.appendChild(el("p", "muted small", "Loading..."));
  dialog.appendChild(list);

  scrim.addEventListener("click", (e) => {
    if (e.target === scrim) closeQuickJump();
  });
  scrim.appendChild(dialog);
  qjRoot.replaceChildren(scrim);
  if (typeof input.focus === "function") input.focus();

  const items = [
    { kind: "Page", title: "Sessions", sub: "/", href: "/" },
    { kind: "Page", title: "Environments", sub: "/environments", href: "/environments" },
    { kind: "Page", title: "System", sub: "/system", href: "/system" },
  ];
  let selIndex = 0;
  let visibleItems = items;

  const renderQjList = () => {
    const q = input.value.trim().toLowerCase();
    visibleItems = items.filter((it) => !q || (it.title + " " + it.sub + " " + it.kind).toLowerCase().includes(q)).slice(0, 20);
    if (selIndex >= visibleItems.length) selIndex = Math.max(0, visibleItems.length - 1);
    if (!visibleItems.length) {
      list.replaceChildren(el("p", "muted small", "No matches."));
      return;
    }
    const rows = visibleItems.map((it, idx) => {
      const b = el("button", "qj-item" + (idx === selIndex ? " sel" : ""));
      b.type = "button";
      b.appendChild(el("span", null, it.title));
      b.appendChild(el("span", "muted small", it.kind + (it.sub ? " · " + it.sub : "")));
      b.addEventListener("click", () => {
        closeQuickJump();
        navigate(it.href);
      });
      return b;
    });
    list.replaceChildren(...rows);
  };

  input.addEventListener("input", () => {
    selIndex = 0;
    renderQjList();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeQuickJump();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (visibleItems.length) selIndex = (selIndex + 1) % visibleItems.length;
      renderQjList();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (visibleItems.length) selIndex = (selIndex - 1 + visibleItems.length) % visibleItems.length;
      renderQjList();
    } else if (e.key === "Enter" && visibleItems[selIndex]) {
      e.preventDefault();
      const targetHref = visibleItems[selIndex].href;
      closeQuickJump();
      navigate(targetHref);
    }
  });

  renderQjList();
  try {
    const [sessionsRes, envsRes] = await Promise.all([api("/api/sessions"), api("/api/environments")]);
    for (const env of dedupeEnvironments(envsRes || [])) {
      items.push({
        kind: "Environment",
        title: env.name,
        sub: env.status + (env.provider ? " · " + env.provider : ""),
        href: "/environments/" + encodeURIComponent(env.name),
      });
    }
    for (const sess of sortSessionsByActivity(sessionsRes || [])) {
      items.push({
        kind: "Session",
        title: (sess.project || sess.session_id.slice(0, 8)) + " (" + sess.status + ")",
        sub: (sess.environment || "default") + " · " + sess.session_id.slice(0, 8),
        href: "/sessions/" + encodeURIComponent(sess.session_id),
      });
    }
    if (qjIsOpen) renderQjList();
  } catch {
    if (qjIsOpen) renderQjList();
  }
}

if (qjOpenBtn && typeof qjOpenBtn.addEventListener === "function") {
  qjOpenBtn.addEventListener("click", () => {
    void openQuickJump();
  });
}

if (typeof document.addEventListener === "function") {
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && String(e.key || "").toLowerCase() === "k") {
      e.preventDefault();
      if (qjIsOpen) closeQuickJump();
      else void openQuickJump();
      return;
    }
    if (e.key === "Escape" && qjIsOpen) {
      e.preventDefault();
      closeQuickJump();
      return;
    }
    const t = e.target;
    const tag = t && (t.tagName || t.tag) ? String(t.tagName || t.tag).toUpperCase() : "";
    if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
      e.preventDefault();
      void openQuickJump();
    }
  });
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (typeof history === "undefined" || typeof history.pushState !== "function") return;
    let node = e.target;
    while (node && (node.tagName || node.tag) !== "A") node = node.parentElement;
    if (!node || typeof node.getAttribute !== "function") return;
    const href = node.getAttribute("href");
    if (!href || href.startsWith("#") || node.target || (typeof node.hasAttribute === "function" && node.hasAttribute("download"))) return;
    let targetUrl;
    try {
      targetUrl = new URL(href, location.href || "http://localhost");
    } catch {
      return;
    }
    if (location.origin && targetUrl.origin !== location.origin) return;
    if (!resolveDashboardRoute(targetUrl.pathname)) return;
    e.preventDefault();
    navigate(targetUrl.pathname + (targetUrl.search || ""));
  });
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("popstate", () => {
    if (location.pathname === "/") readSessionsFilterFromUrl();
    refresh();
  });
}
refresh();
setInterval(refreshRelativeTimes, 60_000);
const es = new EventSource("/api/events");
es.onopen = () => {
  liveEl.className = "live on";
  if (liveTextEl) liveTextEl.textContent = "Live";
};
es.onerror = () => {
  liveEl.className = "live off";
  if (liveTextEl) {
    liveTextEl.textContent = typeof EventSource !== "undefined" && es.readyState === EventSource.CONNECTING ? "Reconnecting..." : "Disconnected";
  }
};
let refreshQueued = false;
es.onmessage = () => {
  if (refreshQueued) return;
  refreshQueued = true;
  setTimeout(() => { refreshQueued = false; refresh(); }, 150);
};
</script>
</body>
</html>
`;
}
