import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { isSystemRoute, type DashboardRoute } from "../../dashboard-format.js";
import type { LiveConnectionState, NavBadges, ThemePref } from "../types.js";
import { SessionTree } from "./SessionTree.js";

const SIDEBAR_SECTIONS_COLLAPSED_KEY = "cac_sidebar_sections_collapsed";
const SIDEBAR_WIDTH_KEY = "cac_sidebar_width";
const SIDEBAR_WIDTH_MIN = 200;
const SIDEBAR_WIDTH_MAX = 440;
const SIDEBAR_WIDTH_DEFAULT = 240;

function clampSidebarWidth(value: number): number {
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(value)));
}

function readSidebarWidth(): number {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY);
      if (raw !== null) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= SIDEBAR_WIDTH_MIN && parsed <= SIDEBAR_WIDTH_MAX) {
          return Math.round(parsed);
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return SIDEBAR_WIDTH_DEFAULT;
}

function readCollapsedSections(): string[] {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(SIDEBAR_SECTIONS_COLLAPSED_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string");
      }
    }
  } catch {
    // ignore storage errors
  }
  return [];
}

function writeCollapsedSections(sections: string[]): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(SIDEBAR_SECTIONS_COLLAPSED_KEY, JSON.stringify(sections));
    }
  } catch {
    // ignore storage errors
  }
}

function writeSidebarWidth(width: number): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
  } catch {
    // ignore storage errors
  }
}

