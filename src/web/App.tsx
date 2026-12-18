import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isSystemRoute, resolveDashboardRoute } from "../dashboard-format.js";
import { BottomNav } from "./components/Header.js";
import { Sidebar } from "./components/Sidebar.js";
import { QuickJumpModal } from "./components/QuickJumpModal.js";
import { ToastHost } from "./components/ToastHost.js";
import { api } from "./api.js";
import { DashboardActionsContext, NowProvider } from "./context.js";
import { AccountPage } from "./pages/AccountPage.js";
import { AdminPage } from "./pages/AdminPage.js";
import { EnvironmentDetailPage } from "./pages/EnvironmentDetailPage.js";
import { EnvironmentsPage } from "./pages/EnvironmentsPage.js";
import { SessionDetailPage } from "./pages/SessionDetailPage.js";
import { SessionsPage } from "./pages/SessionsPage.js";
import { SystemHooksPage } from "./pages/SystemHooksPage.js";
import { SystemOverviewPage } from "./pages/SystemOverviewPage.js";
import { SystemStoragePage } from "./pages/SystemStoragePage.js";
import { TokensPage } from "./pages/TokensPage.js";
import type {
  AccountInfo,
  LiveConnectionState,
  NavBadges,
  ThemePref,
  ToastItem,
  ToastTone,
  ToolCallFilterState,
} from "./types.js";

function readThemePref(): ThemePref {
  try {
    if (typeof localStorage !== "undefined") {
      const v = localStorage.getItem("cac_theme");
      if (v === "dark" || v === "light" || v === "auto") return v;
    }
  } catch {
    // ignore storage errors
  }
  return "auto";
}

function readSidebarCollapsed(): boolean {
  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem("cac_sidebar_collapsed") === "1";
    }
  } catch {
    // ignore storage errors
  }
  return false;
}

function applyThemeToRoot(mode: ThemePref): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (!root) return;
  if (mode === "dark" || mode === "light") {
    root.setAttribute("data-theme", mode);
  } else {
    root.removeAttribute("data-theme");
  }
}

export interface AppProps {
  hashMode?: boolean;
}

