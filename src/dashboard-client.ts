// HTML shell for the CAC React dashboard and server-rendered login page.
// The interactive UI is compiled to dist/dashboard/app.js and served at
// /assets/dashboard.js behind dashboard authentication.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DASHBOARD_CSS, THEME_CSS } from "./dashboard-styles.js";

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export interface DashboardBundle {
  code: string;
  hash: string;
}

let cachedBundle: DashboardBundle | null = null;

export function getDashboardBundle(): DashboardBundle {
  if (cachedBundle) return cachedBundle;
  const bundleUrl = new URL("../dashboard/app.js", import.meta.url);
  const code = readFileSync(bundleUrl, "utf8");
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  cachedBundle = { code, hash };
  return cachedBundle;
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
  const bundle = getDashboardBundle();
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
<script>try{var m=localStorage.getItem("cac_theme");if(m==="dark"||m==="light")document.documentElement.setAttribute("data-theme",m);}catch(e){}</script>
<style>
${DASHBOARD_CSS}
</style>
</head>
<body>
<div id="root" data-hash-mode="${opts.hashMode ? "1" : "0"}">
<a class="skip-link" href="#main">Skip to content</a>
<header>
  <span class="brand">CAC</span>
  <span class="sub">Session log</span>
  <nav aria-label="Primary">
    <a id="nav-sessions" href="/">Sessions<span id="nav-badge-sessions" class="nav-badge" hidden></span></a>
    <a id="nav-envs" href="/environments">Environments<span id="nav-badge-envs" class="nav-badge" hidden></span></a>
    <a id="nav-tokens" href="/tokens">Tokens</a>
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
  <a id="mnav-tokens" href="/tokens">Tokens</a>
  <a id="mnav-system" href="/system">System</a>
</nav>
<div id="toast-host" class="toast-host" aria-live="polite"></div>
<div id="qj-root"></div>
</div>
<script src="/assets/dashboard.js?v=${bundle.hash}" defer></script>
</body>
</html>`;
}
