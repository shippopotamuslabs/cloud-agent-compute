import { formatDuration } from "../../dashboard-format.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import type { SystemSpriteQuota } from "../types.js";
import { SystemLoading, useSystemPayload } from "./system-shared.js";

function SpriteQuotaPanel({ quota }: { quota: SystemSpriteQuota | undefined }) {
  return (
    <section className="system-panel">
      <h2>Sprites</h2>
      <div className="body">
        {!quota ? (
          <p className="muted">Sprite quota is unavailable until the daemon updates.</p>
        ) : (
          <>
            <div className="kv-label">Sprites in use</div>
            <div className="system-quota-big">{`${quota.in_use} of ${quota.limit}`}</div>
            {quota.in_use >= quota.limit ? (
              <p className="err">
                Quota full. New environments and sessions will fail until a sprite finishes or is
                reaped (Sessions page).
              </p>
            ) : quota.limit > 1 && quota.in_use === quota.limit - 1 ? (
              <p className="muted">One sprite slot remains open.</p>
            ) : null}
            {!quota.holders.length ? (
              <p className="muted small">No sprites are in use right now.</p>
            ) : (
              quota.holders.map((holder, idx) => (
                <div key={`${holder.name}:${idx}`} className="call">
                  <span className="tool mono">{holder.name}</span>
                  {holder.session_id ? (
                    <span className="meta">
                      {"  · session "}
                      <a
                        className="mono"
                        href={`/sessions/${encodeURIComponent(holder.session_id)}`}
                        title={holder.session_id}
                      >
                        {`${holder.session_id.slice(0, 8)}…`}
                      </a>
                    </span>
                  ) : null}
                </div>
              ))
            )}
          </>
        )}
      </div>
    </section>
  );
}

export interface SystemOverviewPageProps {
  refreshTick: number;
  onDlqCountChange: (count: number) => void;
}

export function SystemOverviewPage({ refreshTick, onDlqCountChange }: SystemOverviewPageProps) {
  const load = useSystemPayload("CAC: System overview", refreshTick, (res) => {
    onDlqCountChange(Array.isArray(res?.dlq) ? res.dlq.length : 0);
  });
  const { sys } = load;
  if (sys === null) return <SystemLoading {...load} />;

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
  const showCards = Boolean(sys.version || sys.broker || sys.counts);

  return (
    <>
      <section className="system-panel">
        <h2>System overview</h2>
        <div className="body">
          {showCards && (
            <div className="stats-grid">
              {overviewCards.map(([label, val]) => (
                <div key={label} className="kv-card">
                  <div className="kv-label">{label}</div>
                  <div className="kv-val mono">{val}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      <SpriteQuotaPanel quota={sys.sprites_quota} />

      {hasProviders && (
        <section className="system-panel">
          <h2>Compute providers</h2>
          <div className="body">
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
        </section>
      )}

      <section className={`system-panel${dlq.length ? " dlq-alert" : ""}`}>
        <h2>Dead-letter queue</h2>
        <div className="body">
          {!dlq.length ? (
            <p className="muted">
              Dead-letter queue is empty. Every published event landed in the log.
            </p>
          ) : (
            <>
              <p className="err">
                {`${dlq.length} dead-lettered ${dlq.length === 1 ? "message" : "messages"}. ${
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
      </section>
    </>
  );
}
