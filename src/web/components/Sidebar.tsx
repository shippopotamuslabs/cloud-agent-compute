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
}: SidebarProps) {
  const isSessions = route.page === "sessions" || route.page === "session_detail";
  const isEnvs = route.page === "environments" || route.page === "environment_detail";
  const isSys = isSystemRoute(route.page);
  const isTokens = route.page === "tokens";
  const isAccount = route.page === "account";
  const isAdmin = route.page === "admin";
  const showSystem = accountKind !== "tenant";
  const showAdmin = accountKind === "operator";

  const themeLabel =
    themePref === "dark" ? "Theme: Dark" : themePref === "light" ? "Theme: Light" : "Theme: Auto";

  const liveClass =
    liveState === "on" ? "live on" : liveState === "off" ? "live off" : "live";

  const [collapsedSections, setCollapsedSections] = useState<string[]>(() => readCollapsedSections());
  // Sections the user collapsed/expanded by hand while on their route this
  // session: that manual choice wins over route auto-expand, so the chevron
  // is never a no-op on the active route. Toggles made off-route and
  // persisted collapses from earlier sessions still auto-expand on arrival.
  const [manualSections, setManualSections] = useState<string[]>([]);

  const sectionExpanded = (id: string, belongsToRoute: boolean) =>
    manualSections.includes(id)
      ? !collapsedSections.includes(id)
      : belongsToRoute || !collapsedSections.includes(id);

  const toggleSection = (id: string, belongsToRoute: boolean) => {
    if (belongsToRoute && !manualSections.includes(id)) setManualSections((prev) => [...prev, id]);
    const expanded = sectionExpanded(id, belongsToRoute);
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

  const renderSectionToggle = (id: string, label: string, belongsToRoute: boolean) => {
    const expanded = sectionExpanded(id, belongsToRoute);
    return (
      <button
        type="button"
        className="sidebar-section-toggle"
        data-section={id}
        aria-expanded={expanded}
        aria-label={`${expanded ? "Collapse" : "Expand"} ${label} section`}
        onClick={() => toggleSection(id, belongsToRoute)}
      >
        <span className={`sidebar-section-chevron${expanded ? " is-open" : ""}`} aria-hidden="true">
          ›
        </span>
      </button>
    );
  };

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
      style={{ ["--sidebar-width" as string]: `${sidebarWidth}px` } as CSSProperties}
    >
      <div className="sidebar-head">
        <div className="sidebar-brand">
          <span className="brand">CAC</span>
          <span className="sub sidebar-label-text">Session log</span>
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
        <div
          className={`sidebar-group-item sidebar-group-item-sessions${sectionExpanded("sessions", isSessions) ? "" : " is-section-collapsed"}`}
        >
          <div className="sidebar-group-head">
            <a
              id="nav-sessions"
              href="/"
              className={`sidebar-group${isSessions ? " active" : ""}`}
              aria-label="Sessions"
              title="Sessions"
              aria-current={isSessions ? "page" : undefined}
            >
              <SidebarIcon>
                <path d="M8 6h13M8 12h13M8 18h13" />
                <circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" />
                <circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" />
                <circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" />
              </SidebarIcon>
              <span className="sidebar-label-text">Sessions</span>
              <span
                id="nav-badge-sessions"
                className="nav-badge"
                hidden={badges.sessionsWaiting <= 0}
              >
                {badges.sessionsWaiting > 0 ? String(badges.sessionsWaiting) : ""}
              </span>
            </a>
            {renderSectionToggle("sessions", "Sessions", isSessions)}
          </div>
          {sectionExpanded("sessions", isSessions) && (
            <SessionTree route={route} refreshTick={refreshTick} />
          )}
        </div>
        <div className="sidebar-group-item">
          <div className="sidebar-group-head">
            <a
              id="nav-envs"
              href="/environments"
              className={`sidebar-group${isEnvs ? " active" : ""}`}
              aria-label="Environments"
              title="Environments"
              aria-current={isEnvs ? "page" : undefined}
            >
              <SidebarIcon>
                <path d="M12 3 20 7.5v9L12 21l-8-4.5v-9L12 3Z" />
                <path d="m4 7.5 8 4.5 8-4.5M12 12v9" />
              </SidebarIcon>
              <span className="sidebar-label-text">Environments</span>
              <span
                id="nav-badge-envs"
                className="nav-badge"
                hidden={badges.envsPending <= 0}
              >
                {badges.envsPending > 0 ? String(badges.envsPending) : ""}
              </span>
            </a>
            {renderSectionToggle("environments", "Environments", isEnvs)}
          </div>
          {sectionExpanded("environments", isEnvs) && <div className="sidebar-subgroups" />}
        </div>
        {showSystem && (
          <div className="sidebar-group-item">
            <div className="sidebar-group-head">
              <a
                id="nav-system"
                href="/system"
                className={`sidebar-group${isSys ? " active" : ""}`}
                aria-label="System"
                title="System"
              >
                <SidebarIcon>
                  <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" />
                </SidebarIcon>
                <span className="sidebar-label-text">System</span>
                <span
                  id="nav-badge-system"
                  className="nav-badge danger"
                  hidden={badges.systemDlq <= 0}
                >
                  {badges.systemDlq > 0 ? String(badges.systemDlq) : ""}
                </span>
              </a>
              {renderSectionToggle("system", "System", isSys)}
            </div>
            {sectionExpanded("system", isSys) && (
              <div className="sidebar-subgroups">
              <a
                id="nav-system-overview"
                href="/system"
                className={`sidebar-subgroup${route.page === "system" ? " active" : ""}`}
                aria-current={route.page === "system" ? "page" : undefined}
              >
                <span className="sidebar-label-text">Overview</span>
              </a>
              <a
                id="nav-system-hooks"
                href="/system/hooks"
                className={`sidebar-subgroup${route.page === "system_hooks" ? " active" : ""}`}
                aria-current={route.page === "system_hooks" ? "page" : undefined}
              >
                <span className="sidebar-label-text">Hooks</span>
              </a>
              <a
                id="nav-system-storage"
                href="/system/storage"
                className={`sidebar-subgroup${route.page === "system_storage" ? " active" : ""}`}
                aria-current={route.page === "system_storage" ? "page" : undefined}
              >
                <span className="sidebar-label-text">Storage</span>
              </a>
              </div>
            )}
          </div>
        )}
        {showAdmin && (
          <div className="sidebar-group-item">
            <div className="sidebar-group-head">
              <a
                id="nav-admin"
                href="/admin"
                className={`sidebar-group${isAdmin ? " active" : ""}`}
                aria-label="Admin"
                title="Admin"
                aria-current={isAdmin ? "page" : undefined}
              >
                <SidebarIcon>
                  <path d="M12 3l7 3v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V6l7-3Z" />
                </SidebarIcon>
                <span className="sidebar-label-text">Admin</span>
              </a>
              {renderSectionToggle("admin", "Admin", isAdmin)}
            </div>
            {sectionExpanded("admin", isAdmin) && <div className="sidebar-subgroups" />}
          </div>
        )}
        <div className="sidebar-group-item">
          <div className="sidebar-group-head">
            <a
              id="nav-tokens"
              href="/tokens"
              className={`sidebar-group${isTokens ? " active" : ""}`}
              aria-label="Tokens"
              title="Tokens"
              aria-current={isTokens ? "page" : undefined}
            >
              <SidebarIcon>
                <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4" />
              </SidebarIcon>
              <span className="sidebar-label-text">Tokens</span>
            </a>
            {renderSectionToggle("tokens", "Tokens", isTokens)}
          </div>
          {sectionExpanded("tokens", isTokens) && <div className="sidebar-subgroups" />}
        </div>
        <div className="sidebar-group-item">
          <div className="sidebar-group-head">
            <a
              id="nav-account"
              href="/account"
              className={`sidebar-group${isAccount ? " active" : ""}`}
              aria-label="Account"
              title="Account"
              aria-current={isAccount ? "page" : undefined}
            >
              <SidebarIcon>
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                <circle cx="12" cy="7" r="4" />
              </SidebarIcon>
              <span className="sidebar-label-text">Account</span>
            </a>
            {renderSectionToggle("account", "Account", isAccount)}
          </div>
          {sectionExpanded("account", isAccount) && <div className="sidebar-subgroups" />}
        </div>
      </nav>
      <div className="sidebar-footer">
        <button
          type="button"
          id="qj-open"
          className="btn-ghost btn-sm sidebar-footer-btn"
          title="Quick jump (Ctrl+K)"
          aria-label="Search"
          onClick={onOpenQuickJump}
        >
          <span className="sidebar-label-text">Search</span>
          <SidebarIcon>
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.35-4.35" />
          </SidebarIcon>
        </button>
        <button
          type="button"
          id="theme-toggle"
          className="btn-ghost btn-sm sidebar-footer-btn"
          title="Switch color theme"
          aria-label={themeLabel}
          onClick={onCycleTheme}
        >
          <span className="sidebar-label-text">{themeLabel}</span>
          <SidebarIcon>
            <circle cx="12" cy="12" r="9" />
            <path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none" />
          </SidebarIcon>
        </button>
        <span className={liveClass} id="live" aria-live="polite" title={liveText}>
          <span className="live-dot" aria-hidden="true" />
          <span id="live-text">{liveText}</span>
        </span>
        {hashMode && (
          <form method="post" action="/logout" className="logout-form">
            <button
              type="submit"
              className="btn-ghost btn-sm sidebar-footer-btn"
              aria-label="Sign out"
            >
              <span className="sidebar-label-text">Sign out</span>
              <SidebarIcon>
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                <path d="m16 17 5-5-5-5M21 12H9" />
              </SidebarIcon>
            </button>
          </form>
        )}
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