export function App({ hashMode = false }: AppProps) {
  const [urlState, setUrlState] = useState<{ pathname: string; search: string }>(() => ({
    pathname: typeof location !== "undefined" ? location.pathname || "/" : "/",
    search: typeof location !== "undefined" && typeof location.search === "string" ? location.search : "",
  }));
  const [refreshTick, setRefreshTick] = useState(0);
  const [detailRefreshTick, setDetailRefreshTick] = useState(0);
  const [themePref, setThemePref] = useState<ThemePref>(() => readThemePref());
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() =>
    readSidebarCollapsed(),
  );
  const [liveState, setLiveState] = useState<LiveConnectionState>("connecting");
  const [liveText, setLiveText] = useState("Connecting...");
  const [quickJumpOpen, setQuickJumpOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [badges, setBadges] = useState<NavBadges>({
    sessionsWaiting: 0,
    envsPending: 0,
    systemDlq: 0,
  });
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [accountResolved, setAccountResolved] = useState(false);
  // Server-resolved zombie threshold (ENC-999) from /api/system; undefined
  // (tenant principals, failed fetch) falls back to the 24h mirror constant.
  const [zombieStaleMs, setZombieStaleMs] = useState<number | undefined>(undefined);

  const toastSeqRef = useRef(0);
  const toastTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const draftNotesRef = useRef<Map<string, string>>(new Map());
  const toolFilterRef = useRef<Map<string, ToolCallFilterState>>(new Map());

  const route = useMemo(
    () => resolveDashboardRoute(urlState.pathname) || { page: "sessions" as const, sessionId: null },
    [urlState.pathname],
  );
  const routedSessionIdRef = useRef<string | null>(null);
  routedSessionIdRef.current = route.sessionId ?? null;

  useEffect(() => {
    applyThemeToRoot(themePref);
  }, [themePref]);

  // Account fetch once at app level (ENC-804): drives the operator/tenant
  // split (nav, DLQ badge surface, and the /system route gate). A failed
  // fetch leaves the operator defaults in place; the server still gates
  // /api/system per principal.
  useEffect(() => {
    let active = true;
    void api<AccountInfo>("/api/account")
      .then((res) => {
        if (!active) return;
        setAccount(res);
        setAccountResolved(true);
      })
      .catch(() => {
        if (!active) return;
        setAccountResolved(true);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    // /api/system is operator-only: tenants keep the mirror-constant fallback
    // and never poll it (the server also 404s the surface for them).
    if (account?.kind !== "operator") return;
    let active = true;
    void api<{ zombie_stale_ms?: number }>("/api/system")
      .then((res) => {
        if (!active) return;
        if (typeof res.zombie_stale_ms === "number" && res.zombie_stale_ms > 0) {
          setZombieStaleMs(res.zombie_stale_ms);
        }
      })
      .catch(() => {
        // Operator-only surface: tenants and failures keep the fallback.
      });
    return () => {
      active = false;
    };
  }, [account?.kind]);

  const cycleTheme = useCallback(() => {
    setThemePref((prev) => {
      const next: ThemePref = prev === "auto" ? "dark" : prev === "dark" ? "light" : "auto";
      try {
        if (typeof localStorage !== "undefined") localStorage.setItem("cac_theme", next);
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem("cac_sidebar_collapsed", next ? "1" : "0");
        }
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const showToast = useCallback((message: string, tone: ToastTone = "info") => {
    const id = ++toastSeqRef.current;
    setToasts((prev) => [...prev, { id, message, tone }]);
    const timer = setTimeout(() => {
      toastTimersRef.current.delete(timer);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3600);
    toastTimersRef.current.add(timer);
  }, []);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
    };
  }, []);

  const triggerRefresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
    setDetailRefreshTick((t) => t + 1);
  }, []);

  const navigate = useCallback((href: string) => {
    const qIdx = href.indexOf("?");
    const targetPath = qIdx === -1 ? href : href.slice(0, qIdx);
    const targetSearch = qIdx === -1 ? "" : href.slice(qIdx);
    setUrlState((cur) => {
      if (targetPath === cur.pathname && targetSearch === cur.search) return cur;
      if (typeof history !== "undefined" && typeof history.pushState === "function") {
        history.pushState(null, "", href);
      }
      return { pathname: targetPath, search: targetSearch };
    });
  }, []);

  useEffect(() => {
    const onPopState = () => {
      setUrlState({
        pathname: location.pathname || "/",
        search: typeof location.search === "string" ? location.search : "",
      });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && String(e.key || "").toLowerCase() === "k") {
        e.preventDefault();
        setQuickJumpOpen((prev) => !prev);
        return;
      }
      if (e.key === "Escape") {
        setQuickJumpOpen((prev) => {
          if (prev) e.preventDefault();
          return false;
        });
        return;
      }
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ? target.tagName.toUpperCase() : "";
      if (
        e.key === "/" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        tag !== "INPUT" &&
        tag !== "TEXTAREA" &&
        tag !== "SELECT"
      ) {
        e.preventDefault();
        setQuickJumpOpen(true);
      }
    };

    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
        return;
      }
      if (typeof history === "undefined" || typeof history.pushState !== "function") return;
      let node = e.target as HTMLElement | null;
      while (node && node.tagName !== "A") {
        node = node.parentElement;
      }
      if (!node || typeof node.getAttribute !== "function") return;
      const href = node.getAttribute("href");
      if (
        !href ||
        href.startsWith("#") ||
        (node as HTMLAnchorElement).target ||
        node.hasAttribute("download")
      ) {
        return;
      }
      let targetUrl: URL;
      try {
        targetUrl = new URL(href, location.href || "http://localhost");
      } catch {
        return;
      }
      if (location.origin && targetUrl.origin !== location.origin) return;
      if (!resolveDashboardRoute(targetUrl.pathname)) return;
      e.preventDefault();
      navigate(targetUrl.pathname + (targetUrl.search || ""));
    };

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("click", onClick);
    };
  }, [navigate]);

  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const es = new EventSource("/api/events");
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    es.onopen = () => {
      setLiveState("on");
      setLiveText("Live");
    };
    es.onerror = () => {
      setLiveState("off");
      setLiveText(
        typeof EventSource !== "undefined" && es.readyState === EventSource.CONNECTING
          ? "Reconnecting..."
          : "Disconnected",
      );
    };
    let pendingSessionId: string | null = null;
    es.onmessage = (e: MessageEvent) => {
      if (refreshTimer) return;
      let parsedSessionId: string | null = null;
      try {
        const parsed: unknown = JSON.parse(String(e.data ?? ""));
        if (parsed && typeof parsed === "object") {
          const sid = (parsed as Record<string, unknown>).session_id;
          if (typeof sid === "string" && sid) parsedSessionId = sid;
        }
      } catch {
        parsedSessionId = null;
      }
      pendingSessionId = parsedSessionId;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        const sid = pendingSessionId;
        pendingSessionId = null;
        setRefreshTick((t) => t + 1);
        if (sid && sid === routedSessionIdRef.current) {
          setDetailRefreshTick((t) => t + 1);
        }
      }, 150);
    };
    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      if (typeof es.close === "function") es.close();
    };
  }, []);

  const handleWaitingCount = useCallback((count: number) => {
    setBadges((prev) => (prev.sessionsWaiting === count ? prev : { ...prev, sessionsWaiting: count }));
  }, []);

  const handlePendingCount = useCallback((count: number) => {
    setBadges((prev) => (prev.envsPending === count ? prev : { ...prev, envsPending: count }));
  }, []);

  const handleDlqCount = useCallback((count: number) => {
    setBadges((prev) => (prev.systemDlq === count ? prev : { ...prev, systemDlq: count }));
  }, []);

  const actions = useMemo(
    () => ({ navigate, showToast, triggerRefresh }),
    [navigate, showToast, triggerRefresh],
  );

  const isSystem = isSystemRoute(route.page);

  return (
    <DashboardActionsContext.Provider value={actions}>
      <NowProvider>
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        <Sidebar
          route={route}
          accountKind={account?.kind ?? null}
          badges={badges}
          themePref={themePref}
          onCycleTheme={cycleTheme}
          onOpenQuickJump={() => setQuickJumpOpen(true)}
          liveState={liveState}
          liveText={liveText}
          hashMode={hashMode}
          collapsed={sidebarCollapsed}
          onToggleCollapsed={toggleSidebarCollapsed}
          refreshTick={refreshTick}
          zombieStaleMs={zombieStaleMs}
        />
        <div className="main-column">
        <main id="main" tabIndex={-1}>
          {route.page === "session_detail" && route.sessionId ? (
            <SessionDetailPage
              sessionId={route.sessionId}
              refreshTick={detailRefreshTick}
              urlSearch={urlState.search}
              zombieStaleMs={zombieStaleMs}
              draftNotesMap={draftNotesRef.current}
              toolFilterMap={toolFilterRef.current}
            />
          ) : route.page === "environment_detail" && route.envName ? (
            <EnvironmentDetailPage envName={route.envName} refreshTick={refreshTick} />
          ) : route.page === "environments" ? (
            <EnvironmentsPage
              refreshTick={refreshTick}
              onPendingCountChange={handlePendingCount}
            />
          ) : route.page === "admin" && account?.kind === "operator" ? (
            <AdminPage />
          ) : route.page === "admin" ? (
            <p className="muted">Not found.</p>
          ) : isSystem && account?.kind === "tenant" ? (
            <AccountPage account={account} accountResolved={accountResolved} />
          ) : isSystem && !accountResolved ? (
            <p className="muted">Loading...</p>
          ) : route.page === "system" ? (
            <SystemOverviewPage refreshTick={refreshTick} onDlqCountChange={handleDlqCount} />
          ) : route.page === "system_hooks" ? (
            <SystemHooksPage refreshTick={refreshTick} />
          ) : route.page === "system_storage" ? (
            <SystemStoragePage refreshTick={refreshTick} />
          ) : route.page === "account" ? (
            <AccountPage account={account} accountResolved={accountResolved} />
          ) : route.page === "tokens" ? (
            <TokensPage refreshTick={refreshTick} />
          ) : (
            <SessionsPage
              urlSearch={urlState.search}
              refreshTick={refreshTick}
              onWaitingCountChange={handleWaitingCount}
              zombieStaleMs={zombieStaleMs}
            />
          )}
        </main>
        </div>
        <BottomNav route={route} accountKind={account?.kind ?? null} />
        <ToastHost toasts={toasts} />
        <QuickJumpModal
          open={quickJumpOpen}
          onClose={() => setQuickJumpOpen(false)}
          accountKind={account?.kind ?? null}
        />
      </NowProvider>
    </DashboardActionsContext.Provider>
  );
}
