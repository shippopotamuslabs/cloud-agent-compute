import type { DashboardRoute } from "../../dashboard-format.js";
import type { LiveConnectionState, NavBadges, ThemePref } from "../types.js";

export interface HeaderProps {
  route: DashboardRoute;
  accountKind: "tenant" | "operator" | null;
  badges: NavBadges;
  themePref: ThemePref;
  onCycleTheme: () => void;
  onOpenQuickJump: () => void;
  liveState: LiveConnectionState;
  liveText: string;
  hashMode: boolean;
}

export function Header({
  route,
  accountKind,
  badges,
  themePref,
  onCycleTheme,
  onOpenQuickJump,
  liveState,
  liveText,
  hashMode,
}: HeaderProps) {
  const isSessions = route.page === "sessions" || route.page === "session_detail";
  const isEnvs = route.page === "environments" || route.page === "environment_detail";
  const isSys = route.page === "system";
  const isTokens = route.page === "tokens";
  const isAccount = route.page === "account";
  const showSystem = accountKind !== "tenant";

  const themeLabel =
    themePref === "dark" ? "Theme: Dark" : themePref === "light" ? "Theme: Light" : "Theme: Auto";

  const liveClass =
    liveState === "on" ? "live on" : liveState === "off" ? "live off" : "live";

  return (
    <header>
      <span className="brand">CAC</span>
      <span className="sub">Session log</span>
      <nav aria-label="Primary">
        <a
          id="nav-sessions"
          href="/"
          className={isSessions ? "active" : undefined}
          aria-current={isSessions ? "page" : undefined}
        >
          Sessions
          <span
            id="nav-badge-sessions"
            className="nav-badge"
            hidden={badges.sessionsWaiting <= 0}
          >
            {badges.sessionsWaiting > 0 ? String(badges.sessionsWaiting) : ""}
          </span>
        </a>
        <a
          id="nav-envs"
          href="/environments"
          className={isEnvs ? "active" : undefined}
          aria-current={isEnvs ? "page" : undefined}
        >
          Environments
          <span
            id="nav-badge-envs"
            className="nav-badge"
            hidden={badges.envsPending <= 0}
          >
            {badges.envsPending > 0 ? String(badges.envsPending) : ""}
          </span>
        </a>
        <a
          id="nav-tokens"
          href="/tokens"
          className={isTokens ? "active" : undefined}
          aria-current={isTokens ? "page" : undefined}
        >
          Tokens
        </a>
        <a
          id="nav-account"
          href="/account"
          className={isAccount ? "active" : undefined}
          aria-current={isAccount ? "page" : undefined}
        >
          Account
        </a>
        {showSystem && (
          <a
            id="nav-system"
            href="/system"
            className={isSys ? "active" : undefined}
            aria-current={isSys ? "page" : undefined}
          >
            System
            <span
              id="nav-badge-system"
              className="nav-badge danger"
              hidden={badges.systemDlq <= 0}
            >
              {badges.systemDlq > 0 ? String(badges.systemDlq) : ""}
            </span>
          </a>
        )}
      </nav>
      <div className="header-right">
        <button
          type="button"
          id="qj-open"
          className="btn-ghost btn-sm"
          title="Quick jump (Ctrl+K)"
          onClick={onOpenQuickJump}
        >
          Search
        </button>
        <button
          type="button"
          id="theme-toggle"
          className="btn-ghost btn-sm"
          title="Switch color theme"
          onClick={onCycleTheme}
        >
          {themeLabel}
        </button>
        <span className={liveClass} id="live" aria-live="polite">
          <span className="live-dot" aria-hidden="true" />
          <span id="live-text">{liveText}</span>
        </span>
        {hashMode && (
          <form method="post" action="/logout" className="logout-form">
            <button type="submit" className="btn-ghost btn-sm">
              Sign out
            </button>
          </form>
        )}
      </div>
    </header>
  );
}

export function BottomNav({
  route,
  accountKind,
}: {
  route: DashboardRoute;
  accountKind: "tenant" | "operator" | null;
}) {
  const isSessions = route.page === "sessions" || route.page === "session_detail";
  const isEnvs = route.page === "environments" || route.page === "environment_detail";
  const isSys = route.page === "system";
  const isTokens = route.page === "tokens";
  const isAccount = route.page === "account";
  const showSystem = accountKind !== "tenant";

  return (
    <nav className="bottom-nav" aria-label="Mobile navigation">
      <a
        id="mnav-sessions"
        href="/"
        className={isSessions ? "active" : undefined}
        aria-current={isSessions ? "page" : undefined}
      >
        Sessions
      </a>
      <a
        id="mnav-envs"
        href="/environments"
        className={isEnvs ? "active" : undefined}
        aria-current={isEnvs ? "page" : undefined}
      >
        Environments
      </a>
      <a
        id="mnav-tokens"
        href="/tokens"
        className={isTokens ? "active" : undefined}
        aria-current={isTokens ? "page" : undefined}
      >
        Tokens
      </a>
      <a
        id="mnav-account"
        href="/account"
        className={isAccount ? "active" : undefined}
        aria-current={isAccount ? "page" : undefined}
      >
        Account
      </a>
      {showSystem && (
        <a
          id="mnav-system"
          href="/system"
          className={isSys ? "active" : undefined}
          aria-current={isSys ? "page" : undefined}
        >
          System
        </a>
      )}
    </nav>
  );
}
