// HTML shell for the CAC React dashboard and server-rendered login page.
// The interactive UI is compiled to dist/dashboard/app.js and served at
// /assets/dashboard.js behind dashboard authentication.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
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

// Content-Security-Policy for the login page (ENC-1045). The page
// carries no script of its own at all: Google sign-in is a plain link
// into the daemon's server-side OIDC flow, and the password form is a
// plain form post. Scripts and connections stay same-origin, frames
// fall under default-src 'none', and no third-party origin appears
// anywhere. The two allowances the Firebase popup flow needed
// (script-src https://apis.google.com for the gapi loader, frame-src
// for the auth iframe, PR #78 under ENC-1044) are gone because
// nothing on this page loads either any more; the regression test
// pins this exact policy so they cannot drift back silently.
export function loginContentSecurityPolicy(): string {
  return (
    `default-src 'none'; ` +
    `script-src 'self'; ` +
    `connect-src 'self'; ` +
    `style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`
  );
}

/**
 * Write the login page response: the one place the login response
 * headers are set, shared by the login GET, the failed password
 * POST, and the failed OIDC callback so the three sites cannot drift.
 */
export function sendLoginPage(
  res: ServerResponse,
  status: number,
  opts?: { error?: string; setCookie?: string | string[]; googleSignIn?: boolean },
): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    ...(opts?.setCookie ? { "set-cookie": opts.setCookie } : {}),
    "content-security-policy": loginContentSecurityPolicy(),
  });
  res.end(buildLoginPage({ error: opts?.error, googleSignIn: opts?.googleSignIn }));
}

export function buildLoginPage(opts?: { error?: string; googleSignIn?: boolean }): string {
  // Google sign-in is a plain link to the OIDC start route
  // (ENC-1045): the daemon runs the authorization-code flow
  // server-side and the callback binds the same session cookie the
  // password form sets, bound to the principal the verified claims
  // produce (tenant, or dashboard operator with the admin claim).
  // The page loads no Firebase SDK and no Google script.
  const error = opts?.error;
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="dark light"><title>CAC dashboard: Log in</title>` +
    `<style>${THEME_CSS}</style></head>` +
    `<body><main class="login-shell"><div class="login-card">` +
    `<div><div class="login-brand">CAC</div><h1>CAC dashboard</h1></div>` +
    (opts?.googleSignIn
      ? `<a class="btn-google" id="google-signin" href="/auth/google/start">Sign in with Google</a>` +
        `<div class="login-divider"><span>or use the dashboard password</span></div>`
      : "") +
    `<form method="post" action="/login" class="login-form">` +
    (error ? `<p role="alert" class="login-error">${escapeHtml(error)}</p>` : "") +
    `<label class="login-field">Password` +
    `<input type="password" name="password" autocomplete="current-password" required></label>` +
    `<button type="submit" class="btn-primary">Log in</button>` +
    `</form></div></main></body></html>`
  );
}

export function buildDashboardPage(opts: { hashMode: boolean }): string {
  const bundle = getDashboardBundle();
  const logoutHtml = opts.hashMode
    ? `<div class="sidebar-settings-divider" role="separator"></div><form method="post" action="/logout" class="sidebar-settings-signout-form"><button type="submit" role="menuitem" class="sidebar-settings-item" aria-label="Sign out"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><path d="M16 17l5-5-5-5" /><path d="M21 12H9" /></svg><span class="sidebar-settings-item-label">Sign out</span></button></form>`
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
    <div class="sidebar-brand"><span class="brand">CAC</span><span class="live" id="live" aria-live="polite" title="Connecting..."><span class="live-dot" aria-hidden="true"></span><span id="live-text">Connecting...</span></span></div>
    <button type="button" id="sidebar-toggle" class="btn-ghost btn-sm sidebar-toggle" title="Collapse sidebar" aria-expanded="true" aria-controls="sidebar-nav" aria-label="Collapse sidebar"><span aria-hidden="true">«</span></button>
  </div>
  <nav id="sidebar-nav" class="sidebar-nav" aria-label="Primary">
    <button type="button" id="qj-open" class="sidebar-group sidebar-action-row" title="Quick jump (Ctrl+K)" aria-label="Search"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8" /><path d="m21 21-4.35-4.35" /></svg><span class="sidebar-label-text">Search</span><span class="sidebar-shortcut-hint sidebar-label-text" aria-hidden="true">Ctrl+K</span></button>
    <a id="nav-envs" href="/environments" class="sidebar-group" aria-label="Environments" title="Environments"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 20 7.5v9L12 21l-8-4.5v-9L12 3Z" /><path d="m4 7.5 8 4.5 8-4.5M12 12v9" /></svg><span class="sidebar-label-text">Environments</span><span id="nav-badge-envs" class="nav-badge" hidden></span></a>
    <div class="sidebar-group-item-sessions">
      <button type="button" class="sidebar-section-caption" data-section="sessions" aria-expanded="true" aria-label="Collapse Sessions section"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13" /><path d="M22 2l-7 20-4-9-9-4 20-7Z" /></svg><span class="sidebar-label-text">Sessions</span><span class="sidebar-section-caption-chevron is-open" aria-hidden="true">›</span></button>
      <a id="nav-sessions" href="/" class="sidebar-group" aria-label="Dashboard" title="Dashboard"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13M8 12h13M8 18h13" /><circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" /><circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" /><circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" /></svg><span class="sidebar-label-text">Dashboard</span><span id="nav-badge-sessions" class="nav-badge" hidden></span></a>
      <div class="sidebar-tree" data-groupby="project"><div class="sidebar-tree-scroll"></div></div>
    </div>
  </nav>
  <div class="sidebar-settings-wrap">
    <div class="sidebar-settings-menu" role="menu" aria-label="Settings" hidden>
      <div class="sidebar-settings-caption">System</div>
      <a id="nav-system-overview" href="/system" role="menuitem" class="sidebar-settings-item"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" /></svg><span class="sidebar-settings-item-label">Overview</span></a>
      <a id="nav-system-hooks" href="/system/hooks" role="menuitem" class="sidebar-settings-item"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></svg><span class="sidebar-settings-item-label">Hooks</span></a>
      <a id="nav-system-storage" href="/system/storage" role="menuitem" class="sidebar-settings-item"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" /><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" /></svg><span class="sidebar-settings-item-label">Storage</span></a>
      <div class="sidebar-settings-divider" role="separator"></div>
      <a id="nav-admin" href="/admin" role="menuitem" class="sidebar-settings-item"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V6l7-3Z" /></svg><span class="sidebar-settings-item-label">Admin</span></a>
      <a id="nav-account" href="/account" role="menuitem" class="sidebar-settings-item"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg><span class="sidebar-settings-item-label">Account</span></a>
      <a id="nav-tokens" href="/tokens" role="menuitem" class="sidebar-settings-item"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4" /></svg><span class="sidebar-settings-item-label">Tokens</span></a>
      <div class="sidebar-settings-divider" role="separator"></div>
      <button type="button" id="theme-toggle" role="menuitem" class="sidebar-settings-item" aria-label="Theme: Auto"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none" /></svg><span class="sidebar-settings-item-label">Theme: Auto</span></button>
      ${logoutHtml}
    </div>
    <button type="button" id="nav-settings" class="sidebar-group sidebar-action-row sidebar-settings-btn" aria-label="Settings" title="Settings" aria-haspopup="menu" aria-expanded="false"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.2" /><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" /></svg><span class="sidebar-label-text">Settings</span><span id="nav-badge-system" class="nav-badge danger" hidden></span><span class="sidebar-settings-caret sidebar-label-text" aria-hidden="true">›</span></button>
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
