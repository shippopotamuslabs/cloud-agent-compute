// HTML shell for the CAC React dashboard and server-rendered login page.
// The interactive UI is compiled to dist/dashboard/app.js and served at
// /assets/dashboard.js behind dashboard authentication.

import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { DASHBOARD_CSS, THEME_CSS } from "./dashboard-styles.js";
import { FIREBASE_WEB_CONFIG, type FirebaseWebConfig } from "./firebase-web-config.js";
import { FIREBASE_SDK_ASSET_BASE } from "./firebase-sdk.js";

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

// The sign-in script imports the Firebase web SDK from the
// dashboard's own origin (see firebase-sdk.ts for the pinned,
// hash-verified serving path; the repo keeps zero runtime
// dependencies, so the SDK is never an npm package). Every import
// in the script derives from the one asset base.

function serializeFirebaseWebConfig(config: FirebaseWebConfig): string {
  return JSON.stringify(config).replaceAll("<", "\\u003c");
}

// The browser half of Google sign-in. The SDK modules load with
// dynamic import() inside the click handler, so a failed module
// load lands in the same try/catch as every other failure and
// surfaces in the error box instead of leaving a dead button. The app initializes
// exactly once per page (a cached promise, reset on failure) and the
// auth instance persists in memory only; the page signs the Firebase
// session out as soon as the ID token is in hand, so the durable
// credential is the dashboard cookie session the exchange sets, and
// signing out of the dashboard ends the whole session.
export function buildGoogleSignInScript(config: FirebaseWebConfig): string {
  const firebaseConfigJson = serializeFirebaseWebConfig(config);
  return (
    `const button = document.getElementById("google-signin");` +
    `const errorBox = document.getElementById("google-signin-error");` +
    `const firebaseConfig = ${firebaseConfigJson};` +
    `let authReady = null;` +
    `function loadAuth() {` +
    `  if (!authReady) {` +
    `    authReady = (async () => {` +
    `      const appModule = await import("${FIREBASE_SDK_ASSET_BASE}/firebase-app.js");` +
    `      const authModule = await import("${FIREBASE_SDK_ASSET_BASE}/firebase-auth.js");` +
    `      const app = appModule.getApps().length > 0 ? appModule.getApp() : appModule.initializeApp(firebaseConfig);` +
    `      const auth = authModule.getAuth(app);` +
    `      await authModule.setPersistence(auth, authModule.inMemoryPersistence);` +
    `      return { auth: auth, authModule: authModule };` +
    `    })();` +
    `    authReady.catch(() => { authReady = null; });` +
    `  }` +
    `  return authReady;` +
    `}` +
    `button.addEventListener("click", async () => {` +
    `  button.disabled = true; errorBox.hidden = true;` +
    `  try {` +
    `    const loaded = await loadAuth();` +
    `    const credential = await loaded.authModule.signInWithPopup(loaded.auth, new loaded.authModule.GoogleAuthProvider());` +
    `    const idToken = await credential.user.getIdToken();` +
    `    try { await loaded.authModule.signOut(loaded.auth); } catch { }` +
    `    const res = await fetch("/api/auth/firebase", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: idToken }) });` +
    `    if (!res.ok) throw new Error("token exchange failed");` +
    `    window.location.assign("/");` +
    `  } catch {` +
    `    errorBox.textContent = "Google sign-in did not finish. Try again, or use the dashboard password.";` +
    `    errorBox.hidden = false; button.disabled = false;` +
    `  }` +
    `});`
  );
}

// Content-Security-Policy for the login page. SDK code may come only
// from this origin (the hash-verified Firebase SDK modules and the
// dashboard's own assets) and from the inline sign-in module itself,
// pinned by its SHA-256 hash; the page talks only to its own origin
// and the Firebase Auth endpoints. Two allowances exist because the
// pinned firebase-auth module reaches them at runtime, outside the
// bytes the SDK store verifies:
// - script-src names https://apis.google.com because firebase-auth
//   injects the gapi loader (https://apis.google.com/js/api.js) to
//   run its iframe machinery before the sign-in popup opens. Without
//   it the browser refuses the script and sign-in dies instantly
//   (live bug, Dec 18 2026, ENC-1044). The allowance names that one
//   origin only; gapi serves its own modules from the same origin.
// - frame-src names the app's authDomain because firebase-auth
//   embeds https://<authDomain>/__/auth/iframe through gapi. With no
//   frame-src the policy fell back to default-src 'none' and
//   refused the iframe.
// The password form and the Google button share this page, so the
// policy is the integrity boundary for both.
export function loginContentSecurityPolicy(config: FirebaseWebConfig = FIREBASE_WEB_CONFIG): string {
  const scriptHash = createHash("sha256").update(buildGoogleSignInScript(config)).digest("base64");
  // authDomain lands in a header value, so it must be a plain
  // hostname (lowercase labels of letters, digits, hyphens, dots).
  // The config loader already restricts the project id it derives
  // from; this check is the sink-side guard for any other caller. A
  // value outside the pattern omits frame-src entirely: the header
  // stays well-formed, the auth iframe is refused, and the password
  // login is unaffected.
  const frameSrc = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(config.authDomain)
    ? `frame-src https://${config.authDomain}; `
    : "";
  return (
    `default-src 'none'; ` +
    `script-src 'self' https://apis.google.com 'sha256-${scriptHash}'; ` +
    frameSrc +
    `connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com; ` +
    `style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`
  );
}

