// Shippopotamus Gospel CSS tokens and dashboard styles.
// Follows PALETTE.md (dark), PALETTE-LIGHT.md (light),
// GLASS-BARS-GOSPEL.md, and BUTTON-SHAPE-GOSPEL.md.

const DARK_TOKENS = `
  --bg-base: #0D0E11;
  --bg-subtle: #111216;
  --surface-1: #181A20;
  --surface-2: #1F222A;
  --surface-3: #272A33;
  --border-subtle: #20222E;
  --border-default: #2A2E39;
  --border-strong: #343A48;
  --text-primary: #EDEEF0;
  --text-high: #C5C7DD;
  --text-secondary: #A1A5B0;
  --text-tertiary: #858994;
  --text-faint: #6E7280;
  --accent-base: #7A7CFF;
  --accent-hover: #8D8FFF;
  --accent-active: #5F62B9;
  --accent-border-subtle: #4B4EBF;
  --accent-deep: #3B3BAA;
  --accent-muted-bg: rgba(122, 124, 255, 0.15);
  --focus-ring: rgba(122, 124, 255, 0.40);
  --focus-outline: #7A7CFF;
  --on-accent: #0D0E11;
  --accent-tinted-text: #8D8FFF;
  --nav-active-text: #EDEEF0;
  --success: #7DBE8C;
  --success-bg: rgba(125, 190, 140, 0.14);
  --success-border: rgba(125, 190, 140, 0.38);
  --warning: #D9B07A;
  --warning-bg: rgba(217, 176, 122, 0.14);
  --warning-border: rgba(217, 176, 122, 0.38);
  --danger: #E07A7A;
  --danger-bg: rgba(224, 122, 122, 0.14);
  --danger-border: rgba(224, 122, 122, 0.40);
  --info: #7BB5D6;
  --info-bg: rgba(123, 181, 214, 0.14);
  --info-border: rgba(123, 181, 214, 0.38);
  --neutral-bg: rgba(133, 137, 148, 0.14);
  --neutral-border: rgba(133, 137, 148, 0.32);
  --card-shadow: none;
  --code-bg: #111216;
  --glass-top-bg: rgba(13, 14, 17, 0.65);
  --glass-top-border: rgba(42, 46, 57, 0.40);
  --glass-bottom-bg: rgba(24, 26, 32, 0.75);
  --bg-scrim: rgba(13, 14, 17, 0.80);
  --surface-overlay: rgba(31, 34, 42, 0.95);
`;

const LIGHT_TOKENS = `
  --bg-base: #F4F4F8;
  --bg-subtle: #ECECF1;
  --surface-1: #FFFFFF;
  --surface-2: #EFEFF4;
  --surface-3: #FFFFFF;
  --border-subtle: #E2E2EA;
  --border-default: #C6C7D1;
  --border-strong: #83858F;
  --text-primary: #1B1C22;
  --text-high: #2C2E3E;
  --text-secondary: #494B5C;
  --text-tertiary: #63667A;
  --text-faint: #83868F;
  --accent-base: #5457E8;
  --accent-hover: #4849D6;
  --accent-active: #3739B8;
  --accent-border-subtle: #7A7CFF;
  --accent-deep: #2F31A0;
  --accent-muted-bg: rgba(84, 87, 232, 0.12);
  --focus-ring: rgba(84, 87, 232, 0.60);
  --focus-outline: #5457E8;
  --on-accent: #FFFFFF;
  --accent-tinted-text: #2F31A0;
  --nav-active-text: #2F31A0;
  --success: #2E7D43;
  --success-bg: rgba(46, 125, 67, 0.10);
  --success-border: rgba(46, 125, 67, 0.34);
  --warning: #9C6B10;
  --warning-bg: rgba(156, 107, 16, 0.10);
  --warning-border: rgba(156, 107, 16, 0.34);
  --danger: #C02E3A;
  --danger-bg: rgba(192, 46, 58, 0.10);
  --danger-border: rgba(192, 46, 58, 0.34);
  --info: #1F6FB4;
  --info-bg: rgba(31, 111, 180, 0.10);
  --info-border: rgba(31, 111, 180, 0.34);
  --neutral-bg: rgba(99, 102, 122, 0.10);
  --neutral-border: rgba(99, 102, 122, 0.28);
  --card-shadow: 0 1px 2px rgba(27, 28, 34, 0.04), 0 4px 12px rgba(27, 28, 34, 0.03);
  --code-bg: #F4F4F8;
  --glass-top-bg: rgba(244, 244, 248, 0.72);
  --glass-top-border: rgba(198, 199, 209, 0.70);
  --glass-bottom-bg: rgba(255, 255, 255, 0.80);
  --bg-scrim: rgba(13, 14, 17, 0.45);
  --surface-overlay: rgba(255, 255, 255, 0.96);
`;

export const THEME_CSS = `
  :root {
    color-scheme: dark light;
    --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    ${DARK_TOKENS}
  }
  @media (prefers-color-scheme: light) {
    :root {
      ${LIGHT_TOKENS}
    }
  }
  :root[data-theme="dark"] {
    color-scheme: dark;
    ${DARK_TOKENS}
  }
  :root[data-theme="light"] {
    color-scheme: light;
    ${LIGHT_TOKENS}
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    overflow-x: clip;
    background: var(--bg-base);
    color: var(--text-primary);
    font: 400 14px/1.5 var(--font-sans);
    -webkit-font-smoothing: antialiased;
  }
  a { color: var(--accent-base); text-decoration: none; }
  a:hover { color: var(--accent-hover); text-decoration: underline; }
  a:focus-visible, button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, [tabindex]:focus-visible {
    outline: 2px solid var(--focus-outline);
    outline-offset: 2px;
    box-shadow: 0 0 0 4px var(--focus-ring);
  }
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    min-height: 40px;
    padding: 8px 18px;
    border-radius: 9999px;
    border: 1px solid var(--border-strong);
    background: var(--surface-2);
    color: var(--text-primary);
    font-family: var(--font-sans);
    font-size: 14px;
    font-weight: 500;
    line-height: 1.25;
    cursor: pointer;
    transition: border-radius 140ms cubic-bezier(0.2, 0.9, 0.3, 1.15), transform 140ms cubic-bezier(0.2, 0.9, 0.3, 1.15), background-color 120ms ease, border-color 120ms ease;
  }
  button:hover:not(:disabled) {
    background: var(--surface-3);
    border-color: var(--accent-base);
  }
  button:not(:disabled):active {
    border-radius: 12px;
    transform: scale(0.96);
  }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  .btn-sm {
    min-height: 32px;
    padding: 4px 12px;
    font-size: 12px;
  }
  .btn-ghost {
    background: transparent;
    border-color: var(--border-default);
    color: var(--text-secondary);
  }
  .btn-ghost:hover:not(:disabled) {
    background: var(--surface-2);
    color: var(--text-primary);
    border-color: var(--border-strong);
  }
  .btn-primary {
    background: var(--accent-base);
    color: var(--on-accent);
    border-color: transparent;
  }
  .btn-primary:hover:not(:disabled) {
    background: var(--accent-hover);
    border-color: transparent;
  }
  .btn-primary:not(:disabled):active {
    background: var(--accent-active);
  }
  .btn-approve {
    background: var(--success-bg);
    color: var(--success);
    border-color: var(--success-border);
  }
  .btn-approve:hover:not(:disabled) {
    background: var(--success-bg);
    border-color: var(--success);
  }
  .btn-reject, .btn-danger {
    background: var(--danger-bg);
    color: var(--danger);
    border-color: var(--danger-border);
  }
  .btn-reject:hover:not(:disabled), .btn-danger:hover:not(:disabled) {
    background: var(--danger-bg);
    border-color: var(--danger);
  }
  @media (pointer: coarse) {
    button { min-height: 48px; }
    .btn-sm { min-height: 40px; padding: 6px 14px; }
    .row-expand-btn { --row-expand-btn-size: 36px; padding: 0; }
    .row-menu-trigger { width: 36px; height: 36px; min-height: 36px; padding: 0; }
    .row-menu-item { min-height: 40px; }
  }
  @media (prefers-reduced-motion: reduce) {
    button { transition: none; }
    button:not(:disabled):active { transform: none; }
    .btn-google { transition: none; }
    .btn-google:active { transform: none; }
    .row-expand-btn .row-chevron { transition: none; }
  }
  input[type="password"], input[type="text"], input[type="search"], select, textarea {
    width: 100%;
    background: var(--code-bg);
    color: var(--text-primary);
    border: 1px solid var(--border-default);
    border-radius: 12px;
    padding: 8px 12px;
    font-family: var(--font-sans);
    font-size: 14px;
    line-height: 1.45;
  }
  input[type="password"], input[type="text"], input[type="search"], select { min-height: 40px; }
  input[type="password"] { min-height: 44px; }
  textarea { font-family: var(--font-mono); min-height: 76px; resize: vertical; }
  input:focus, select:focus, textarea:focus { border-color: var(--accent-base); }
  .login-shell {
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px 16px;
  }
  .login-card {
    width: 100%;
    max-width: 380px;
    background: var(--surface-1);
    border: 1px solid var(--border-default);
    border-radius: 16px;
    padding: 24px;
    box-shadow: var(--card-shadow);
    display: grid;
    gap: 16px;
  }
  .login-brand {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent-base);
  }
  .login-card h1 {
    font-size: 22px;
    line-height: 28px;
    font-weight: 600;
    margin: 0;
    color: var(--text-primary);
  }
  .login-form { display: grid; gap: 16px; }
  .btn-google {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    min-height: 44px;
    padding: 8px 18px;
    border-radius: 9999px;
    background: var(--surface-2);
    color: var(--text-primary);
    border: 1px solid var(--border-default);
    width: 100%;
    font-weight: 500;
    text-decoration: none;
    transition: border-radius 140ms cubic-bezier(0.2, 0.9, 0.3, 1.15), transform 140ms cubic-bezier(0.2, 0.9, 0.3, 1.15), background-color 120ms ease, border-color 120ms ease;
  }
  .btn-google:hover { color: var(--text-primary); text-decoration: none; border-color: var(--border-strong); }
  .btn-google:active { border-radius: 12px; transform: scale(0.96); }
  .login-divider {
    display: flex;
    align-items: center;
    gap: 12px;
    color: var(--text-secondary);
    font-size: 12px;
  }
  .login-divider::before, .login-divider::after {
    content: "";
    flex: 1;
    border-top: 1px solid var(--border-default);
  }
  .login-field { display: grid; gap: 6px; font-size: 14px; font-weight: 500; color: var(--text-secondary); }
  .login-error {
    margin: 0;
    padding: 10px 12px;
    border-radius: 12px;
    background: var(--danger-bg);
    border: 1px solid var(--danger-border);
    color: var(--danger);
    font-size: 13px;
    font-weight: 500;
  }
`;

