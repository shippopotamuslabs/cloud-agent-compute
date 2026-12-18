import { useEffect, useMemo, useRef, useState } from "react";
import {
  formatRelativeTime,
  groupSessionsForTree,
  isZombieSession,
  sessionDisplayName,
  type DashboardRoute,
  type SessionTreeGroupBy,
} from "../../dashboard-format.js";
import { api } from "../api.js";
import type { SessionSummary } from "../types.js";

const GROUPBY_OPTIONS: readonly { id: SessionTreeGroupBy; label: string }[] = [
  { id: "project", label: "Project" },
  { id: "environment", label: "Environment" },
  { id: "status", label: "Status" },
  { id: "none", label: "None" },
];

function readGroupBy(): SessionTreeGroupBy {
  try {
    if (typeof localStorage !== "undefined") {
      const v = localStorage.getItem("cac_sidebar_groupby");
      if (v === "project" || v === "environment" || v === "status" || v === "none") return v;
    }
  } catch {
    // ignore storage errors
  }
  return "project";
}

function readShowArchived(): boolean {
  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem("cac_sidebar_tree_archived") === "1";
    }
  } catch {
    // ignore storage errors
  }
  return false;
}

function readCollapsedKeys(): string[] {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem("cac_sidebar_tree_collapsed");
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

function writeStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    // ignore storage errors
  }
}

export interface SessionTreeProps {
  route: DashboardRoute;
  refreshTick: number;
  zombieStaleMs?: number;
}

const SKEL_FOLDERS: readonly { label: number; rows: readonly number[] }[] = [
  { label: 118, rows: [76, 64, 84] },
  { label: 96, rows: [72, 88] },
  { label: 132, rows: [80, 68, 76] },
  { label: 104, rows: [70, 92, 66] },
  { label: 124, rows: [84, 72] },
];

