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
    ? `<form method="post" action="/logout" class="logout-form"><button type="submit" class="btn-ghost btn-sm sidebar-footer-btn" aria-label="Sign out"><span class="sidebar-label-text">Sign out</span><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><path d="m16 17 5-5-5-5M21 12H9" /></svg></button></form>`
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
<aside class="sidebar" data-collapsed="false" aria-label="Sidebar"><script>try{if(localStorage.getItem("cac_sidebar_collapsed")==="1")document.querySelector(".sidebar").setAttribute("data-collapsed","true");}catch(e){}</script>
  <div class="sidebar-head">
    <div class="sidebar-brand"><span class="brand">CAC</span><span class="sub sidebar-label-text">Session log</span></div>
    <button type="button" id="sidebar-toggle" class="btn-ghost btn-sm sidebar-toggle" title="Collapse sidebar" aria-expanded="true" aria-controls="sidebar-nav" aria-label="Collapse sidebar"><span aria-hidden="true">«</span></button>
  </div>
  <nav id="sidebar-nav" class="sidebar-nav" aria-label="Primary">
    <div class="sidebar-group-item"><a id="nav-sessions" href="/" class="sidebar-group" aria-label="Sessions" title="Sessions"><span class="sidebar-label-text">Sessions</span><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13M8 12h13M8 18h13" /><circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" /><circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" /><circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" /></svg><span id="nav-badge-sessions" class="nav-badge" hidden></span></a><div class="sidebar-subgroups"></div></div>
    <div class="sidebar-group-item"><a id="nav-envs" href="/environments" class="sidebar-group" aria-label="Environments" title="Environments"><span class="sidebar-label-text">Environments</span><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 20 7.5v9L12 21l-8-4.5v-9L12 3Z" /><path d="m4 7.5 8 4.5 8-4.5M12 12v9" /></svg><span id="nav-badge-envs" class="nav-badge" hidden></span></a><div class="sidebar-subgroups"></div></div>
    <div class="sidebar-group-item"><a id="nav-system" href="/system" class="sidebar-group" aria-label="System" title="System"><span class="sidebar-label-text">System</span><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" /></svg><span id="nav-badge-system" class="nav-badge danger" hidden></span></a><div class="sidebar-subgroups"><a id="nav-system-overview" href="/system" class="sidebar-subgroup"><span class="sidebar-label-text">Overview</span></a><a id="nav-system-hooks" href="/system/hooks" class="sidebar-subgroup"><span class="sidebar-label-text">Hooks</span></a><a id="nav-system-storage" href="/system/storage" class="sidebar-subgroup"><span class="sidebar-label-text">Storage</span></a></div></div>
    <div class="sidebar-group-item"><a id="nav-admin" href="/admin" class="sidebar-group" aria-label="Admin" title="Admin"><span class="sidebar-label-text">Admin</span><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V6l7-3Z" /></svg></a><div class="sidebar-subgroups"></div></div>
    <div class="sidebar-group-item"><a id="nav-tokens" href="/tokens" class="sidebar-group" aria-label="Tokens" title="Tokens"><span class="sidebar-label-text">Tokens</span><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4" /></svg></a><div class="sidebar-subgroups"></div></div>
    <div class="sidebar-group-item"><a id="nav-account" href="/account" class="sidebar-group" aria-label="Account" title="Account"><span class="sidebar-label-text">Account</span><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg></a><div class="sidebar-subgroups"></div></div>
  </nav>
  <div class="sidebar-footer">
    <button type="button" id="qj-open" class="btn-ghost btn-sm sidebar-footer-btn" title="Quick jump (Ctrl+K)" aria-label="Search"><span class="sidebar-label-text">Search</span><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8" /><path d="m21 21-4.35-4.35" /></svg></button>
    <button type="button" id="theme-toggle" class="btn-ghost btn-sm sidebar-footer-btn" title="Switch color theme" aria-label="Theme: Auto"><span class="sidebar-label-text">Theme: Auto</span><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none" /></svg></button>
    <span class="live" id="live" aria-live="polite" title="Connecting..."><span class="live-dot" aria-hidden="true"></span><span id="live-text">Connecting...</span></span>
    ${logoutHtml}
  </div>
</aside>
<div class="main-column">
<main id="main" tabindex="-1"><p class="muted">Loading...</p></main>
</div>
<nav class="bottom-nav" aria-label="Mobile navigation">
  <a id="mnav-sessions" href="/">Sessions</a>
  <a id="mnav-envs" href="/environments">Environments</a>
  <a id="mnav-tokens" href="/tokens">Tokens</a>
  <a id="mnav-account" href="/account">Account</a>
  <a id="mnav-system" href="/system">System</a>
  <a id="mnav-admin" href="/admin">Admin</a>
</nav>
<div id="toast-host" class="toast-host" aria-live="polite"></div>
<div id="qj-root"></div>
</div>
<script src="/assets/dashboard.js?v=${bundle.hash}" defer></script>
</body>
</html>`;
}
