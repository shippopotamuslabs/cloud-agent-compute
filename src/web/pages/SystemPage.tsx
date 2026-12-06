import { useEffect, useRef, useState } from "react";
import { formatDuration } from "../../dashboard-format.js";
import { api } from "../api.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import type { SystemPayload } from "../types.js";

export interface SystemPageProps {
  refreshTick: number;
  onDlqCountChange: (count: number) => void;
}

export function SystemPage({ refreshTick, onDlqCountChange }: SystemPageProps) {
  const [sys, setSys] = useState<SystemPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    document.title = "CAC: System";
    const seq = ++reqSeqRef.current;
    let active = true;
    void api<SystemPayload>("/api/system")
      .then((res) => {
        if (!active || seq !== reqSeqRef.current) return;
        setSys(res);
        setLoadError(null);
        onDlqCountChange(Array.isArray(res?.dlq) ? res.dlq.length : 0);
      })
      .catch((e) => {
        if (!active || seq !== reqSeqRef.current) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [refreshTick, onDlqCountChange]);

  if (loadError && sys === null) {
    return <p className="err">{`Load failed (${loadError}). Reload to try again.`}</p>;
  }
  if (sys === null) {
    return <p className="muted">Loading...</p>;
  }

  const dlq = sys.dlq || [];
  const overviewCards: Array<[string, string]> = [];
  if (sys.version) overviewCards.push(["Version", `v${sys.version}`]);
  if (sys.broker) {
    overviewCards.push([
      "Broker",
      sys.broker === "cloudflare-queues" ? "Cloudflare Queues" : "Local SQLite",
    ]);
  }
  if (typeof sys.uptime_ms === "number") {
    overviewCards.push(["Uptime", formatDuration(sys.uptime_ms) || "0ms"]);
  }
  if (typeof sys.sse_clients === "number") {
    overviewCards.push(["Live streams", String(sys.sse_clients)]);
  }
  if (sys.counts) {
    overviewCards.push([
      "Live sessions",
      `${sys.counts.sessions_live} / ${sys.counts.sessions_total}`,
    ]);
    overviewCards.push(["Waiting sessions", String(sys.counts.sessions_waiting)]);
    overviewCards.push(["Pending approvals", String(sys.counts.environments_pending_approval)]);
  }
  overviewCards.push(["Dead letters", String(dlq.length)]);

  const hasProviders = Array.isArray(sys.providers) && sys.providers.length > 0;
  const recentWakes = sys.wakes?.recent || [];

  return (
    <section className={dlq.length ? "dlq-alert" : undefined}>
      <h2>System</h2>
      <div className="body">
        {(sys.version || sys.broker || sys.counts) && (
          <>
            <h3 className="sys-subhead">Overview</h3>
            <div className="stats-grid">
              {overviewCards.map(([label, val]) => (
                <div key={label} className="kv-card">
                  <div className="kv-label">{label}</div>
                  <div className="kv-val mono">{val}</div>
                </div>
              ))}
            </div>
          </>
        )}

        <div className={hasProviders ? "sys-columns" : undefined}>
          {hasProviders && (
            <div>
              <h3 className="sys-subhead">Compute providers</h3>
              {sys.providers!.map((p) => (
                <div key={p.name} className="call">
                  <span className="tool">{p.name}</span>
                  {"  "}
                  <span className={`badge ${p.available ? "st-running" : "st-stopped"}`}>
                    {p.available ? "available" : "unavailable"}
                  </span>
                  {p.reason && <span className="meta">{`  · ${p.reason}`}</span>}
                </div>
              ))}
            </div>
          )}

          <div>
            <h3 className="sys-subhead">Dead-letter queue</h3>
            {!dlq.length ? (
              <p className="muted">
                Dead-letter queue is empty. Every published event landed in the log.
              </p>
            ) : (
              <>
                <p className="err">
                  {`${dlq.length} dead-lettered ${
                    dlq.length === 1 ? "message" : "messages"
                  }. ${
                    dlq.length === 1 ? "This event" : "These events"
                  } failed validation and stayed out of the log.`}
                </p>
                {dlq.map((m, idx) => (
                  <div key={`${m.session_id}:${m.seq}:${idx}`} className="call">
                    <span className="tool">{m.type}</span>
                    <span className="meta">
                      {`  · session ${String(m.session_id).slice(0, 8)}… · seq ${
                        m.seq
                      } · attempts ${m.attempts} · dead-lettered `}
                      <TimeDisplay iso={m.dead_lettered_at} includeRelative />
                    </span>
                    {m.last_error && <div className="err small">{m.last_error}</div>}
                  </div>
                ))}
              </>
            )}
          </div>
        </div>

        {sys.wakes && typeof sys.wakes.total === "number" && (
          <div>
            <h3 className="sys-subhead">
              {`Wake feed (${sys.wakes.pending} pending, ${sys.wakes.total} total)`}
            </h3>
            {!recentWakes.length ? (
              <p className="muted small">No wake records yet.</p>
            ) : (
              recentWakes.map((w, idx) => (
                <div key={w.id ?? `${w.session_id}:${w.event_seq}:${idx}`} className="call">
                  <span className="tool">{w.condition}</span>
                  {"  "}
                  <span className={`badge ${w.delivered ? "st-done" : "st-waiting"}`}>
                    {w.delivered ? "delivered" : "pending"}
                  </span>
                  <span className="meta">
                    {"  · "}
                    <a
                      className="mono"
                      href={`/sessions/${encodeURIComponent(w.session_id)}`}
                      title={w.session_id}
                    >
                      {`${String(w.session_id).slice(0, 8)}…`}
                    </a>
                    {` · seq ${w.event_seq} · `}
                    <TimeDisplay iso={w.created_at} includeRelative />
                  </span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </section>
  );
}