export function SessionTree({ route, refreshTick, zombieStaleMs }: SessionTreeProps) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [groupBy, setGroupBy] = useState<SessionTreeGroupBy>(() => readGroupBy());
  const [showArchived, setShowArchived] = useState<boolean>(() => readShowArchived());
  const [collapsedKeys, setCollapsedKeys] = useState<string[]>(() => readCollapsedKeys());
  const [menuOpen, setMenuOpen] = useState(false);
  const pickerWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void api<SessionSummary[]>("/api/sessions")
      .then((res) => {
        if (active) {
          setSessions(
            Array.isArray(res)
              ? res.filter(
                  (s) =>
                    Boolean(s) &&
                    typeof s.session_id === "string" &&
                    s.session_id.length > 0,
                )
              : [],
          );
          setLoading(false);
        }
      })
      .catch(() => {
        if (active) {
          setSessions([]);
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [refreshTick]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      const wrap = pickerWrapRef.current;
      if (wrap && e.target instanceof Node && !wrap.contains(e.target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const currentGroupByLabel =
    GROUPBY_OPTIONS.find((o) => o.id === groupBy)?.label ?? "Project";
  const nowMs = useMemo(() => Date.now(), [sessions]);
  const groups = useMemo(
    () => groupSessionsForTree(sessions, groupBy, { showArchived, now: nowMs }),
    [sessions, groupBy, showArchived, nowMs],
  );
  const collapsedSet = useMemo(() => new Set(collapsedKeys), [collapsedKeys]);

  const showSkeleton = loading && sessions.length === 0;
  if (sessions.length === 0 && !loading) return null;

  const selectGroupBy = (next: SessionTreeGroupBy) => {
    setGroupBy(next);
    writeStorage("cac_sidebar_groupby", next);
    setMenuOpen(false);
  };

  const toggleArchived = () => {
    setShowArchived((prev) => {
      const next = !prev;
      writeStorage("cac_sidebar_tree_archived", next ? "1" : "0");
      return next;
    });
  };

  const toggleFolder = (folderKey: string) => {
    setCollapsedKeys((prev) => {
      const next = prev.includes(folderKey)
        ? prev.filter((k) => k !== folderKey)
        : [...prev, folderKey];
      writeStorage("cac_sidebar_tree_collapsed", JSON.stringify(next));
      return next;
    });
  };

  const renderRow = (sess: SessionSummary) => {
    const zombie = isZombieSession(sess, nowMs, zombieStaleMs);
    const isActive =
      route.page === "session_detail" && route.sessionId === sess.session_id;
    const label = sessionDisplayName(sess);
    const tooltipBase = zombie ? `${sess.status}: No live VM` : sess.status;
    const tooltip = sess.title ? `${tooltipBase} (${sess.session_id})` : tooltipBase;
    const relativeTime = formatRelativeTime(sess.last_activity_at || sess.created_at, nowMs);
    return (
      <a
        key={sess.session_id}
        className={`sidebar-tree-row${isActive ? " is-active" : ""}`}
        href={`/sessions/${encodeURIComponent(sess.session_id)}`}
        title={tooltip}
        aria-current={isActive ? "page" : undefined}
      >
        <span
          className={`sidebar-tree-dot st-${sess.status}${zombie ? " is-zombie" : ""}`}
          aria-hidden="true"
        />
        <span className="mono sidebar-tree-id">{label}</span>
        {zombie && <span className="sidebar-tree-zombie">No live VM</span>}
        {relativeTime && <span className="sidebar-tree-time">{relativeTime}</span>}
      </a>
    );
  };

  return (
    <div className="sidebar-tree" data-groupby={groupBy}>
      <div className="sidebar-tree-picker-wrap" ref={pickerWrapRef}>
        <button
          type="button"
          className="sidebar-tree-picker"
          title="Group sessions"
          aria-label="Group sessions"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((prev) => !prev)}
        >
          <span className="sidebar-tree-picker-label">Grouped By: {currentGroupByLabel}</span>
          <svg
            className="sidebar-tree-picker-icon"
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.8}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" />
          </svg>
        </button>
        {menuOpen && (
          <div className="sidebar-tree-menu" role="menu" aria-label="Group sessions by">
            {GROUPBY_OPTIONS.map((o) => {
              const active = o.id === groupBy;
              return (
                <button
                  key={o.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={`sidebar-tree-menu-item${active ? " is-active" : ""}`}
                  onClick={() => selectGroupBy(o.id)}
                >
                  <span className="sidebar-tree-menu-check" aria-hidden="true">
                    {active ? "✓" : ""}
                  </span>
                  {o.label}
                </button>
              );
            })}
            <label className="sidebar-tree-menu-item">
              <input
                type="checkbox"
                checked={showArchived}
                onChange={toggleArchived}
              />
              Archived
            </label>
          </div>
        )}
      </div>
      <div className="sidebar-tree-scroll" aria-busy={showSkeleton || undefined}>
        {showSkeleton ? (
          <div className="sidebar-tree-skel" aria-hidden="true">
            {SKEL_FOLDERS.map((folder, fi) => (
              <div key={fi} className="sidebar-tree-skel-folder">
                <div className="sidebar-tree-skel-head">
                  <span className="sidebar-tree-skel-bar sidebar-tree-skel-chevron" />
                  <span
                    className="sidebar-tree-skel-bar sidebar-tree-skel-label"
                    style={{ width: folder.label }}
                  />
                  <span className="sidebar-tree-skel-bar sidebar-tree-skel-count" />
                </div>
                {folder.rows.map((width, ri) => (
                  <div key={ri} className="sidebar-tree-skel-row">
                    <span className="sidebar-tree-skel-bar sidebar-tree-skel-dot" />
                    <span
                      className="sidebar-tree-skel-bar sidebar-tree-skel-id"
                      style={{ width }}
                    />
                    <span className="sidebar-tree-skel-bar sidebar-tree-skel-time" />
                  </div>
                ))}
              </div>
            ))}
          </div>
        ) : groupBy === "none"
          ? groups.flatMap((g) => g.sessions.map(renderRow))
          : groups.map((g) => {
              const folderKey = `${groupBy}:${g.key}`;
              const expanded = !collapsedSet.has(folderKey);
              return (
                <div key={folderKey} className="sidebar-tree-folder-wrap">
                  <button
                    type="button"
                    className="sidebar-tree-folder"
                    aria-expanded={expanded}
                    onClick={() => toggleFolder(folderKey)}
                  >
                    <span
                      className={`sidebar-tree-chevron${expanded ? " is-open" : ""}`}
                      aria-hidden="true"
                    >
                      ›
                    </span>
                    <span className="sidebar-tree-folder-label" title={g.label}>
                      {g.label}
                    </span>
                    <span className="sidebar-tree-count">{g.sessions.length}</span>
                  </button>
                  {expanded && g.sessions.map(renderRow)}
                </div>
              );
            })}
      </div>
    </div>
  );
}