export const DASHBOARD_CSS = `
  ${THEME_CSS}
  :root {
    --sidebar-width: 240px;
    --sidebar-collapsed-width: 72px;
    --detail-rail-width: 320px;
  }
  #root {
    display: flex;
    align-items: stretch;
    min-height: 100vh;
    min-height: 100dvh;
  }
  .main-column {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .sidebar {
    position: sticky;
    top: 0;
    z-index: 20;
    flex: 0 0 var(--sidebar-width);
    width: var(--sidebar-width);
    height: 100vh;
    height: 100dvh;
    overflow-y: hidden;
    overflow-x: hidden;
    padding: 16px 12px;
    border-radius: 0;
    background: var(--glass-top-bg);
    backdrop-filter: blur(24px) saturate(140%);
    -webkit-backdrop-filter: blur(24px) saturate(140%);
    border-right: 1px solid var(--glass-top-border);
    display: flex;
    flex-direction: column;
    gap: 16px;
    transition: flex-basis 140ms ease, width 140ms ease;
  }
  @supports not (backdrop-filter: blur(1px)) {
    .sidebar { background: var(--bg-subtle); }
  }
  .sidebar[data-collapsed="true"] {
    flex-basis: var(--sidebar-collapsed-width);
    width: var(--sidebar-collapsed-width);
  }
  .sidebar-head {
    min-height: 64px;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    padding: 0 8px 12px;
    border-bottom: 1px solid var(--border-subtle);
  }
  .sidebar-brand { display: grid; gap: 6px; min-width: 0; }
  .sidebar .brand {
    color: var(--accent-base);
    font-weight: 700;
    font-size: 18px;
    letter-spacing: 0.08em;
  }
  .sidebar-toggle { flex-shrink: 0; padding: 4px 8px; border-radius: 6px; }
  .sidebar-nav { display: flex; flex-direction: column; gap: 4px; flex: 1 1 auto; min-height: 0; overflow: visible; }
  .sidebar-group-item-sessions { display: flex; flex-direction: column; gap: 2px; min-height: 0; flex: 1 1 auto; }
  .sidebar-head, .sidebar-settings-wrap { flex-shrink: 0; }
  .sidebar-group {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 44px;
    padding: 10px 12px;
    border-radius: 6px;
    font-size: 17px;
    line-height: 1.25;
    font-weight: 700;
    color: var(--text-primary);
    text-decoration: none;
    transition: background-color 120ms ease, color 120ms ease;
  }
  .sidebar-group:hover { background: var(--surface-2); color: var(--text-primary); text-decoration: none; }
  .sidebar-group.active { background: var(--accent-muted-bg); color: var(--nav-active-text); }
  .sidebar-group:focus-visible { outline: 2px solid var(--focus-outline); outline-offset: 2px; box-shadow: 0 0 0 4px var(--focus-ring); }
  .sidebar-action-row { border: 0; background: transparent; font-family: inherit; width: 100%; cursor: pointer; text-align: left; }
  .sidebar-shortcut-hint { margin-left: auto; color: var(--text-tertiary); font-size: 11px; font-weight: 500; }
  .sidebar-tree { display: flex; flex-direction: column; min-height: 0; flex: 1 1 auto; }
  .sidebar-tree-picker-wrap { position: relative; display: flex; padding: 0 4px; }
  .sidebar-tree-picker {
    display: flex; align-items: center; justify-content: space-between;
    width: 100%; height: 28px; min-height: 28px; padding: 0 8px;
    border-radius: 6px; border: 1px solid transparent; background: transparent;
    color: var(--text-tertiary); cursor: pointer;
    font-size: 12px; font-family: inherit; text-align: left;
  }
  .sidebar-tree-picker:hover:not(:disabled), .sidebar-tree-picker[aria-expanded="true"] {
    background: var(--surface-2); color: var(--text-primary);
  }
  .sidebar-tree-picker-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sidebar-tree-picker:focus-visible { outline: 2px solid var(--focus-outline); outline-offset: 2px; box-shadow: 0 0 0 4px var(--focus-ring); }
  .sidebar-tree-picker-icon { width: 16px; height: 16px; flex-shrink: 0; }
  .sidebar-tree-menu {
    position: absolute; right: 0; top: calc(100% + 4px); z-index: 40;
    min-width: 168px; padding: 4px; border-radius: 8px;
    background: var(--surface-overlay); border: 1px solid var(--border-strong);
    box-shadow: 0 8px 24px rgba(0,0,0,0.28);
    display: grid; gap: 2px;
  }
  .sidebar-tree-menu-item {
    display: flex; align-items: center; gap: 8px; width: 100%;
    min-height: 34px; padding: 6px 10px; border-radius: 8px;
    font-size: 13px; font-weight: 500; color: var(--text-primary);
    cursor: pointer; white-space: nowrap; background: transparent; border: 0;
    text-align: left; font-family: inherit;
  }
  .sidebar-tree-menu-item:hover { background: var(--surface-2); }
  .sidebar-tree-menu-item.is-active { font-weight: 600; }
  .sidebar-tree-menu-item input { accent-color: var(--accent-base); margin: 0; }
  .sidebar-tree-menu-check { width: 14px; flex-shrink: 0; text-align: center; }
  .sidebar-tree-scroll {
    flex: 1 1 auto; min-height: 0; overflow-y: auto;
    scrollbar-width: thin; scrollbar-color: transparent transparent;
    display: grid; gap: 2px; align-content: start;
  }
  .sidebar-tree-scroll:hover { scrollbar-color: var(--border-strong) transparent; }
  .sidebar-tree-scroll::-webkit-scrollbar { width: 8px; }
  .sidebar-tree-scroll::-webkit-scrollbar-track { background: transparent; }
  .sidebar-tree-scroll::-webkit-scrollbar-thumb { background: transparent; border-radius: 999px; transition: background-color 150ms ease; }
  .sidebar-tree-scroll:hover::-webkit-scrollbar-thumb { background: var(--border-strong); }
  .sidebar-tree-scroll::-webkit-scrollbar-thumb:hover { background: var(--text-tertiary); }
  /* Short viewports: the fixed head, nav groups, and footer can exceed the
     height even with the tree scroller shrunk, so the whole sidebar becomes
     the fallback scroller (tree height capped) instead of clipping chrome.
     The picker menu still anchors outside the tree scroller, and the nav
     stays overflow-visible so the menu is never clipped by it. */
  @media (max-height: 520px) {
    .sidebar { overflow-y: auto; }
    .sidebar-nav { flex: 0 0 auto; min-height: min-content; overflow: visible; }
    .sidebar-group-item-sessions { flex: 0 0 auto; }
    .sidebar-tree { flex: 0 0 auto; }
    .sidebar-tree-scroll { flex: 0 0 auto; max-height: 38vh; }
  }
  .fade-scroll {
    scrollbar-width: thin; scrollbar-color: transparent transparent;
  }
  .fade-scroll:hover { scrollbar-color: var(--border-strong) transparent; }
  .fade-scroll::-webkit-scrollbar { width: 8px; height: 8px; }
  .fade-scroll::-webkit-scrollbar-track { background: transparent; }
  .fade-scroll::-webkit-scrollbar-thumb { background: transparent; border-radius: 999px; transition: background-color 150ms ease; }
  .fade-scroll:hover::-webkit-scrollbar-thumb { background: var(--border-strong); }
  .fade-scroll::-webkit-scrollbar-thumb:hover { background: var(--text-tertiary); }
  .sidebar-resize-handle {
    position: absolute; right: 0; top: 0; bottom: 0; width: 12px; margin-right: -6px;
    cursor: col-resize; z-index: 30; touch-action: none;
  }
  .sidebar-resize-handle::after {
    content: ""; position: absolute; left: 50%; top: 0; bottom: 0; width: 2px;
    transform: translateX(-50%); background: transparent; transition: background-color 120ms ease;
  }
  .sidebar-resize-handle:hover::after,
  .sidebar-resize-handle:focus-visible::after,
  .sidebar-resize-handle.is-dragging::after,
  body.sidebar-resizing .sidebar-resize-handle::after { background: var(--accent-base); }
  .sidebar-resize-handle:focus-visible { outline: none; }
  body.sidebar-resizing { user-select: none; cursor: col-resize; }
  body.sidebar-resizing * { cursor: col-resize !important; }
  .sidebar[data-collapsed="true"] .sidebar-resize-handle { display: none; }
  .sidebar-tree-skel { display: grid; gap: 16px; padding: 6px 0 2px; }
  .sidebar-tree-skel-folder { display: grid; gap: 10px; }
  .sidebar-tree-skel-head, .sidebar-tree-skel-row { display: flex; align-items: center; gap: 8px; padding: 0 8px; }
  .sidebar-tree-skel-row { padding-left: 22px; }
  .sidebar-tree-skel-bar {
    border-radius: 4px; flex-shrink: 0;
    background: linear-gradient(100deg, var(--surface-2) 40%, var(--border-subtle) 50%, var(--surface-2) 60%);
    background-size: 200% 100%;
    animation: cac-skel-shimmer 1.5s ease-in-out infinite;
  }
  .sidebar-tree-skel-chevron { width: 10px; height: 10px; }
  .sidebar-tree-skel-label { height: 11px; }
  .sidebar-tree-skel-count { width: 14px; height: 9px; margin-left: auto; }
  .sidebar-tree-skel-dot { width: 8px; height: 8px; border-radius: 50%; }
  .sidebar-tree-skel-id { height: 10px; }
  .sidebar-tree-skel-time { width: 26px; height: 9px; margin-left: auto; }
  @keyframes cac-skel-shimmer { from { background-position: 120% 0; } to { background-position: -120% 0; } }
  @media (prefers-reduced-motion: reduce) { .sidebar-tree-skel-bar { animation: none; } }
  .sidebar-tree-folder-wrap { display: grid; gap: 2px; }
  .sidebar-tree-folder {
    display: flex; align-items: center; gap: 6px; width: 100%;
    min-height: 28px; padding: 4px 8px; border-radius: 6px; border: 0;
    background: transparent; color: var(--text-secondary);
    font-size: 12.5px; font-weight: 600; cursor: pointer; font-family: inherit; text-align: left;
  }
  .sidebar-tree-folder:hover { background: var(--surface-2); color: var(--text-primary); }
  .sidebar-tree-folder:focus-visible { outline: 2px solid var(--focus-outline); outline-offset: 2px; box-shadow: 0 0 0 4px var(--focus-ring); }
  .sidebar-tree-chevron { display: inline-block; font-size: 14px; line-height: 1; flex-shrink: 0; transition: transform 120ms ease; }
  .sidebar-tree-chevron.is-open { transform: rotate(90deg); }
  .sidebar-tree-folder-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .sidebar-tree-count { margin-left: auto; color: var(--text-tertiary); font-size: 11.5px; font-weight: 500; flex-shrink: 0; }
  .sidebar-tree-row {
    display: flex; align-items: center; gap: 8px;
    min-height: 28px; padding: 3px 8px 3px 22px; border-radius: 6px;
    font-size: 12.5px; color: var(--text-secondary); text-decoration: none;
  }
  .sidebar-tree-row:hover { background: var(--surface-2); color: var(--text-primary); text-decoration: none; }
  .sidebar-tree-row.is-active { background: var(--accent-muted-bg); color: var(--nav-active-text); }
  .sidebar-tree-row:focus-visible { outline: 2px solid var(--focus-outline); outline-offset: 2px; box-shadow: 0 0 0 4px var(--focus-ring); }
  .sidebar-tree-dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
  .sidebar-tree-dot.is-zombie { background: transparent; border: 1.5px solid currentColor; opacity: 0.65; }
  .sidebar-tree-id { font-size: 12.5px; }
  .sidebar-tree-zombie { color: var(--text-tertiary); font-size: 11px; font-weight: 600; white-space: nowrap; }
  .sidebar-tree-time { margin-left: auto; color: var(--text-tertiary); font-size: 11px; white-space: nowrap; flex-shrink: 0; }
  .sidebar[data-collapsed="true"] .sidebar-tree { display: none; }
  .sidebar-settings-wrap {
    position: relative;
    padding-top: 12px;
    border-top: 1px solid var(--border-subtle);
  }
  .sidebar-settings-btn { justify-content: flex-start; }
  .sidebar-settings-caret { margin-left: auto; display: inline-block; font-size: 14px; line-height: 1; flex-shrink: 0; transform: rotate(-90deg); }
  .sidebar-settings-menu {
    position: absolute; left: 0; bottom: calc(100% + 8px); z-index: 40;
    min-width: 224px; width: max(224px, 100%); padding: 6px; border-radius: 12px;
    background: var(--surface-overlay); border: 1px solid var(--border-strong);
    box-shadow: 0 8px 24px rgba(0,0,0,0.28);
    display: grid; gap: 2px;
  }
  .sidebar-settings-menu[hidden] { display: none; }
  .sidebar-settings-caption {
    padding: 6px 10px 2px; font-size: 11px; font-weight: 600;
    letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-tertiary);
  }
  .sidebar-settings-item {
    display: flex; align-items: center; gap: 8px; width: 100%;
    min-height: 34px; padding: 6px 10px; border-radius: 8px; border: 0;
    background: transparent; color: var(--text-primary); text-decoration: none;
    font-size: 13.5px; font-weight: 500; cursor: pointer; font-family: inherit; text-align: left;
  }
  .sidebar-settings-item:hover { background: var(--surface-2); color: var(--text-primary); text-decoration: none; }
  .sidebar-settings-item.active { background: var(--accent-muted-bg); color: var(--nav-active-text); }
  .sidebar-settings-item:focus-visible { outline: 2px solid var(--focus-outline); outline-offset: 2px; box-shadow: 0 0 0 4px var(--focus-ring); }
  .sidebar-settings-item .sidebar-icon { display: block; width: 16px; height: 16px; }
  .sidebar-settings-divider { border-top: 1px solid var(--border-default); margin: 6px 2px; }
  .sidebar-settings-signout-form { margin: 0; }
  .sidebar[data-collapsed="true"] .sidebar-head { flex-direction: column; align-items: center; gap: 10px; justify-content: center; padding-left: 0; padding-right: 0; }
  .sidebar[data-collapsed="true"] .sidebar-label-text { display: none; }
  .sidebar[data-collapsed="true"] .sidebar-brand { display: flex; justify-content: center; }
  .sidebar[data-collapsed="true"] .sidebar-brand .brand { display: none; }
  .sidebar[data-collapsed="true"] .sidebar-group { justify-content: center; padding-left: 4px; padding-right: 4px; flex-wrap: wrap; }
  .sidebar[data-collapsed="true"] .sidebar-settings-btn { justify-content: center; padding-left: 4px; padding-right: 4px; }
  .sidebar[data-collapsed="true"] .sidebar-settings-btn .nav-badge { display: none; }
  .sidebar[data-collapsed="true"] { overflow: visible; }
  .sidebar[data-collapsed="true"] .sidebar-settings-menu { left: calc(100% + 8px); right: auto; bottom: 0; }
  .sidebar[data-collapsed="true"] .sidebar .live, .sidebar[data-collapsed="true"] .live { justify-content: center; gap: 0; padding: 4px 6px; }
  .sidebar-icon { width: 20px; height: 20px; flex-shrink: 0; display: none; }
  .sidebar-group .sidebar-icon { display: block; }
  .sidebar[data-collapsed="true"] .sidebar-icon { display: block; }
  .sidebar-section-caption {
    display: flex; align-items: center; gap: 8px; width: 100%; flex-shrink: 0;
    min-height: 44px; padding: 10px 12px; border-radius: 6px; border: 0; background: transparent;
    color: var(--text-primary); cursor: pointer; font-family: inherit; text-align: left;
    font-size: 17px; line-height: 1.25; font-weight: 700;
  }
  .sidebar-section-caption:hover { background: var(--surface-2); color: var(--text-primary); }
  .sidebar-section-caption:focus-visible { outline: 2px solid var(--focus-outline); outline-offset: 2px; box-shadow: 0 0 0 4px var(--focus-ring); }
  .sidebar-section-caption .sidebar-icon { display: block; width: 20px; height: 20px; }
  .sidebar-section-caption-chevron { display: inline-block; margin-left: auto; font-size: 14px; line-height: 1; flex-shrink: 0; transition: transform 120ms ease; }
  .sidebar-section-caption-chevron.is-open { transform: rotate(90deg); }
  .sidebar[data-collapsed="true"] .sidebar-section-caption { display: none; }
  .sidebar-group-item-sessions.is-section-collapsed { flex: 0 0 auto; }
  .sidebar[data-collapsed="true"] #live-text { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
  .bottom-nav a {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 32px;
    padding: 4px 12px;
    border-radius: 9999px;
    font-size: 13px;
    font-weight: 500;
    color: var(--text-tertiary);
    text-decoration: none;
    transition: border-radius 140ms cubic-bezier(0.2, 0.9, 0.3, 1.15), transform 140ms cubic-bezier(0.2, 0.9, 0.3, 1.15), background-color 120ms ease, color 120ms ease;
  }
  .bottom-nav a:hover { background: var(--surface-2); color: var(--text-primary); text-decoration: none; }
  .bottom-nav a:active { border-radius: 12px; transform: scale(0.96); }
  .bottom-nav a.active { background: var(--accent-muted-bg); color: var(--nav-active-text); font-weight: 600; }
  .nav-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 600;
    background: var(--warning-bg);
    color: var(--warning);
    border: 1px solid var(--warning-border);
  }
  .nav-badge.danger {
    background: var(--danger-bg);
    color: var(--danger);
    border-color: var(--danger-border);
  }
  .nav-badge[hidden] { display: none; }

  .bottom-nav {
    display: none;
  }
  .skip-link {
    position: absolute;
    left: -9999px;
    top: 8px;
    z-index: 30;
    padding: 8px 16px;
    border-radius: 9999px;
    background: var(--accent-base);
    color: var(--on-accent);
    font-weight: 600;
  }
  .skip-link:focus-visible { left: 16px; }
  .sidebar .live {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 6px;
    border: 1px solid var(--border-subtle);
    background: var(--surface-1);
    color: var(--text-tertiary);
    font-size: 12px;
    font-weight: 500;
    white-space: nowrap;
  }
  .live-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--text-faint);
    flex-shrink: 0;
  }
  .sidebar .live.on { color: var(--success); border-color: var(--success-border); background: var(--success-bg); }
  .sidebar .live.on .live-dot { background: var(--success); animation: live-pulse 2.2s ease-in-out infinite; }
  .sidebar .live.off { color: var(--danger); border-color: var(--danger-border); background: var(--danger-bg); }
  .sidebar .live.off .live-dot { background: var(--danger); }
  @keyframes live-pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.45; transform: scale(0.85); }
  }
  @media (prefers-reduced-motion: reduce) {
    .sidebar .live.on .live-dot { animation: none; }
    .sidebar { transition: none; }
    .sidebar-group { transition: none; }
    .bottom-nav a { transition: none; }
    .bottom-nav a:active { transform: none; }
  }
  main { width: 100%; max-width: none; margin: 0; padding: 16px 24px 32px; }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }
  .mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  .table-wrap { width: 100%; overflow-x: auto; }
  section.sessions-section { overflow: visible; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border-subtle); vertical-align: middle; }
  tbody tr:last-child td { border-bottom: none; }
  tbody tr:hover td { background: var(--surface-2); }
  th { color: var(--text-tertiary); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; }
  .sessions-page-inner { width: 100%; min-width: 0; max-width: 72rem; margin-inline-start: 0; margin-inline-end: auto; padding-inline: 24px; }
  .sessions-heading { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; padding: 6px 0 2px; }
  .sessions-heading h2 {
    margin: 0; padding: 0; border-bottom: 0;
    font-size: 20px; font-weight: 650; letter-spacing: -0.01em;
    text-transform: none; color: var(--text-primary);
  }
  .sessions-heading-summary { color: var(--text-tertiary); font-size: 13px; font-variant-numeric: tabular-nums; }
  .sessions-toolbar { min-height: 36px; margin-bottom: 14px; }
  .sessions-toolbar .search-input, .sessions-toolbar .filter-select { min-height: 36px; }
  .toolbar-filter-btn {
    min-height: 36px; height: 36px; padding: 0 12px; gap: 6px;
    border-radius: 9999px; border: 1px solid var(--border-default);
    background: var(--surface-1); color: var(--text-secondary);
    font-size: 13px; font-weight: 550; cursor: pointer; font-family: inherit;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .toolbar-filter-btn:hover:not(:disabled) {
    background: var(--surface-2); color: var(--text-primary); border-color: var(--border-default);
  }
  .toolbar-filter-btn.is-active {
    background: var(--accent-muted-bg); border-color: var(--accent-border-subtle);
    color: var(--accent-tinted-text); font-weight: 650;
  }
  .toolbar-filter-chev { flex-shrink: 0; transition: transform 120ms ease; }
  .toolbar-filter-btn.is-open .toolbar-filter-chev { transform: rotate(180deg); }
  .toolbar-sort-btn {
    min-height: 36px; height: 36px; padding: 0 8px; gap: 4px;
    border-radius: 6px; border: 0; background: transparent;
    color: var(--text-tertiary);
    font-size: 13px; font-weight: 550; cursor: pointer; font-family: inherit;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .toolbar-sort-btn:hover:not(:disabled) { background: transparent; color: var(--text-primary); }
  .toolbar-sort-btn.is-active { background: transparent; color: var(--text-primary); font-weight: 650; }
  .toolbar-filter-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
  .toolbar-sort-arrow { font-variant-numeric: tabular-nums; }
  .toolbar-spacer { flex: 1 1 auto; }
  .count-badge {
    display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
    min-width: 20px; height: 18px; padding: 0 5px; border-radius: 6px;
    border: 1px solid var(--border-subtle); background: var(--surface-2);
    color: var(--text-tertiary); font-size: 11px; font-weight: 600;
  }
  .filter-menu-count { margin-left: auto; color: var(--text-tertiary); font-size: 12px; }
  .id-with-copy { display: inline-flex; align-items: center; gap: 4px; }
  .empty-state {
    display: flex; flex-direction: column; align-items: center; text-align: center;
    gap: 4px; padding: 32px 16px; color: var(--text-tertiary);
  }
  .empty-state-title { margin: 0; color: var(--text-secondary); font-size: 14px; font-weight: 600; }
  .empty-state-hint { margin: 0; font-size: 13px; }
  .empty-state-action { margin-top: 10px; display: flex; justify-content: center; }
  .sessions-group-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; }
  .sessions-group-list > * { min-width: 0; }
  .session-group-card {
    border: 1px solid var(--border-default); background: var(--surface-1);
    border-radius: 12px; box-shadow: var(--card-shadow);
    min-width: 0; max-width: 100%;
  }
  .sessions-group-toggle {
    display: flex; align-items: center; justify-content: flex-start; gap: 8px; width: 100%;
    min-height: 40px; padding: 10px 16px; border: 0; border-radius: 12px 12px 0 0;
    background: transparent; color: var(--text-primary);
    font-size: 13.5px; font-weight: 600; cursor: pointer; font-family: inherit; text-align: left;
  }
  .session-group-card.is-collapsed .sessions-group-toggle { border-radius: 12px; }
  .sessions-group-toggle:hover { background: var(--surface-2); color: var(--text-primary); }
  .sessions-group-toggle:focus-visible { outline: 2px solid var(--focus-outline); outline-offset: 2px; box-shadow: 0 0 0 4px var(--focus-ring); }
  .sessions-group-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .sessions-group-count {
    display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
    min-width: 22px; padding: 1px 8px; border-radius: 9999px;
    border: 1px solid var(--border-subtle); background: var(--surface-2);
    color: var(--text-tertiary); font-size: 11.5px; font-weight: 600; font-variant-numeric: tabular-nums;
  }
  .sessions-group-summary {
    display: inline-flex; align-items: center; gap: 6px; margin-left: 4px; flex-shrink: 0;
    color: var(--text-tertiary); font-size: 12px; font-weight: 500; font-variant-numeric: tabular-nums;
  }
  .sessions-group-summary-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
  .sessions-group-summary.is-running .sessions-group-summary-dot { background: var(--success); }
  .sessions-group-summary.is-waiting .sessions-group-summary-dot { background: var(--warning); }
  .session-row-wrap { border-top: 1px solid var(--border-subtle); }
  .session-row-wrap:first-child { border-top: 0; }
  .session-group-card.is-flat .session-group-rows { border-radius: 12px; }
  .session-row-wrap:last-child { border-radius: 0 0 12px 12px; }
  .session-row {
    /* Siblings centre on the title (first) line: margin-top derives from first-line-height minus the sibling height, halved. */
    --session-row-first-line-height: 20px;
    --row-expand-btn-size: 26px;
    display: flex; align-items: flex-start; gap: 12px; flex-wrap: wrap;
    padding: 12px 16px; cursor: pointer;
  }
  .session-row:hover { background: var(--surface-2); }
  .session-row-wrap:last-child:not(.is-expanded) .session-row { border-radius: 0 0 12px 12px; }
  .session-row-wrap:last-child.is-expanded .session-detail-row { border-radius: 0 0 12px 12px; }
  .session-row.menu-open { position: relative; z-index: 25; }
  .session-row-primary { flex: 1 1 0; min-width: 0; }
  .session-row-title-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
  .session-row-title {
    color: var(--text-primary); font-weight: 600; font-size: 14px; min-width: 0;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .session-row-title:hover { color: var(--text-primary); text-decoration: underline; }
  .session-row-chips { display: inline-flex; flex-wrap: wrap; gap: 4px; align-items: center; }
  .session-chip-todos { color: var(--text-tertiary); background: var(--neutral-bg); border-color: var(--neutral-border); font-variant-numeric: tabular-nums; }
  .subline.session-row-subline {
    margin-top: 1px; white-space: normal; overflow: hidden;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    overflow-wrap: break-word;
  }
  .session-row-duplicate-time { color: var(--text-tertiary); font-size: 12.5px; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .session-error-copy { display: block; margin-top: 6px; }
  .session-row-meta {
    margin-left: auto; margin-top: calc((var(--session-row-first-line-height) - 24px) / 2);
    display: flex; align-items: center; gap: 16px; flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }
  .session-row-env {
    color: var(--text-tertiary); font-size: 12.5px; max-width: 180px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  a.session-row-env:hover { color: var(--text-primary); text-decoration: underline; }
  .session-id-copy {
    font-family: var(--font-mono); font-size: 12px; min-height: 24px; padding: 3px 8px;
    color: var(--text-tertiary); background: var(--surface-2);
    border: 1px solid var(--border-subtle); border-radius: 6px; cursor: pointer;
  }
  .session-id-copy:hover:not(:disabled) {
    color: var(--text-primary); border-color: var(--border-default); background: var(--surface-3);
  }
  .session-row-time { color: var(--text-secondary); font-size: 12.5px; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .session-row .row-menu-trigger { opacity: 0.35; transition: opacity 120ms ease; }
  .session-row:hover .row-menu-trigger,
  .session-row:focus-within .row-menu-trigger,
  .session-row.menu-open .row-menu-trigger,
  .session-row .row-menu-trigger[aria-expanded="true"] { opacity: 1; }
  .session-status-dot {
    width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;
    background: var(--text-tertiary); border: 0; padding: 0;
  }
  .session-row .session-status-dot { background: currentColor; margin-top: calc((var(--session-row-first-line-height) - 8px) / 2); }
  .session-status-dot.is-pulsing { animation: session-status-pulse 1.6s ease-in-out infinite; }
  @keyframes session-status-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
  @media (prefers-reduced-motion: reduce) {
    .session-status-dot.is-pulsing { animation: none; }
  }
  .row-expand-btn {
    width: var(--row-expand-btn-size, 26px);
    height: var(--row-expand-btn-size, 26px);
    min-height: var(--row-expand-btn-size, 26px);
    padding: 0;
    flex-shrink: 0;
    border-color: transparent;
    background: transparent;
    color: var(--text-tertiary);
  }
  .session-row .row-expand-btn {
    margin-top: calc((var(--session-row-first-line-height) - var(--row-expand-btn-size)) / 2);
  }
  .row-expand-btn:hover:not(:disabled) {
    background: var(--surface-3);
    border-color: var(--border-default);
    color: var(--text-primary);
  }
  .row-expand-btn .row-chevron { transition: transform 140ms ease; }
  .row-expand-btn[aria-expanded="true"] .row-chevron { transform: rotate(90deg); }
  .session-detail-row {
    padding: 0 16px 12px 16px;
    background: transparent;
  }
  dl.session-detail-panel {
    margin: 0;
    padding: 10px 12px;
    border-radius: 10px;
    border: 1px solid var(--border-subtle);
    background: var(--bg-subtle);
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    gap: 8px 16px;
  }
  .session-detail-item { min-width: 0; }
  .session-detail-wide { grid-column: 1 / -1; }
  .session-detail-item dt {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-tertiary);
    margin: 0 0 2px;
  }
  .session-detail-item dd {
    margin: 0;
    font-size: 13px;
    color: var(--text-primary);
    word-break: break-word;
    overflow-wrap: anywhere;
  }
  .session-detail-item dd.err { color: var(--danger); white-space: pre-wrap; }
  .row-menu { position: relative; display: inline-flex; justify-content: flex-end; }
  .row-menu-trigger {
    width: 32px;
    height: 32px;
    min-height: 32px;
    padding: 0;
    border-color: transparent;
    background: transparent;
    color: var(--text-secondary);
  }
  .row-menu-trigger:hover:not(:disabled), .row-menu-trigger[aria-expanded="true"] {
    background: var(--surface-2);
    border-color: var(--border-default);
    color: var(--text-primary);
  }
  .row-menu-popup {
    position: absolute;
    right: 0;
    top: calc(100% + 4px);
    z-index: 30;
    min-width: 136px;
    padding: 4px;
    border-radius: 12px;
    background: var(--surface-overlay);
    border: 1px solid var(--border-strong);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
    display: grid;
    gap: 2px;
  }
  .row-menu-popup.open-up { top: auto; bottom: calc(100% + 4px); }
  .row-menu-item {
    width: 100%;
    min-height: 34px;
    padding: 6px 12px;
    justify-content: flex-start;
    border-radius: 8px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-primary);
    font-size: 13px;
    font-weight: 500;
    text-align: left;
  }
  .row-menu-item:hover:not(:disabled) { background: var(--surface-2); border-color: transparent; }
  .row-menu-item-danger { color: var(--danger); }
  .row-menu-item-danger:hover:not(:disabled) { background: var(--danger-bg); border-color: transparent; }
  .cell-trunc {
    display: block;
    width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .trunc {
    display: inline-block;
    max-width: 280px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    vertical-align: bottom;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 10px;
    border: 1px solid var(--neutral-border);
    background: var(--neutral-bg);
    border-radius: 6px;
    font-size: 12px;
    font-weight: 500;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .badge::before {
    content: "";
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    flex-shrink: 0;
  }
  .tag {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 500;
    border: 1px solid var(--border-default);
    background: var(--surface-2);
    color: var(--text-secondary);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .tag-live { color: var(--success); background: var(--success-bg); border-color: var(--success-border); }
  .tag-setup { color: var(--accent-tinted-text); background: var(--accent-muted-bg); border-color: var(--accent-border-subtle); }
  .tag-archived { color: var(--text-tertiary); background: var(--neutral-bg); border-color: var(--neutral-border); }
  .tag-zombie { color: var(--danger); background: var(--danger-bg); border-color: var(--danger-border); }
  .filter-menu-wrap { position: relative; display: inline-flex; }
  .filter-menu-pop {
    position: absolute; left: 0; top: calc(100% + 4px); z-index: 40;
    min-width: 168px; padding: 4px; border-radius: 12px;
    background: var(--surface-overlay); border: 1px solid var(--border-strong);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
    display: grid; gap: 2px;
    text-transform: none; letter-spacing: normal;
  }
  .filter-menu-item {
    display: flex; align-items: center; gap: 8px;
    min-height: 34px; padding: 6px 10px; border-radius: 8px;
    font-size: 13px; font-weight: 500; color: var(--text-primary);
    cursor: pointer; white-space: nowrap;
  }
  .filter-menu-item:hover { background: var(--surface-2); }
  .filter-menu-item input { accent-color: var(--accent-base); margin: 0; }
  .st-provisioning { color: var(--info); background: var(--info-bg); border-color: var(--info-border); }
  .st-running { color: var(--success); background: var(--success-bg); border-color: var(--success-border); }
  .st-waiting { color: var(--warning); background: var(--warning-bg); border-color: var(--warning-border); }
  .st-failed { color: var(--danger); background: var(--danger-bg); border-color: var(--danger-border); }
  .st-done { color: var(--info); background: var(--info-bg); border-color: var(--info-border); }
  .st-idle, .st-stopped { color: var(--text-tertiary); background: var(--neutral-bg); border-color: var(--neutral-border); }
  .st-draft { color: var(--text-tertiary); background: var(--neutral-bg); border-color: var(--neutral-border); }
  .st-pending_approval { color: var(--warning); background: var(--warning-bg); border-color: var(--warning-border); }
  .st-approved { color: var(--success); background: var(--success-bg); border-color: var(--success-border); }
  .st-publishing { color: var(--accent-tinted-text); background: var(--accent-muted-bg); border-color: var(--accent-border-subtle); }
  .st-published { color: var(--info); background: var(--info-bg); border-color: var(--info-border); }
  .kpi-strip {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 10px;
  }
  .kpi-pill {
    border-radius: 9999px;
    min-height: 34px;
    padding: 4px 12px;
    font-size: 12px;
    font-weight: 500;
    background: var(--surface-2);
    border-color: var(--border-default);
    color: var(--text-secondary);
  }
  .kpi-pill.active {
    background: var(--accent-muted-bg);
    border-color: var(--accent-border-subtle);
    color: var(--accent-tinted-text);
    font-weight: 600;
  }
  .kpi-pill.warn {
    background: var(--warning-bg);
    border-color: var(--warning-border);
    color: var(--warning);
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    margin-bottom: 10px;
  }
  .toolbar .search-input { flex: 1 1 220px; min-width: 160px; }
  .toolbar .filter-select { width: auto; min-width: 130px; flex: 0 1 auto; }
  .subline { font-size: 12px; color: var(--text-tertiary); margin-top: 2px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row-actions { display: inline-flex; flex-wrap: wrap; gap: 6px; align-items: center; justify-content: flex-end; }
  .confirm-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    margin-top: 8px;
    margin-bottom: 10px;
    padding: 10px 12px;
    border-radius: 12px;
    border: 1px solid var(--warning-border);
    background: var(--warning-bg);
    color: var(--text-primary);
    font-size: 13px;
  }
  .code-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-bottom: 4px;
  }
  pre.script {
    margin: 6px 0;
    padding: 10px 12px;
    background: var(--code-bg);
    border: 1px solid var(--border-subtle);
    border-radius: 8px;
    white-space: pre-wrap;
    word-break: break-word;
    overflow-wrap: anywhere;
    max-height: 320px;
    overflow: auto;
    font-family: var(--font-mono);
    font-size: 12px;
    line-height: 1.5;
  }
  .env-card {
    padding: 16px 18px;
    margin-bottom: 12px;
    border: 1px solid var(--border-default);
    border-radius: 8px;
    background: var(--surface-2);
  }
  .env-card:last-child { margin-bottom: 0; }
  .env-card-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px 16px;
  }
  .env-card-title {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    min-width: 0;
    line-height: 1.55;
  }
  .env-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 6px; }
  .env-script-block { margin-top: 16px; }
  .env-script-label { font-size: 12px; font-weight: 600; color: var(--text-secondary); margin-bottom: 8px; line-height: 1.5; }
  .env-error {
    margin: 14px 0;
    padding: 14px 16px;
    line-height: 1.55;
    border-radius: 8px;
    border: 1px solid var(--danger-border);
    background: var(--danger-bg);
    color: var(--danger);
    font-size: 12px;
    white-space: pre-wrap;
    word-break: break-word;
    overflow-wrap: anywhere;
  }
  .env-publishing {
    margin: 14px 0;
    padding: 14px 16px;
    line-height: 1.55;
    border-radius: 8px;
    border: 1px solid var(--accent-border-subtle);
    background: var(--accent-muted-bg);
    color: var(--accent-tinted-text);
    font-size: 12px;
  }
  .env-section-heading {
    font-size: 20px;
    line-height: 1.3;
    font-weight: 600;
    color: var(--text-secondary);
  }
  .env-group-card {
    margin-top: 28px;
    padding: 18px 20px 16px;
    border: 1px solid var(--border-subtle);
    border-radius: 8px;
    background: var(--surface-1);
  }
  .env-group-card:first-child { margin-top: 0; }
  .env-group-card .env-section-heading { margin: 0 0 12px; }
  .env-repo {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-secondary);
    font-family: var(--font-mono);
    font-size: 12.5px;
    text-decoration: none;
  }
  .env-repo:hover { color: var(--text-primary); text-decoration: underline; }
  .env-repo-icon { flex: none; }
  .env-stepper { margin-top: 14px; }
  .env-stepper-track {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .env-step {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 5px 12px;
    line-height: 1.4;
    border: 1px solid var(--border-subtle);
    border-radius: 6px;
    background: var(--surface-1);
    color: var(--text-tertiary);
    font-size: 12px;
    font-weight: 500;
    white-space: nowrap;
  }
  .env-step-mark { min-width: 10px; text-align: center; font-size: 11px; }
  .env-step.is-done { color: var(--text-secondary); }
  .env-step.is-done .env-step-mark { color: var(--success); font-weight: 700; }
  .env-step.is-todo { color: var(--text-tertiary); }
  .env-step.is-current {
    border-color: var(--accent-border-subtle);
    background: var(--accent-muted-bg);
    color: var(--accent-tinted-text);
    font-weight: 600;
  }
  .env-step.is-done.is-current .env-step-mark { color: var(--accent-tinted-text); }
  .env-stepper-progress { display: none; }
  .env-stepper-actor {
    margin: 12px 0 0;
    font-size: 13px;
    line-height: 1.55;
    color: var(--text-secondary);
  }
  @media (max-width: 640px) {
    .env-card { padding: 16px 18px; }
    .env-group-card { padding: 14px 14px 14px; margin-top: 20px; }
    .env-section-heading {
      font-size: 18px;
    }
    .env-step { display: none; }
    .env-step.is-current { display: inline-flex; }
    .env-stepper-progress {
      display: block;
      margin-top: 6px;
      font-size: 12px;
      color: var(--text-tertiary);
    }
  }
  .env-page {
    padding-top: 12px;
    margin-bottom: 24px;
    padding-bottom: 24px;
  }
  .env-page > h2 { padding: 14px 0 12px; }
  .env-page > .body { padding-top: 20px; }
  .env-page .kpi-strip { gap: 8px; margin-bottom: 16px; }
  .env-page .toolbar { gap: 10px; margin-bottom: 20px; }
  .env-page .confirm-bar {
    margin-top: 4px;
    margin-bottom: 20px;
    padding: 14px 16px;
  }
  .env-page .env-actions { gap: 10px; margin-top: 10px; }
  .env-page .env-card-head { align-items: center; }
  .env-page .env-card-title-block { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .env-page .env-card-name {
    font-family: var(--font-sans);
    font-size: 18px;
    font-weight: 600;
    line-height: 1.3;
    color: var(--text-primary);
    text-decoration: none;
    overflow-wrap: anywhere;
  }
  .env-page .env-card-name:hover { color: var(--text-primary); text-decoration: underline; }
  .env-page .env-card-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 18px;
    font-family: var(--font-sans);
    font-size: 13px;
    line-height: 1.6;
    color: var(--text-tertiary);
  }
  .env-meta-item {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    white-space: nowrap;
    min-width: 0;
  }
  .env-meta-item .env-repo { overflow-wrap: anywhere; white-space: normal; }
  .env-meta-label { color: var(--text-faint); font-size: 12px; font-weight: 600; flex: none; }
  .env-meta-value { color: var(--text-secondary); min-width: 0; }
  .env-meta-item.is-muted .env-meta-value { color: var(--text-tertiary); }
  .env-page .env-meta-link { color: inherit; text-decoration: none; }
  .env-page .env-meta-link:hover { color: var(--accent-base); text-decoration: underline; }
  .env-page .env-card-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-left: auto; }
  .env-page .env-card-actions .env-actions { margin-top: 0; }
  .env-page .env-details-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border: 1px solid var(--border-default);
    border-radius: 9999px;
    font-family: var(--font-sans);
    font-weight: 500;
    line-height: 1.25;
    text-decoration: none;
    white-space: nowrap;
  }
  .env-page .env-details-link:hover {
    background: var(--surface-2);
    border-color: var(--border-strong);
    color: var(--text-primary);
    text-decoration: none;
  }
  .env-page .env-card .env-stepper { margin-top: 12px; }
  .env-create-form {
    display: grid;
    gap: 14px;
    margin-bottom: 20px;
    padding: 16px 18px;
    border: 1px solid var(--border-default);
    border-radius: 8px;
    background: var(--surface-2);
  }
  .env-create-field { display: grid; gap: 6px; min-width: 0; }
  .env-create-field label {
    font-size: 12px;
    font-weight: 600;
    line-height: 1.4;
    color: var(--text-secondary);
  }
  .env-create-form input[type="text"] {
    min-height: 36px;
    border-radius: 12px;
  }
  .env-create-helper {
    margin: 0;
    font-size: 12px;
    line-height: 1.5;
    color: var(--text-tertiary);
  }
  .env-create-form .btn-primary { min-height: 36px; justify-self: start; }
  .env-page .env-actions a.small,
  .env-detail-section .env-actions a.small { font-size: 14px; line-height: 1.4; padding: 6px 8px; border-radius: 6px; }
  .env-detail-section .mgmt-row a.small { font-size: 14px; }
  .env-detail-section .env-sess-table { width: 100%; table-layout: fixed; border-collapse: collapse; }
  .env-detail-section .env-sess-table th { text-align: left; font-size: 12px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-tertiary); padding: 4px 16px 10px 4px; border-bottom: 1px solid var(--border-default); }
  .env-detail-section .env-sess-table td { padding: 14px 16px 14px 4px; border-bottom: 1px solid var(--border-subtle); vertical-align: middle; font-size: 14px; }
  .env-detail-section .env-sess-table tbody tr:last-child td { border-bottom: none; }
  .env-detail-section .env-sess-table td:nth-child(1) { width: 120px; }
  .env-detail-section .env-sess-table td:nth-child(2) { width: 170px; }
  .env-detail-section .env-sess-table td:nth-child(4) { width: 240px; }
  .env-detail-section .env-sess-table .env-sess-project { color: var(--text-secondary); overflow-wrap: anywhere; }
  .env-detail-section .env-sess-table .env-sess-time { text-align: right; color: var(--text-tertiary); font-size: 13px; white-space: nowrap; }
  .env-detail-section .env-sess-table th.env-sess-time { text-align: right; padding-right: 4px; }
  .env-detail-topbar {
    border-bottom: 1px solid var(--border-subtle);
    padding: 10px 0 14px;
    margin-bottom: 20px;
  }
  .env-back-link {
    display: inline-block;
    font-size: 14px;
    font-weight: 500;
    padding: 8px 12px;
    border-radius: 6px;
    text-decoration: none;
  }
  .env-back-link:hover { background: var(--surface-2); }
  .env-detail-head {
    gap: 10px 16px;
    margin: 0 0 20px;
    padding-top: 8px;
  }
  .env-detail-section {
    background: var(--surface-1);
    border: 1px solid var(--border-default);
    border-radius: 8px;
    padding: 20px 24px;
    margin-bottom: 24px;
  }
  .env-detail-section > h2 { padding: 0 0 12px; margin: 0; }
  .env-detail-section > .body { padding-top: 12px; }
  .env-detail-field {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 22px;
    white-space: nowrap;
  }
  .env-detail-field-val { font-size: 13px; font-weight: 600; color: var(--text-secondary); }
  @media (max-width: 640px) {
    .env-detail-section { padding: 16px; }
  }
  .env-detail-section .kv-grid {
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 190px), 1fr));
    gap: 14px 20px;
    margin-bottom: 20px;
  }
  .env-detail-section .kv-card { padding: 12px 4px; }
  .env-detail-section .kv-label { line-height: 1.4; }
  .env-detail-section .kv-val {
    margin-top: 6px;
    line-height: 1.5;
    word-break: normal;
    overflow-wrap: normal;
  }
  .env-detail-section .kv-val-sha { overflow-wrap: anywhere; }
  .env-detail-section .kv-val .env-actions { margin-top: 6px; }
  .env-detail-section .env-actions { gap: 10px; margin-top: 12px; }
  .env-detail-section .call { padding: 12px 0; }
  .env-detail-section .code-head {
    gap: 10px 16px;
    margin-bottom: 10px;
  }
  .env-detail-section pre.script {
    margin: 12px 0;
    padding: 16px 18px;
    line-height: 1.6;
  }
  .env-detail-section .env-script-block + .env-script-block { margin-top: 16px; }
  .env-detail-section .mgmt-row { margin-bottom: 16px; }
  .note-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 8px; }
  .mgmt-row { margin: 0 0 10px; }
  .tc-toolbar { margin-top: 8px; }
  .sys-subhead {
    margin: 14px 0 8px;
    font-size: 12px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-tertiary);
  }
  .sys-subhead:first-child { margin-top: 0; }
  .sys-columns {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 20px;
    margin-bottom: 14px;
  }
  .sys-columns .sys-subhead { margin-top: 0; }
  .system-panel {
    background: var(--surface-1);
    border: 1px solid var(--border-default);
    border-radius: 8px;
    padding: 20px 24px;
    margin-bottom: 24px;
    min-width: 0;
  }
  .system-panel > h2 { padding: 0 0 12px; font-size: 18px; font-weight: 600; line-height: 1.3; letter-spacing: 0; text-transform: none; color: var(--text-primary); }
  .system-panel .sys-subhead { margin: 8px 0 14px; color: var(--text-secondary); }
  .system-panel > .body { padding-top: 4px; }
  .system-panel .call { padding: 12px 0; border-bottom: 1px solid var(--border-subtle); }
  .system-panel .call:last-child { border-bottom: none; }
  .system-quota-big { font-size: 28px; font-weight: 700; color: var(--text-primary); margin: 4px 0 8px; }
  .system-row {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 16px;
    justify-content: space-between;
    padding: 12px 0;
    border-bottom: 1px solid var(--border-subtle);
    font-size: 14px;
  }
  .system-row:last-child { border-bottom: none; }
  .system-row-label { color: var(--text-secondary); }
  .system-row-value { color: var(--text-primary); font-weight: 600; text-align: right; overflow-wrap: anywhere; }
  .system-table { width: 100%; border-collapse: collapse; }
  .system-table th { text-align: left; font-size: 12px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-tertiary); padding: 4px 16px 10px 4px; border-bottom: 1px solid var(--border-default); }
  .system-table td { padding: 12px 16px 12px 4px; border-bottom: 1px solid var(--border-subtle); vertical-align: middle; font-size: 14px; overflow-wrap: anywhere; }
  .system-table tbody tr:last-child td { border-bottom: none; }
  .system-table .system-num { text-align: right; white-space: nowrap; }
  .system-table th.system-num { text-align: right; }
  .tenants-table-scroll { overflow-x: auto; }
  .hooks-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding-bottom: 4px; }
  .legacy-row td { color: var(--text-secondary); font-size: 13px; }
  .rate-card-line { display: block; margin-top: 2px; font-size: 13px; font-weight: 400; color: var(--text-secondary); white-space: normal; }
  .tenants-panel .muted { color: var(--text-secondary); }
  .tenants-panel .muted.small { font-size: 13px; }
  .tenants-divider { border-top: 1px solid var(--border-subtle); margin: 20px 0; }
  .tenants-footer-note { max-width: 70ch; margin: 10px 0 0; }
  .tenants-rate-card-line { margin: 0; font-size: 14px; line-height: 1.5; }
  .tenants-rate-card-version { white-space: nowrap; }
  .admin-budget-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px 12px; }
  .admin-budget-row label { display: flex; flex-direction: column; gap: 4px; }
  .admin-budget-row select { width: auto; }
  .admin-budget-input {
    width: 10ch;
    min-height: 40px;
    background: var(--code-bg);
    color: var(--text-primary);
    border: 1px solid var(--border-default);
    border-radius: 12px;
    padding: 8px 12px;
    font-family: var(--font-sans);
    font-size: 14px;
    line-height: 1.45;
  }
  .admin-budget-input:focus { border-color: var(--accent-base); }
  .tenants-confirm-slot .confirm-bar { margin: 10px 0 0; }
  .admin-usage-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px 12px; margin-bottom: 10px; }
  .admin-usage-row label { display: flex; flex-direction: column; gap: 4px; }
  @media (max-width: 640px) {
    .system-panel { padding: 16px; }
    .tenants-rate-card-line { overflow-wrap: anywhere; }
    .tenants-confirm-slot .confirm-bar { flex-wrap: wrap; }
    .tenants-panel .system-table { min-width: 560px; }
    .tenants-panel .system-table th:first-child, .tenants-panel .system-table td:first-child { min-width: 180px; overflow-wrap: normal; }
    .tenants-panel .id-with-copy { max-width: 100%; }
    .tenants-panel .id-with-copy .mono { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .tenants-panel .id-with-copy button { flex-shrink: 0; }
  }
  .detail-head {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 12px;
    align-items: center;
    margin: 0 0 12px;
  }
  .detail-head .back-link { margin-left: auto; font-size: 13px; font-weight: 500; }
  .session-workbench {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .wb-header {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 10px 12px;
    flex-wrap: wrap;
    padding: 10px 0 12px;
    border-bottom: 1px solid var(--border-subtle);
    min-width: 0;
  }
  .wb-header-left {
    display: flex;
    align-items: center;
    gap: 6px 10px;
    flex-wrap: wrap;
    flex: 1 1 auto;
    min-width: 0;
  }
  .wb-backlink {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
    font-size: 13px;
    font-weight: 500;
    color: var(--text-secondary);
    padding: 4px 8px;
    border-radius: 6px;
    text-decoration: none;
  }
  .wb-backlink:hover { background: var(--surface-2); color: var(--text-primary); }
  .wb-title {
    margin: 0;
    font-size: 17px;
    font-weight: 650;
    letter-spacing: -0.01em;
    color: var(--text-primary);
    min-width: 0;
    max-width: 420px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wb-status-pill { display: inline-flex; flex-shrink: 0; }
  .wb-status-pill.is-running .badge::before { animation: wb-dot-pulse 1.6s ease-in-out infinite; }
  @keyframes wb-dot-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
  }
  .wb-header-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-left: auto;
    flex-shrink: 0;
  }
  .wb-copy-pill { font-variant-numeric: tabular-nums; }
  .wb-action-group { display: inline-flex; align-items: center; gap: 8px; }
  .wb-action-divider { width: 1px; height: 24px; background: var(--border-default); flex-shrink: 0; }
  .wb-note-pop-wrap { position: relative; display: inline-flex; }
  .wb-note-pop {
    position: absolute; right: 0; top: calc(100% + 6px); z-index: 50;
    width: 320px; padding: 12px; border-radius: 8px;
    background: var(--surface-1); border: 1px solid var(--border-subtle);
    box-shadow: 0 8px 24px rgba(0,0,0,0.28);
  }
  .wb-note-pop textarea { width: 100%; box-sizing: border-box; }
  .wb-focus-target {
    outline: 1px solid var(--accent-base);
    background: var(--surface-2);
    scroll-margin-block: 64px;
    transition: outline-color 0.2s ease, background-color 0.2s ease;
  }
  .wb-jump-link { flex-shrink: 0; padding-inline: 6px; }
  .tabular-nums { font-variant-numeric: tabular-nums; }
  .wb-narrative {
    flex: 0 0 auto;
    flex-shrink: 0;
    display: flex;
    align-items: flex-start;
    gap: 6px 10px;
    flex-wrap: wrap;
    margin-top: 12px;
    padding: 10px 14px;
    border: 1px solid var(--success-border);
    border-radius: 8px;
    background: var(--success-bg);
    min-width: 0;
  }
  .wb-narrative-label {
    flex-shrink: 0;
    padding: 1px 8px;
    border-radius: 9999px;
    border: 1px solid var(--success-border);
    background: var(--bg-base);
    color: var(--text-tertiary);
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    font-family: var(--font-mono);
  }
  .wb-narrative-text {
    margin: 0;
    flex: 1 1 320px;
    min-width: 0;
    font-size: 13.5px;
    line-height: 1.55;
    color: var(--text-secondary);
    overflow-wrap: anywhere;
  }
  .wb-narrative-text.is-clamped {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .wb-narrative-toggle {
    flex-shrink: 0;
    background: none;
    border: 0;
    padding: 2px 4px;
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--accent-tinted-text);
    cursor: pointer;
  }
  .wb-narrative-toggle:hover { text-decoration: underline; }
  .wb-waiting {
    flex: 0 0 auto;
    margin: 12px 0 0;
    padding: 12px 16px 4px;
    border: 1px solid var(--warning-border);
    border-radius: 8px;
    background: var(--warning-bg);
  }
  .wb-waiting > h2 { border-bottom-color: var(--warning-border); }
  .wb-body {
    flex: 1 1 auto;
    display: flex;
    min-height: 0;
    min-width: 0;
  }
  .wb-stage {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .wb-tabbar {
    flex: 0 0 auto;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 4px;
    padding-top: 10px;
    border-bottom: 1px solid var(--border-subtle);
    background: var(--bg-base);
    overflow-x: auto;
    overflow-y: hidden;
    min-width: 0;
  }
  .wb-tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    margin-bottom: -1px;
    padding: 8px 12px 10px;
    border: 0;
    border-bottom: 2px solid transparent;
    border-radius: 6px 6px 0 0;
    background: transparent;
    color: var(--text-tertiary);
    font: inherit;
    font-size: 13px;
    font-weight: 550;
    white-space: nowrap;
    cursor: pointer;
  }
  .wb-tab:hover { color: var(--text-primary); }
  .wb-tab.is-active {
    color: var(--text-primary);
    border-bottom-color: var(--accent-base);
    font-weight: 650;
  }
  .wb-tab-count {
    font-size: 11.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 18px;
    padding: 0 7px;
    border-radius: 9999px;
    border: 1px solid var(--border-subtle);
    background: var(--surface-2);
    color: var(--text-faint);
  }
  .wb-tab.is-active .wb-tab-count { color: var(--accent-tinted-text); }
  .wb-panel {
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .wb-panel-body {
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
    padding: 12px 8px 24px 0;
  }
  .wb-feed-wrap {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .wb-feed {
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
    padding: 4px 8px 24px 0;
  }
  .wb-messages { display: grid; gap: 12px; min-width: 0; }
  .msg-card {
    border: 1px solid var(--border-subtle);
    border-radius: 8px;
    background: var(--surface-1);
    padding: 16px;
    min-width: 0;
  }
  .msg-card-head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; min-width: 0; }
  .msg-sender-badge {
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-tertiary);
    border: 1px solid var(--border-subtle);
    background: var(--surface-2);
    border-radius: 6px;
    padding: 1px 7px;
  }
  .msg-card-time {
    margin-left: auto;
    flex-shrink: 0;
    font-size: 12px;
    color: var(--text-tertiary);
    font-variant-numeric: tabular-nums;
  }
  .msg-card-body { min-width: 0; }
  .msg-card-body.is-clamped {
    display: -webkit-box;
    -webkit-line-clamp: 6;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .msg-line { color: var(--text-secondary); overflow-wrap: anywhere; min-width: 0; }
  .msg-line-headline { font-weight: 600; color: var(--text-primary); }
  .msg-line-bullet { display: flex; gap: 8px; padding-left: 12px; }
  .msg-bullet-marker { flex-shrink: 0; color: var(--text-tertiary); }
  .msg-code {
    font-family: var(--font-mono);
    font-size: 0.9em;
    background: var(--surface-2);
    border: 1px solid var(--border-subtle);
    border-radius: 4px;
    padding: 0 4px;
  }
  .msg-readmore {
    margin-top: 8px;
    background: none;
    border: 0;
    padding: 2px 4px;
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--accent-tinted-text);
    cursor: pointer;
    min-height: 0;
  }
  .msg-readmore:hover { text-decoration: underline; }
  .wb-panel-title {
    margin: 20px 0 8px;
    font-size: 12px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--text-tertiary);
  }
  .wb-activity-toolbar {
    flex: 0 0 auto;
    flex-shrink: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    background: var(--bg-base);
    border-bottom: 1px solid var(--border-subtle);
    min-width: 0;
  }
  .wb-tc-controls { display: contents; }
  .wb-tc-controls #tc-search, .wb-tc-controls #ev-search, .wb-tc-controls #msg-search, .wb-tc-controls #file-search, .wb-tc-controls #proc-search { flex: 1 1 160px; min-width: 160px; height: 36px; min-height: 36px; }
  .wb-tc-controls .kpi-pill { height: 36px; display: inline-flex; align-items: center; gap: 6px; }
  .wb-tc-controls .kpi-pill svg, .wb-tc-controls .btn-ghost svg { flex-shrink: 0; }
  .wb-tc-controls .btn-ghost { height: 36px; }
  .wb-type-pills { display: contents; }
  .wb-ev-types-wrap { position: relative; display: inline-flex; }
  .wb-ev-types-wrap .btn-ghost { display: inline-flex; align-items: center; gap: 6px; }
  .wb-ev-types-item {
    display: flex; align-items: center; gap: 8px;
    min-height: 34px; padding: 6px 10px; border-radius: 8px;
    font-size: 13px; font-weight: 500; color: var(--text-primary);
    cursor: pointer; white-space: nowrap;
  }
  .wb-ev-types-item:hover { background: var(--surface-2); }
  .wb-ev-types-item input { accent-color: var(--accent-base); margin: 0; }
  .wb-ev-types-all { border-bottom: 1px solid var(--border-subtle); border-radius: 8px 8px 0 0; margin-bottom: 2px; }
  .wb-live-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
    padding: 2px 10px;
    border-radius: 9999px;
    border: 1px solid var(--success-border);
    background: var(--success-bg);
    color: var(--success);
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
  }
  .wb-live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--success);
    flex-shrink: 0;
    animation: wb-dot-pulse 1.6s ease-in-out infinite;
  }
  .tc-row { border-top: 1px solid var(--border-subtle); min-width: 0; }
  .tc-row:first-child { border-top: none; }
  .tc-row-main {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    padding: 8px;
    border-radius: 6px;
  }
  .tc-row-main:hover { background: var(--surface-2); }
  .tc-expand {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-tertiary);
    cursor: pointer;
  }
  .tc-expand:hover { background: var(--surface-3); color: var(--text-primary); }
  .tc-chevron { flex-shrink: 0; transition: transform 140ms ease; }
  .tc-expand[aria-expanded="true"] .tc-chevron { transform: rotate(90deg); }
  .tc-badge {
    flex-shrink: 0;
    min-width: 42px;
    padding: 1px 7px;
    border-radius: 6px;
    border: 1px solid var(--border-subtle);
    background: var(--surface-2);
    color: var(--text-secondary);
    font-size: 11px;
    font-weight: 600;
    text-align: center;
  }
  .tc-summary {
    flex: 1 1 auto;
    min-width: 0;
    font-size: 12.5px;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tc-exit { flex-shrink: 0; }
  .wb-exit-pill {
    display: inline-flex;
    align-items: center;
    padding: 1px 8px;
    border-radius: 9999px;
    border: 1px solid var(--border-subtle);
    background: var(--surface-2);
    color: var(--text-tertiary);
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .wb-exit-pill.is-fail {
    color: var(--danger);
    background: var(--danger-bg);
    border-color: var(--danger-border);
  }
  .wb-exit-pill.is-running {
    background: transparent;
    border-color: transparent;
    font-weight: 500;
  }
  .tc-time {
    flex-shrink: 0;
    font-family: var(--font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    color: var(--text-tertiary);
  }
  .tc-drawer {
    margin: 2px 8px 10px 40px;
    padding: 10px 12px;
    border-radius: 6px;
    border: 1px solid var(--border-subtle);
    background: var(--surface-2);
    font-size: 12px;
    min-width: 0;
  }
  .tc-drawer-target {
    margin-bottom: 8px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--text-primary);
  }
  .tc-drawer-fields { display: grid; gap: 4px; margin: 0; min-width: 0; }
  .tc-drawer-fields > div { display: flex; gap: 10px; min-width: 0; }
  .tc-drawer-fields dt {
    flex: 0 0 64px;
    color: var(--text-tertiary);
    font-weight: 600;
  }
  .tc-drawer-fields dd {
    margin: 0;
    min-width: 0;
    color: var(--text-secondary);
    overflow-wrap: anywhere;
  }
  .wb-jump {
    position: absolute;
    right: 12px;
    bottom: 12px;
    z-index: 3;
    padding: 8px 14px;
    border-radius: 9999px;
    border: 1px solid var(--border-strong);
    background: var(--surface-overlay);
    color: var(--text-primary);
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    box-shadow: var(--card-shadow);
  }
  .wb-jump:hover { background: var(--surface-3); }
  .session-rail {
    position: relative;
    flex: 0 0 var(--detail-rail-width, 320px);
    width: var(--detail-rail-width, 320px);
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    padding: 14px 0 20px 20px;
    border-left: 1px solid var(--border-subtle);
  }
  .session-rail-handle {
    position: absolute; left: -6px; top: 0; bottom: 0; width: 12px;
    cursor: col-resize; z-index: 30; touch-action: none;
  }
  .session-rail-handle::after {
    content: ""; position: absolute; left: 50%; top: 0; bottom: 0; width: 2px;
    transform: translateX(-50%); background: transparent; transition: background-color 120ms ease;
  }
  .session-rail-handle:hover::after,
  .session-rail-handle:focus-visible::after,
  .session-rail-handle.is-dragging::after,
  body.detail-rail-resizing .session-rail-handle::after { background: var(--accent-base); }
  .session-rail-handle:focus-visible { outline: none; }
  body.detail-rail-resizing { user-select: none; cursor: col-resize; }
  body.detail-rail-resizing * { cursor: col-resize !important; }
  .wb-rail-toggle { flex-shrink: 0; }
  .wb-rail-toggle-icon { display: block; }
  .wb-events-section {
    border-bottom: none;
    margin: 0;
    padding: 0;
    min-width: 0;
  }
  .ev-badge { min-width: 52px; }
  .ev-seq { margin-right: 6px; }
  .ev-summary { color: var(--text-tertiary); }
  .ev-raw { margin-top: 8px; }
  .ev-raw > summary { cursor: pointer; font-size: 12px; color: var(--text-secondary); }
  .ev-drawer .ev-payload { margin: 8px 0 0; }
  .ev-drawer .tc-drawer-fields dt { flex: 0 1 188px; min-width: 0; white-space: nowrap; overflow-wrap: anywhere; }
  @media (max-width: 640px) {
    .ev-drawer .tc-drawer-fields dt { flex: 0 1 112px; white-space: normal; }
  }
  .ev-payload {
    margin: 2px 8px 10px 40px;
    padding: 10px 12px;
    border-radius: 6px;
    border: 1px solid var(--border-subtle);
    background: var(--surface-2);
    font-size: 12px;
    min-width: 0;
    overflow-x: auto;
  }
  .wb-file-toolbar-note { margin-left: auto; }
  .wb-file-primary {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 1px;
    padding: 2px 4px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-primary);
    text-align: left;
    cursor: pointer;
    font: inherit;
  }
  .wb-file-primary:hover { background: var(--surface-3); }
  .wb-file-name {
    font-weight: 600;
    font-size: 13px;
    max-width: 100%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .wb-file-dir {
    font-size: 11px;
    color: var(--text-tertiary);
    max-width: 100%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .wb-file-cat { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: var(--text-faint); }
  .wb-file-cat-source { background: var(--accent-base); }
  .wb-file-cat-test { background: var(--warning); }
  .wb-file-cat-config { background: var(--success); }
  .wb-file-cat-resource { background: var(--info); }
  .wb-file-cat-other { background: var(--text-faint); }
  .wb-file-meta { display: inline-flex; align-items: center; gap: 8px; flex-shrink: 0; }
  .wb-file-edits {
    display: inline-flex;
    align-items: center;
    padding: 1px 8px;
    border-radius: 9999px;
    border: 1px solid var(--neutral-border);
    background: var(--neutral-bg);
    color: var(--text-secondary);
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .wb-file-edits-multi {
    background: var(--surface-3);
    border-color: var(--border-strong);
    color: var(--text-primary);
    font-weight: 700;
  }
  .wb-file-copy { flex-shrink: 0; display: inline-flex; }
  .wb-file-copy-btn { opacity: 0; transition: opacity 120ms ease; display: inline-flex; align-items: center; }
  .wb-file-copy-btn svg { display: block; flex-shrink: 0; }
  .tc-row:hover .wb-file-copy-btn, .tc-row:focus-within .wb-file-copy-btn { opacity: 1; }
  .wb-file-group {
    padding: 14px 8px 4px;
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--text-tertiary);
  }
  .wb-file-group:first-child { padding-top: 4px; }
  .wb-file-calls {
    margin: 2px 8px 10px 40px;
    padding: 10px 12px;
    border-radius: 6px;
    border: 1px solid var(--border-subtle);
    background: var(--surface-2);
    font-size: 12px;
    min-width: 0;
  }
  .wb-file-call { display: flex; align-items: baseline; gap: 10px; padding: 2px 0; min-width: 0; }
  button.wb-file-call { appearance: none; background: transparent; border: none; border-radius: 6px; min-height: 0; padding: 2px 6px; margin: 0 0 0 -6px; width: 100%; justify-content: flex-start; font: inherit; color: inherit; cursor: pointer; text-align: left; }
  button.wb-file-call:hover { background: var(--surface-3); }
  button.wb-file-call:active { transform: none; border-radius: 6px; }
  button.wb-file-call:focus-visible { outline: 1px solid var(--accent-base); outline-offset: 1px; }
  .wb-proc-status {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    flex-shrink: 0;
    min-width: 88px;
    padding: 1px 8px;
    border-radius: 9999px;
    border: 1px solid var(--border-subtle);
    background: var(--surface-2);
    color: var(--text-tertiary);
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .wb-proc-status-running, .wb-proc-status-ok {
    color: var(--success);
    background: var(--success-bg);
    border-color: var(--success-border);
  }
  .wb-proc-status-failed {
    color: var(--danger);
    background: var(--danger-bg);
    border-color: var(--danger-border);
  }
  .wb-proc-pid {
    font-size: 11px;
    padding: 1px 7px;
    border-radius: 9999px;
    border: 1px solid var(--border-subtle);
    background: var(--surface-2);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .wb-proc-meta { display: inline-flex; align-items: center; gap: 8px; flex-shrink: 0; }
  .wb-proc-duration {
    font-family: var(--font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    color: var(--text-tertiary);
    white-space: nowrap;
  }
  .wb-proc-drawer {
    margin: 2px 8px 10px 40px;
    padding: 10px 12px;
    border-radius: 6px;
    border: 1px solid var(--border-subtle);
    background: var(--surface-2);
    font-size: 12px;
    min-width: 0;
    overflow-x: auto;
  }
  .wb-proc-drawer-fields { display: grid; gap: 4px; margin: 0; min-width: 0; }
  .wb-proc-drawer-fields > div { display: flex; gap: 10px; min-width: 0; }
  .wb-proc-drawer-fields dt {
    flex: 0 0 76px;
    color: var(--text-tertiary);
    font-weight: 600;
  }
  .wb-proc-drawer-fields dd {
    margin: 0;
    min-width: 0;
    color: var(--text-secondary);
    overflow-wrap: anywhere;
  }
  .wb-proc-drawer-command { white-space: pre-wrap; }
  .wb-rail-section { min-width: 0; }
  .wb-rail-title {
    margin: 0;
    font-size: 12px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--text-secondary);
  }
  .wb-rail-heading-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }
  .wb-todo-count { font-variant-numeric: tabular-nums; }
  .wb-sprite-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    font-size: 13px;
    color: var(--text-secondary);
    min-width: 0;
  }
  @media (min-width: 1024px) {
    .session-workbench {
      height: calc(100dvh - 48px);
      overflow: hidden;
      min-height: 0;
    }
    .main-column { min-height: 0; }
    .main-column:has(> main > .session-workbench) {
      height: 100dvh;
      min-height: 0;
      overflow: hidden;
    }
    .wb-body, .wb-stage, .wb-panel, .wb-feed-wrap { min-height: 0; }
    .wb-header, .wb-narrative, .wb-waiting { min-height: 0; }
    .session-rail.is-collapsed { display: none; }
  }
  @media (max-width: 1023px) {
    .wb-body { flex-direction: column; }
    .wb-panel { flex: none; }
    .wb-panel-body, .wb-feed-wrap, .wb-feed { flex: none; overflow: visible; }
    .session-rail {
      flex: none;
      width: auto;
      overflow: visible;
      padding: 16px 0 0;
      border-left: none;
      border-top: 1px solid var(--border-subtle);
    }
    .session-rail.is-collapsed { display: block; }
    .session-rail-handle { display: none; }
    .wb-rail-toggle { display: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    .wb-status-pill.is-running .badge::before,
    .wb-live-dot { animation: none; }
    .tc-chevron { transition: none; }
    .wb-file-copy-btn { transition: none; }
  }
  .timeline-start { margin-top: 4px; }
  .rail-kv {
    display: grid;
    grid-template-columns: 1fr 1fr;
    column-gap: 16px;
    row-gap: 10px;
    margin: 0;
    min-width: 0;
  }
  .rail-kv-row {
    display: block;
    gap: 1px;
    min-width: 0;
  }
  .rail-kv-row dt { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-tertiary); }
  .rail-kv-row dd { margin: 0; font-size: 12px; color: var(--text-primary); word-break: break-word; overflow-wrap: anywhere; min-width: 0; }
  .muted { color: var(--text-tertiary); }
  .small { font-size: 12px; }
  section {
    border-bottom: 1px solid var(--border-subtle);
    margin: 0 0 16px;
    padding: 0 0 16px;
  }
  section > h2 {
    margin: 0;
    padding: 10px 0;
    font-size: 12px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--text-secondary);
    border-bottom: 1px solid var(--border-subtle);
  }
  section > .body { padding: 12px 0 0; }
  .stats-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px;
    margin-bottom: 14px;
  }
  .kv-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 185px), 1fr));
    gap: 10px;
    margin-bottom: 12px;
  }
  .kv-card {
    padding: 10px 4px;
    border-bottom: 1px solid var(--border-subtle);
    min-width: 0;
  }
  .kv-label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-tertiary); }
  .kv-val { font-size: 13px; font-weight: 600; color: var(--text-primary); margin-top: 2px; word-break: break-word; overflow-wrap: anywhere; }
  .todo-progress { height: 6px; border-radius: 9999px; background: var(--surface-2); overflow: hidden; margin-bottom: 10px; }
  .todo-progress-bar { height: 100%; background: var(--success); border-radius: 9999px; }
  .todo-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 0; }
  .wb-todos-scroll { max-height: 42vh; overflow-y: auto; }
  .wb-todos-toggle { margin-bottom: 4px; }
  .todo-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 0;
    border: none;
    background: transparent;
    border-radius: 0;
  }
  .todo-ind { width: 16px; text-align: center; font-weight: 700; flex-shrink: 0; }
  .todo-text { flex: 1; min-width: 0; word-break: break-word; overflow-wrap: anywhere; }
  .todo-done .todo-ind { color: var(--success); }
  .todo-done .todo-text { color: var(--text-tertiary); text-decoration: line-through; }
  .todo-in-progress {
    background: transparent;
    border-color: transparent;
  }
  .todo-in-progress .todo-ind { color: var(--warning); }
  .todo-in-progress .todo-text { color: var(--text-primary); font-weight: 500; }
  .todo-pending .todo-ind { color: var(--text-faint); }
  .todo-pending .todo-text { color: var(--text-secondary); }
  .msg { padding: 8px 0; border-bottom: 1px dashed var(--border-subtle); white-space: pre-wrap; word-break: break-word; overflow-wrap: anywhere; }
  .msg:last-child { border-bottom: none; }
  .msg .ts, .call .ts, td .ts { color: var(--text-tertiary); font-size: 12px; margin-right: 8px; font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
  td .ts { margin-right: 0; }
  .call { padding: 9px 0; border-bottom: 1px dashed var(--border-subtle); word-break: break-word; overflow-wrap: anywhere; }
  .call:last-child { border-bottom: none; }
  .call .tool { color: var(--text-primary); font-family: var(--font-mono); font-weight: 600; }
  .call .target { color: var(--info); font-family: var(--font-mono); overflow-wrap: anywhere; }
  .call .meta { color: var(--text-tertiary); font-size: 12px; font-family: var(--font-mono); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  .exit-ok { color: var(--success); font-weight: 500; }
  .exit-fail { color: var(--danger); font-weight: 600; }
  .exit-run { color: var(--warning); font-weight: 500; }
  .call .err { color: var(--danger); }
  .diff-note { margin: 0 0 8px; }
  .diff-file { border-bottom: 1px dashed var(--border-subtle); }
  .diff-file:last-child { border-bottom: none; }
  .diff-file-toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: 44px;
    padding: 9px 0;
    border: none;
    border-radius: 0;
    background: transparent;
    color: var(--text-primary);
    text-align: left;
    cursor: pointer;
  }
  .diff-file-toggle:hover { background: var(--surface-2); }
  .diff-file-toggle:focus-visible { outline: 2px solid var(--focus-outline); outline-offset: 2px; box-shadow: 0 0 0 4px var(--focus-ring); }
  .diff-chevron { flex-shrink: 0; color: var(--text-tertiary); transition: transform 140ms ease; }
  .diff-file-toggle[aria-expanded="true"] .diff-chevron { transform: rotate(90deg); }
  .diff-file-path { min-width: 0; overflow-wrap: anywhere; font-family: var(--font-mono); font-size: 13px; }
  .diff-counts { margin-left: auto; flex-shrink: 0; font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
  .diff-block {
    overflow-x: auto;
    padding: 8px 0 12px;
    font-size: 12px;
    line-height: 1.5;
    font-variant-numeric: tabular-nums;
  }
  .diff-line { white-space: pre; padding: 0 8px; }
  .diff-add { background: var(--success-bg); }
  .diff-del { background: var(--danger-bg); }
  .diff-hunk { color: var(--text-tertiary); }
  .diff-context { color: var(--text-secondary); }
  .note { padding: 8px 0; border-bottom: 1px dashed var(--border-subtle); white-space: pre-wrap; overflow-wrap: anywhere; }
  section.waiting { border-color: var(--warning-border); }
  section.waiting > h2 { color: var(--warning); border-bottom-color: var(--warning-border); background: var(--warning-bg); }
  .waiting-q { font-size: 16px; font-weight: 500; white-space: pre-wrap; word-break: break-word; overflow-wrap: anywhere; color: var(--text-primary); }
  section.dlq-alert { border-color: var(--danger-border); }
  section.dlq-alert > h2 { color: var(--danger); border-bottom-color: var(--danger-border); background: var(--danger-bg); }
  .err { color: var(--danger); overflow-wrap: anywhere; }
  .toast-host {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 50;
    display: grid;
    gap: 8px;
    max-width: 360px;
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    pointer-events: none;
  }
  .toast {
    pointer-events: auto;
    padding: 10px 14px;
    border-radius: 12px;
    background: var(--surface-overlay);
    border: 1px solid var(--border-strong);
    color: var(--text-primary);
    font-size: 13px;
    font-weight: 500;
    box-shadow: var(--card-shadow);
  }
  .toast-ok { border-color: var(--success-border); color: var(--success); }
  .toast-err { border-color: var(--danger-border); color: var(--danger); }
  .qj-scrim {
    position: fixed;
    inset: 0;
    z-index: 60;
    background: var(--bg-scrim);
    display: grid;
    place-items: start center;
    padding: 72px 16px 16px;
  }
  .qj-dialog {
    width: 100%;
    max-width: 560px;
    background: var(--surface-overlay);
    backdrop-filter: blur(20px);
    -webkit-backdrop-filter: blur(20px);
    border: 1px solid var(--border-strong);
    border-radius: 16px;
    padding: 14px;
    display: grid;
    gap: 10px;
    box-shadow: var(--card-shadow);
  }
  .qj-list {
    max-height: 320px;
    overflow-y: auto;
    display: grid;
    gap: 4px;
  }
  .qj-item {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    width: 100%;
    text-align: left;
    padding: 8px 12px;
    border-radius: 9999px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-primary);
  }
  .qj-item:hover, .qj-item.sel {
    background: var(--accent-muted-bg);
    border-color: var(--accent-border-subtle);
  }
  @media (min-width: 760px) and (max-width: 1359px) {
    .stats-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  }
  @media (max-width: 759px) {
    .stats-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 960px) {
    main { padding: 12px 16px 24px; }
    .sys-columns { grid-template-columns: 1fr; gap: 14px; }
  }
  @media (max-width: 760px) {
    .sidebar {
      flex-basis: var(--sidebar-collapsed-width);
      width: var(--sidebar-collapsed-width);
      padding: 12px 8px;
    }
    .sidebar-toggle { display: none; }
    .sidebar #sidebar-sessions-expand { display: none; }
    .sidebar { overflow: visible; }
    .sidebar-head { justify-content: center; padding-left: 0; padding-right: 0; }
    .sidebar .sidebar-label-text { display: none; }
    .sidebar .sidebar-brand { display: flex; justify-content: center; }
    .sidebar .brand { display: none; }
    .sidebar .sidebar-group { justify-content: center; padding-left: 4px; padding-right: 4px; flex-wrap: wrap; font-size: 15px; }
    .sidebar .sidebar-settings-btn { justify-content: center; padding-left: 4px; padding-right: 4px; }
    .sidebar .sidebar-settings-btn .nav-badge { display: none; }
    .sidebar .sidebar-icon { display: block; }
    .sidebar .sidebar-section-caption { display: none; }
    .sidebar .sidebar-settings-menu { left: calc(100% + 8px); right: auto; bottom: 0; }
    .sidebar #live-text { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
    .sidebar .live { justify-content: center; gap: 0; padding: 4px 6px; }
    .sidebar .sidebar-tree { display: none; }
    .sidebar-resize-handle { display: none; }
  }
  @media (max-width: 760px) {
    .sessions-page-inner { padding-inline: 12px; }
    .session-row { gap: 10px; padding: 12px 12px; }
    .session-row-meta { margin-left: 0; margin-top: 0; width: 100%; flex-wrap: wrap; gap: 8px 12px; padding-left: 56px; }
    .session-detail-row { padding: 0 12px 12px 12px; }
  }
  @media (max-width: 640px) {
    .bottom-nav {
      display: flex;
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 20;
      min-height: 68px;
      padding: 6px 12px calc(6px + env(safe-area-inset-bottom));
      background: var(--glass-bottom-bg);
      backdrop-filter: blur(20px) saturate(140%);
      -webkit-backdrop-filter: blur(20px) saturate(140%);
      justify-content: space-around;
      align-items: center;
      gap: 6px;
    }
    @supports not (backdrop-filter: blur(1px)) {
      .bottom-nav { background: var(--surface-1); }
    }
    .bottom-nav a { flex: 1 1 0; justify-content: center; min-height: 40px; }
    main { padding: 12px 12px 88px; }
    .wb-title { font-size: 15px; }
    .toast-host { bottom: 84px; right: 12px; left: 12px; max-width: none; }
    section > .body { padding: 12px 0 0; }
    .kv-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .toolbar .search-input { flex: 1 1 100%; min-width: 0; }
    .toolbar .filter-select { flex: 1 1 calc(50% - 4px); min-width: 0; }
    .trunc { max-width: 60vw; }
    .detail-head .back-link { margin-left: 0; }
    .env-actions button, .note-actions button { flex: 1 1 auto; }
  }
`;