export function buildLoginPage(opts?: { error?: string; firebaseWebConfig?: FirebaseWebConfig }): string {
  // Google sign-in runs in the browser with the Firebase web SDK (see
  // buildGoogleSignInScript). The popup returns an ID token; the page
  // exchanges it at POST /api/auth/firebase, which sets the same
  // session cookie the password form sets, bound to the principal the
  // verified claims produce (tenant, or dashboard operator with the
  // admin claim).
  const config = opts?.firebaseWebConfig ?? FIREBASE_WEB_CONFIG;
  const error = opts?.error;
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="dark light"><title>CAC dashboard: Log in</title>` +
    `<style>${THEME_CSS}</style></head>` +
    `<body><main class="login-shell"><div class="login-card">` +
    `<div><div class="login-brand">CAC</div><h1>CAC dashboard</h1></div>` +
    `<p role="alert" class="login-error" id="google-signin-error" hidden></p>` +
    `<button type="button" class="btn-google" id="google-signin">Sign in with Google</button>` +
    `<div class="login-divider"><span>or use the dashboard password</span></div>` +
    `<form method="post" action="/login" class="login-form">` +
    (error ? `<p role="alert" class="login-error">${escapeHtml(error)}</p>` : "") +
    `<label class="login-field">Password` +
    `<input type="password" name="password" autocomplete="current-password" required></label>` +
    `<button type="submit" class="btn-primary">Log in</button>` +
    `</form></div></main>` +
    `<script type="module">${buildGoogleSignInScript(config)}</script></body></html>`
  );
}


/**
 * Write the login page response: the one place the content-type,
 * cache-control, and CSP headers meet the page body, so every
 * login-rendering route (GET /login, failed POST /login, the OIDC
 * callback failure) threads its Firebase web config the same way
 * and a future route cannot drift back to the registered defaults
 * (ENC-1048). [setCookie] carries a route's extra Set-Cookie header
 * (the OIDC transaction-cookie clear) alongside the page.
 */
export function sendLoginPage(
  res: ServerResponse,
  opts?: {
    status?: number;
    error?: string;
    firebaseWebConfig?: FirebaseWebConfig;
    setCookie?: string | string[];
  },
): void {
  const headers: Record<string, string | string[]> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": loginContentSecurityPolicy(opts?.firebaseWebConfig),
  };
  if (opts?.setCookie !== undefined) headers["set-cookie"] = opts.setCookie;
  res.writeHead(opts?.status ?? 200, headers);
  res.end(buildLoginPage({ error: opts?.error, firebaseWebConfig: opts?.firebaseWebConfig }));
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
    <a id="nav-envs" href="/environments" class="sidebar-group" aria-label="Environments" title="Environments"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 20 7.5v9L12 21l-8-4.5v-9L12 3Z" /><path d="m4 7.5 8 4.5 8-4.5M12 12v9" /></svg><span class="sidebar-label-text">Environments</span><span id="nav-badge-envs" class="nav-badge" hidden></span></a>
    <button type="button" id="qj-open" class="sidebar-group sidebar-action-row" title="Quick jump (Ctrl+K)" aria-label="Search"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8" /><path d="m21 21-4.35-4.35" /></svg><span class="sidebar-label-text">Search</span><span class="sidebar-shortcut-hint sidebar-label-text" aria-hidden="true">Ctrl+K</span></button>
    <div class="sidebar-group-item-sessions">
      <button type="button" class="sidebar-section-caption" data-section="sessions" aria-expanded="true" aria-label="Collapse Sessions section"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13" /><path d="M22 2l-7 20-4-9-9-4 20-7Z" /></svg><span class="sidebar-label-text">Sessions</span><span class="sidebar-section-caption-chevron is-open" aria-hidden="true">›</span></button>
      <a id="nav-sessions" href="/" class="sidebar-all-sessions" aria-label="Sessions" title="Sessions"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13M8 12h13M8 18h13" /><circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" /><circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" /><circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" /></svg><span class="sidebar-label-text">Dashboard</span><span id="nav-badge-sessions" class="nav-badge" hidden></span></a>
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
    <button type="button" id="nav-settings" class="sidebar-group sidebar-action-row sidebar-settings-btn" aria-haspopup="menu" aria-expanded="false"><svg aria-hidden="true" class="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.2" /><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" /></svg><span class="sidebar-label-text">Settings</span><span id="nav-badge-system" class="nav-badge danger" hidden></span><span class="sidebar-settings-caret sidebar-label-text" aria-hidden="true">›</span></button>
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
