import type { DashboardRoute } from "../../dashboard-format.js";

export function BottomNav({
  route,
  accountKind,
}: {
  route: DashboardRoute;
  accountKind: "tenant" | "operator" | null;
}) {
  const isSessions = route.page === "sessions" || route.page === "session_detail";
  const isEnvs = route.page === "environments" || route.page === "environment_detail";
  const isSys =
    route.page === "system" || route.page === "system_hooks" || route.page === "system_storage";
  const isTokens = route.page === "tokens";
  const isAccount = route.page === "account";
  const isAdmin = route.page === "admin";
  const showSystem = accountKind !== "tenant";
  const showAdmin = accountKind === "operator";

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
      {showAdmin && (
        <a
          id="mnav-admin"
          href="/admin"
          className={isAdmin ? "active" : undefined}
          aria-current={isAdmin ? "page" : undefined}
        >
          Admin
        </a>
      )}
    </nav>
  );
}
