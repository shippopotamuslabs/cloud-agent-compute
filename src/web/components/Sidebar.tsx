import type { ReactNode } from "react";
import type { DashboardRoute } from "../../dashboard-format.js";
import type { LiveConnectionState, NavBadges, ThemePref } from "../types.js";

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
}: SidebarProps) {
  const isSessions = route.page === "sessions" || route.page === "session_detail";
  const isEnvs = route.page === "environments" || route.page === "environment_detail";
  const isSys =
    route.page === "system" || route.page === "system_hooks" || route.page === "system_storage";
  const isTokens = route.page === "tokens";
  const isAccount = route.page === "account";
  const isAdmin = route.page === "admin";
  const showSystem = accountKind !== "tenant";
  const showAdmin = accountKind === "operator";

  const themeLabel =
    themePref === "dark" ? "Theme: Dark" : themePref === "light" ? "Theme: Light" : "Theme: Auto";

  const liveClass =
    liveState === "on" ? "live on" : liveState === "off" ? "live off" : "live";

  return (
    <aside
      className="sidebar"
      data-collapsed={collapsed ? "true" : "false"}
      aria-label="Sidebar"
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
        <div className="sidebar-group-item">
          <a
            id="nav-sessions"
            href="/"
            className={`sidebar-group${isSessions ? " active" : ""}`}
            aria-current={isSessions ? "page" : undefined}
            aria-label="Sessions"
            title="Sessions"
          >
            <span className="sidebar-label-text">Sessions</span>
            <SidebarIcon>
              <path d="M8 6h13M8 12h13M8 18h13" />
              <circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" />
              <circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" />
              <circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" />
            </SidebarIcon>
            <span
              id="nav-badge-sessions"
              className="nav-badge"
              hidden={badges.sessionsWaiting <= 0}
            >
              {badges.sessionsWaiting > 0 ? String(badges.sessionsWaiting) : ""}
            </span>
          </a>
          <div className="sidebar-subgroups" />
        </div>
        <div className="sidebar-group-item">
          <a
            id="nav-envs"
            href="/environments"
            className={`sidebar-group${isEnvs ? " active" : ""}`}
            aria-current={isEnvs ? "page" : undefined}
            aria-label="Environments"
            title="Environments"
          >
            <span className="sidebar-label-text">Environments</span>
            <SidebarIcon>
              <path d="M12 3 20 7.5v9L12 21l-8-4.5v-9L12 3Z" />
              <path d="m4 7.5 8 4.5 8-4.5M12 12v9" />
            </SidebarIcon>
            <span
              id="nav-badge-envs"
              className="nav-badge"
              hidden={badges.envsPending <= 0}
            >
              {badges.envsPending > 0 ? String(badges.envsPending) : ""}
            </span>
          </a>
          <div className="sidebar-subgroups" />
        </div>
        {showSystem && (
          <div className="sidebar-group-item">
            <a
              id="nav-system"
              href="/system"
              className={`sidebar-group${isSys ? " active" : ""}`}
              aria-label="System"
              title="System"
            >
              <span className="sidebar-label-text">System</span>
              <SidebarIcon>
                <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" />
              </SidebarIcon>
              <span
                id="nav-badge-system"
                className="nav-badge danger"
                hidden={badges.systemDlq <= 0}
              >
                {badges.systemDlq > 0 ? String(badges.systemDlq) : ""}
              </span>
            </a>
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
          </div>
        )}
        {showAdmin && (
          <div className="sidebar-group-item">
            <a
              id="nav-admin"
              href="/admin"
              className={`sidebar-group${isAdmin ? " active" : ""}`}
              aria-current={isAdmin ? "page" : undefined}
              aria-label="Admin"
              title="Admin"
            >
              <span className="sidebar-label-text">Admin</span>
              <SidebarIcon>
                <path d="M12 3l7 3v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V6l7-3Z" />
              </SidebarIcon>
            </a>
            <div className="sidebar-subgroups" />
          </div>
        )}
        <div className="sidebar-group-item">
          <a
            id="nav-tokens"
            href="/tokens"
            className={`sidebar-group${isTokens ? " active" : ""}`}
            aria-current={isTokens ? "page" : undefined}
            aria-label="Tokens"
            title="Tokens"
          >
            <span className="sidebar-label-text">Tokens</span>
            <SidebarIcon>
              <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4" />
            </SidebarIcon>
          </a>
          <div className="sidebar-subgroups" />
        </div>
        <div className="sidebar-group-item">
          <a
            id="nav-account"
            href="/account"
            className={`sidebar-group${isAccount ? " active" : ""}`}
            aria-current={isAccount ? "page" : undefined}
            aria-label="Account"
            title="Account"
          >
            <span className="sidebar-label-text">Account</span>
            <SidebarIcon>
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
              <circle cx="12" cy="7" r="4" />
            </SidebarIcon>
          </a>
          <div className="sidebar-subgroups" />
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
    </aside>
  );
}
