import { useEffect, useMemo, useRef, useState } from "react";
import { dedupeEnvironments, sortSessionsByActivity } from "../../dashboard-format.js";
import { api } from "../api.js";
import { useDashboardActions } from "../context.js";
import type { EnvironmentView, SessionSummary } from "../types.js";

interface QuickJumpItem {
  kind: "Page" | "Environment" | "Session";
  title: string;
  sub: string;
  href: string;
}

function staticPages(accountKind: "tenant" | "operator" | null): QuickJumpItem[] {
  const pages: QuickJumpItem[] = [
    { kind: "Page", title: "Sessions", sub: "/", href: "/" },
    { kind: "Page", title: "Environments", sub: "/environments", href: "/environments" },
    { kind: "Page", title: "Tokens", sub: "/tokens", href: "/tokens" },
    { kind: "Page", title: "Account", sub: "/account", href: "/account" },
  ];
  if (accountKind !== "tenant") {
    pages.push({ kind: "Page", title: "System", sub: "/system", href: "/system" });
  }
  if (accountKind === "operator") {
    pages.push({ kind: "Page", title: "Admin", sub: "/admin", href: "/admin" });
  }
  return pages;
}

export interface QuickJumpModalProps {
  open: boolean;
  onClose: () => void;
  accountKind: "tenant" | "operator" | null;
}

export function QuickJumpModal({ open, onClose, accountKind }: QuickJumpModalProps) {
  const { navigate } = useDashboardActions();
  const [query, setQuery] = useState("");
  const [selIndex, setSelIndex] = useState(0);
  const [remoteItems, setRemoteItems] = useState<QuickJumpItem[]>([]);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelIndex(0);
    setRemoteItems([]);
    setLoading(true);
    inputRef.current?.focus();

    let active = true;
    void Promise.all([
      api<SessionSummary[]>("/api/sessions"),
      api<EnvironmentView[]>("/api/environments"),
    ])
      .then(([sessionsRes, envsRes]) => {
        if (!active) return;
        const next: QuickJumpItem[] = [];
        for (const env of dedupeEnvironments(envsRes || [])) {
          next.push({
            kind: "Environment",
            title: env.name,
            sub: env.status + (env.provider ? ` · ${env.provider}` : ""),
            href: `/environments/${encodeURIComponent(env.name)}`,
          });
        }
        for (const sess of sortSessionsByActivity(sessionsRes || [])) {
          next.push({
            kind: "Session",
            title: `${sess.project || sess.session_id.slice(0, 8)} (${sess.status})`,
            sub: `${sess.environment || "default"} · ${sess.session_id.slice(0, 8)}`,
            href: `/sessions/${encodeURIComponent(sess.session_id)}`,
          });
        }
        setRemoteItems(next);
        setLoading(false);
      })
      .catch(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [open]);

  const allItems = useMemo(() => [...staticPages(accountKind), ...remoteItems], [remoteItems, accountKind]);

  const visibleItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allItems
      .filter((it) => !q || `${it.title} ${it.sub} ${it.kind}`.toLowerCase().includes(q))
      .slice(0, 20);
  }, [allItems, query]);

  const clampedIndex = visibleItems.length ? Math.min(selIndex, visibleItems.length - 1) : 0;

  if (!open) return <div id="qj-root" />;

  return (
    <div id="qj-root">
      <div
        className="qj-scrim"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div className="qj-dialog" role="dialog" aria-modal="true" aria-label="Quick jump">
          <div className="code-head">
            <strong>Quick jump</strong>
            <button type="button" className="btn-ghost btn-sm" onClick={onClose}>
              Esc
            </button>
          </div>
          <input
            ref={inputRef}
            id="qj-input"
            type="search"
            placeholder="Jump to a session, environment, or page"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                if (visibleItems.length) {
                  setSelIndex((prev) => (prev + 1) % visibleItems.length);
                }
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                if (visibleItems.length) {
                  setSelIndex((prev) => (prev - 1 + visibleItems.length) % visibleItems.length);
                }
              } else if (e.key === "Enter" && visibleItems[clampedIndex]) {
                e.preventDefault();
                const targetHref = visibleItems[clampedIndex].href;
                onClose();
                navigate(targetHref);
              }
            }}
          />
          <div className="qj-list">
            {loading && remoteItems.length === 0 && visibleItems.length === 0 && (
              <p className="muted small">Loading...</p>
            )}
            {visibleItems.length === 0 ? (
              <p className="muted small">No matches.</p>
            ) : (
              visibleItems.map((it, idx) => (
                <button
                  key={`${it.kind}:${it.href}`}
                  type="button"
                  className={`qj-item${idx === clampedIndex ? " sel" : ""}`}
                  onClick={() => {
                    onClose();
                    navigate(it.href);
                  }}
                >
                  <span>{it.title}</span>
                  <span className="muted small">
                    {it.kind}
                    {it.sub ? ` · ${it.sub}` : ""}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