function SidebarIcon({ children }: { children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      className="sidebar-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

function SendIcon() {
  return (
    <SidebarIcon>
      <path d="M22 2L11 13" />
      <path d="M22 2l-7 20-4-9-9-4 20-7Z" />
    </SidebarIcon>
  );
}

function ListIcon() {
  return (
    <SidebarIcon>
      <path d="M8 6h13M8 12h13M8 18h13" />
      <circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" />
      <circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" />
    </SidebarIcon>
  );
}

function CubeIcon() {
  return (
    <SidebarIcon>
      <path d="M12 3 20 7.5v9L12 21l-8-4.5v-9L12 3Z" />
      <path d="m4 7.5 8 4.5 8-4.5M12 12v9" />
    </SidebarIcon>
  );
}

function SearchIcon() {
  return (
    <SidebarIcon>
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.35-4.35" />
    </SidebarIcon>
  );
}

function GearIcon() {
  return (
    <SidebarIcon>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" />
    </SidebarIcon>
  );
}

function ShieldIcon() {
  return (
    <SidebarIcon>
      <path d="M12 3l7 3v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V6l7-3Z" />
    </SidebarIcon>
  );
}

function AccountIcon() {
  return (
    <SidebarIcon>
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </SidebarIcon>
  );
}

function KeyIcon() {
  return (
    <SidebarIcon>
      <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4" />
    </SidebarIcon>
  );
}

function OverviewIcon() {
  return (
    <SidebarIcon>
      <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" />
    </SidebarIcon>
  );
}

function HooksIcon() {
  return (
    <SidebarIcon>
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </SidebarIcon>
  );
}

function StorageIcon() {
  return (
    <SidebarIcon>
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
      <path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" />
    </SidebarIcon>
  );
}

function ThemeIcon() {
  return (
    <SidebarIcon>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none" />
    </SidebarIcon>
  );
}

function ExitIcon() {
  return (
    <SidebarIcon>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <path d="M16 17l5-5-5-5" />
      <path d="M21 12H9" />
    </SidebarIcon>
  );
}

export interface SidebarProps {
  route: DashboardRoute;
  accountKind: "tenant" | "operator" | null;
  badges: NavBadges;
  themePref: ThemePref;
  onCycleTheme: () => void;
  onOpenQuickJump: () => void;
  liveState: LiveConnectionState;
  liveText: string;
  hashMode: boolean;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  refreshTick: number;
  zombieStaleMs?: number;
}

export function Sidebar({
  route,
  accountKind,
  badges,
  themePref,
  onCycleTheme,
  onOpenQuickJump,
  liveState,
  liveText,
  hashMode,
  collapsed,
  onToggleCollapsed,
  refreshTick,
  zombieStaleMs,
}: SidebarProps) {
  const isSessions = route.page === "sessions" || route.page === "session_detail";
  const isEnvs = route.page === "environments" || route.page === "environment_detail";
  const isSys = isSystemRoute(route.page);
  const isTokens = route.page === "tokens";
  const isAccount = route.page === "account";
  const isAdmin = route.page === "admin";
  const settingsActive = isSys || isTokens || isAccount || isAdmin;
  const showSystem = accountKind !== "tenant";
  const showAdmin = accountKind === "operator";

  const themeLabel =
    themePref === "dark" ? "Theme: Dark" : themePref === "light" ? "Theme: Light" : "Theme: Auto";

  const liveClass =
    liveState === "on" ? "live on" : liveState === "off" ? "live off" : "live";

  const [collapsedSections, setCollapsedSections] = useState<string[]>(() => readCollapsedSections());
  const sectionExpanded = (id: string) => !collapsedSections.includes(id);

  const sessionsExpanded = sectionExpanded("sessions");

  const toggleSection = (id: string) => {
    const expanded = sectionExpanded(id);
    setCollapsedSections((prev) => {
      const next = expanded
        ? prev.includes(id)
          ? prev
          : [...prev, id]
        : prev.filter((s) => s !== id);
      writeCollapsedSections(next);
      return next;
    });
  };

  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSettingsOpen(false);
  }, [route]);

  useEffect(() => {
    if (!settingsOpen) return;
    const onDocClick = (e: MouseEvent) => {
      const wrap = settingsWrapRef.current;
      if (wrap && e.target instanceof Node && !wrap.contains(e.target)) {
        setSettingsOpen(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setSettingsOpen(false);
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [settingsOpen]);

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => readSidebarWidth());
  const [isDragging, setIsDragging] = useState(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const persistWidth = (next: number) => {
    const clamped = clampSidebarWidth(next);
    setSidebarWidth(clamped);
    writeSidebarWidth(clamped);
    return clamped;
  };

  const onResizePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (collapsed || event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    let lastWidth = startWidth;
    setIsDragging(true);
    document.body.classList.add("sidebar-resizing");
    const onMove = (moveEvent: globalThis.PointerEvent) => {
      lastWidth = clampSidebarWidth(startWidth + (moveEvent.clientX - startX));
      setSidebarWidth(lastWidth);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.classList.remove("sidebar-resizing");
      setIsDragging(false);
      if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
    };
    const onUp = () => {
      cleanup();
      writeSidebarWidth(lastWidth);
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const onResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      persistWidth(sidebarWidth - 16);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      persistWidth(sidebarWidth + 16);
    }
  };

  const onResizeDoubleClick = () => {
    persistWidth(SIDEBAR_WIDTH_DEFAULT);
  };

  return (
    <aside
      className="sidebar"
      data-collapsed={collapsed ? "true" : "false"}
      aria-label="Sidebar"
      style={{ ["--sidebar-width" as string]: `${sidebarWidth}px` }}
    >
      <div className="sidebar-head">
        <div className="sidebar-brand">
          <span className="brand">CAC</span>
          <span className={liveClass} id="live" aria-live="polite" title={liveText}>
            <span className="live-dot" aria-hidden="true" />
            <span id="live-text">{liveText}</span>
          </span>
        </div>
        <button
          type="button"
          id="sidebar-toggle"
          className="btn-ghost btn-sm sidebar-toggle"
          title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
          aria-controls="sidebar-nav"
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          onClick={onToggleCollapsed}
        >
          <span aria-hidden="true">{collapsed ? "»" : "«"}</span>
        </button>
      </div>
      <nav id="sidebar-nav" className="sidebar-nav" aria-label="Primary">
        <button
          type="button"
          id="qj-open"
          className="sidebar-group sidebar-action-row"
          title="Quick jump (Ctrl+K)"
          aria-label="Search"
          onClick={onOpenQuickJump}
        >
          <SearchIcon />
          <span className="sidebar-label-text">Search</span>
          <span className="sidebar-shortcut-hint sidebar-label-text" aria-hidden="true">
            Ctrl+K
          </span>
        </button>
        <a
          id="nav-envs"
          href="/environments"
          className={`sidebar-group${isEnvs ? " active" : ""}`}
          aria-label="Environments"
          title="Environments"
          aria-current={isEnvs ? "page" : undefined}
        >
          <CubeIcon />
          <span className="sidebar-label-text">Environments</span>
          <span id="nav-badge-envs" className="nav-badge" hidden={badges.envsPending <= 0}>
            {badges.envsPending > 0 ? String(badges.envsPending) : ""}
          </span>
        </a>
        {collapsed ? (
          <>
            <button
              type="button"
              id="sidebar-sessions-expand"
              className="sidebar-group sidebar-action-row"
              title="Sessions"
              aria-label="Sessions"
              onClick={onToggleCollapsed}
            >
              <SendIcon />
              <span className="sidebar-label-text">Sessions</span>
            </button>
            <a
              id="nav-sessions"
              href="/"
              className={`sidebar-group${isSessions ? " active" : ""}`}
              aria-label="Dashboard"
              title="Dashboard"
              aria-current={isSessions ? "page" : undefined}
            >
              <ListIcon />
              <span className="sidebar-label-text">Dashboard</span>
              <span
                id="nav-badge-sessions"
                className="nav-badge"
                hidden={badges.sessionsWaiting <= 0}
              >
                {badges.sessionsWaiting > 0 ? String(badges.sessionsWaiting) : ""}
              </span>
            </a>
          </>
        ) : (
          <div
            className={`sidebar-group-item-sessions${sessionsExpanded ? "" : " is-section-collapsed"}`}
          >
            <button
              type="button"
              className="sidebar-section-caption"
              data-section="sessions"
              aria-expanded={sessionsExpanded}
              aria-label={`${sessionsExpanded ? "Collapse" : "Expand"} Sessions section`}
              onClick={() => toggleSection("sessions")}
            >
              <SendIcon />
              <span className="sidebar-label-text">Sessions</span>
              <span
                className={`sidebar-section-caption-chevron${sessionsExpanded ? " is-open" : ""}`}
                aria-hidden="true"
              >
                ›
              </span>
            </button>
            <a
              id="nav-sessions"
              href="/"
              className={`sidebar-group${isSessions ? " active" : ""}`}
              aria-current={isSessions ? "page" : undefined}
              aria-label="Dashboard"
              title="Dashboard"
            >
              <ListIcon />
              <span className="sidebar-label-text">Dashboard</span>
              <span
                id="nav-badge-sessions"
                className="nav-badge"
                hidden={badges.sessionsWaiting <= 0}
              >
                {badges.sessionsWaiting > 0 ? String(badges.sessionsWaiting) : ""}
              </span>
            </a>
            {sessionsExpanded && (
              <SessionTree route={route} refreshTick={refreshTick} zombieStaleMs={zombieStaleMs} />
            )}
          </div>
        )}
      </nav>
      <div className="sidebar-settings-wrap" ref={settingsWrapRef}>
        {settingsOpen && (
          <div className="sidebar-settings-menu" role="menu" aria-label="Settings">
            {showSystem && (
              <>
                <div className="sidebar-settings-caption">System</div>
                <a
                  id="nav-system-overview"
                  href="/system"
                  role="menuitem"
                  className={`sidebar-settings-item${route.page === "system" ? " active" : ""}`}
                  aria-current={route.page === "system" ? "page" : undefined}
                >
                  <OverviewIcon />
                  <span className="sidebar-settings-item-label">Overview</span>
                </a>
                <a
                  id="nav-system-hooks"
                  href="/system/hooks"
                  role="menuitem"
                  className={`sidebar-settings-item${route.page === "system_hooks" ? " active" : ""}`}
                  aria-current={route.page === "system_hooks" ? "page" : undefined}
                >
                  <HooksIcon />
                  <span className="sidebar-settings-item-label">Hooks</span>
                </a>
                <a
                  id="nav-system-storage"
                  href="/system/storage"
                  role="menuitem"
                  className={`sidebar-settings-item${route.page === "system_storage" ? " active" : ""}`}
                  aria-current={route.page === "system_storage" ? "page" : undefined}
                >
                  <StorageIcon />
                  <span className="sidebar-settings-item-label">Storage</span>
                </a>
                <div className="sidebar-settings-divider" role="separator" />
              </>
            )}
            {showAdmin && (
              <a
                id="nav-admin"
                href="/admin"
                role="menuitem"
                className={`sidebar-settings-item${isAdmin ? " active" : ""}`}
                aria-current={isAdmin ? "page" : undefined}
                aria-label="Admin"
                title="Admin"
              >
                <ShieldIcon />
                <span className="sidebar-settings-item-label">Admin</span>
              </a>
            )}
            <a
              id="nav-account"
              href="/account"
              role="menuitem"
              className={`sidebar-settings-item${isAccount ? " active" : ""}`}
              aria-current={isAccount ? "page" : undefined}
              aria-label="Account"
              title="Account"
            >
              <AccountIcon />
              <span className="sidebar-settings-item-label">Account</span>
            </a>
            <a
              id="nav-tokens"
              href="/tokens"
              role="menuitem"
              className={`sidebar-settings-item${isTokens ? " active" : ""}`}
              aria-current={isTokens ? "page" : undefined}
              aria-label="Tokens"
              title="Tokens"
            >
              <KeyIcon />
              <span className="sidebar-settings-item-label">Tokens</span>
            </a>
            <div className="sidebar-settings-divider" role="separator" />
            <button
              type="button"
              id="theme-toggle"
              role="menuitem"
              className="sidebar-settings-item"
              aria-label={themeLabel}
              onClick={onCycleTheme}
            >
              <ThemeIcon />
              <span className="sidebar-settings-item-label">{themeLabel}</span>
            </button>
            {hashMode && (
              <>
                <div className="sidebar-settings-divider" role="separator" />
                <form method="post" action="/logout" className="sidebar-settings-signout-form">
                <button
                  type="submit"
                  role="menuitem"
                  className="sidebar-settings-item"
                  aria-label="Sign out"
                >
                  <ExitIcon />
                  <span className="sidebar-settings-item-label">Sign out</span>
                </button>
                </form>
              </>
            )}
          </div>
        )}
        <button
          type="button"
          id="nav-settings"
          className={`sidebar-group sidebar-action-row sidebar-settings-btn${settingsActive ? " active" : ""}`}
          aria-label="Settings"
          title="Settings"
          aria-haspopup="menu"
          aria-expanded={settingsOpen}
          onClick={() => setSettingsOpen((prev) => !prev)}
        >
          <GearIcon />
          <span className="sidebar-label-text">Settings</span>
          {showSystem && (
            <span
              id="nav-badge-system"
              className="nav-badge danger"
              hidden={badges.systemDlq <= 0}
            >
              {badges.systemDlq > 0 ? String(badges.systemDlq) : ""}
            </span>
          )}
          <span className="sidebar-settings-caret sidebar-label-text" aria-hidden="true">
            ›
          </span>
        </button>
      </div>
      <div
        className={`sidebar-resize-handle${isDragging ? " is-dragging" : ""}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        aria-valuemin={SIDEBAR_WIDTH_MIN}
        aria-valuemax={SIDEBAR_WIDTH_MAX}
        aria-valuenow={sidebarWidth}
        tabIndex={0}
        onPointerDown={onResizePointerDown}
        onDoubleClick={onResizeDoubleClick}
        onKeyDown={onResizeKeyDown}
      />
    </aside>
  );
}


