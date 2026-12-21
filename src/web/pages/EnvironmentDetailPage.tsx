import { useEffect, useMemo, useRef, useState } from "react";
import {
  environmentDisplayName,
  environmentPublishLabel,
  formatDuration,
  isCuratedDefaultEnvironment,
  shortId,
  sortSessionsByActivity,
} from "../../dashboard-format.js";
import { api } from "../api.js";
import { CopyButton } from "../components/CopyButton.js";
import { IdWithCopy } from "../components/IdWithCopy.js";
import {
  EnvManagementControls,
  EnvPublishStepper,
  EnvScripts,
  EnvStatusBanners,
  EnvVaultBindings,
  shortSha,
} from "../components/EnvCardParts.js";
import { InlineConfirm } from "../components/InlineConfirm.js";
import { CuratedBadge, StatusBadge } from "../components/StatusBadge.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import { useDashboardActions } from "../context.js";
import type { EnvironmentView, SessionSummary } from "../types.js";

export interface EnvironmentDetailPageProps {
  envName: string;
  refreshTick: number;
}

export function EnvironmentDetailPage({ envName, refreshTick }: EnvironmentDetailPageProps) {
  const { showToast, triggerRefresh } = useDashboardActions();
  const [env, setEnv] = useState<EnvironmentView | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [openRevs, setOpenRevs] = useState<Record<number, boolean>>({});
  const reqSeqRef = useRef(0);

  useEffect(() => {
    setEnv(null);
    setLoadError(null);
    setConfirmArchive(false);
    setOpenRevs({});
  }, [envName]);

  useEffect(() => {
    const seq = ++reqSeqRef.current;
    let active = true;
    void Promise.all([
      api<EnvironmentView>(`/api/environments/${encodeURIComponent(envName)}`),
      api<SessionSummary[]>("/api/sessions"),
    ])
      .then(([envRes, sessionsRes]) => {
        if (!active || seq !== reqSeqRef.current) return;
        document.title = `CAC: ${envRes.name}`;
        setEnv(envRes);
        setSessions(sessionsRes || []);
        setLoadError(null);
      })
      .catch((e) => {
        if (!active || seq !== reqSeqRef.current) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [envName, refreshTick]);

  const history = useMemo(
    () => (env && Array.isArray(env.script_history) ? [...env.script_history].reverse() : []),
    [env],
  );
  const envSessions = useMemo(
    () => sortSessionsByActivity(sessions.filter((x) => x.environment === env?.name)),
    [sessions, env?.name],
  );

  if (loadError && !env) {
    return <p className="err">{`Load failed (${loadError}). Reload to try again.`}</p>;
  }
  if (!env) {
    return <p className="muted">Loading...</p>;
  }

  // ENC-1137: standalone value cell carries the label's own casing.
  const publishLabel = environmentPublishLabel(env);
  const publishDisplay = publishLabel.charAt(0).toUpperCase() + publishLabel.slice(1);

  return (
    <>
      <div className="env-detail-topbar">
        <a className="env-back-link" href="/environments">
          ← All environments
        </a>
      </div>
      <div className="detail-head env-detail-head">
        <span className="tool">{environmentDisplayName(env)}</span>
        <StatusBadge status={env.status} />
        {isCuratedDefaultEnvironment(env) && <CuratedBadge />}
        {env.archived && <span className="tag tag-archived">Archived</span>}
        {env.provider && (
          <span className="env-detail-field">
            <span className="kv-label">Provider</span>
            <span className="env-detail-field-val">{env.provider}</span>
          </span>
        )}
      </div>

      <section className="env-detail-section">
        <h2>Environment summary</h2>
        <div className="body">
          <div className="kv-grid">
            <div className="kv-card">
              <div className="kv-label">Provider</div>
              <div className="kv-val">{env.provider || "-"}</div>
            </div>
            <div className="kv-card">
              <div className="kv-label">Published version</div>
              <div className="kv-val">{publishDisplay}</div>
            </div>
            {env.published_strategy && (
              <div className="kv-card">
                <div className="kv-label">Strategy</div>
                <div className="kv-val">{env.published_strategy}</div>
              </div>
            )}
            {typeof env.published_verification_duration_ms === "number" && (
              <div className="kv-card">
                <div className="kv-label">Verification time</div>
                <div className="kv-val">
                  {formatDuration(env.published_verification_duration_ms) || "-"}
                </div>
              </div>
            )}
            <div className="kv-card">
              <div className="kv-label">Latest revision</div>
              <div className="kv-val">
                {env.script_revision ? `rev ${env.script_revision}` : "None"}
              </div>
            </div>
            {env.script_sha256 && (
              <div className="kv-card">
                <div className="kv-label">Current SHA-256</div>
                <div className="kv-val kv-val-sha">
                  <div className="env-actions">
                    <span className="mono small">{shortSha(env.script_sha256)}</span>
                    <CopyButton text={env.script_sha256} label="Copy" />
                  </div>
                </div>
              </div>
            )}
            {env.setup_session_id && (
              <div className="kv-card">
                <div className="kv-label">Setup session</div>
                <div className="kv-val">
                  <IdWithCopy
                    id={env.setup_session_id}
                    href={`/sessions/${encodeURIComponent(env.setup_session_id)}`}
                  />
                </div>
              </div>
            )}
            <div className="kv-card">
              <div className="kv-label">Updated</div>
              <div className="kv-val">
                <TimeDisplay iso={env.updated_at || env.created_at} includeRelative />
              </div>
            </div>
          </div>

          <EnvPublishStepper env={env} withActor />
          <EnvStatusBanners env={env} />
          <EnvManagementControls
            env={env}
            onRequestArchiveConfirm={() => setConfirmArchive(true)}
          />
          <div>
            {confirmArchive && (
              <InlineConfirm
                promptText={`Hides ${env.name} and blocks new sessions from using it. Its history stays intact.`}
                confirmLabel="Confirm archive"
                confirmClassName="btn-danger"
                onCancel={() => setConfirmArchive(false)}
                onConfirm={async () => {
                  await api(`/api/environments/${encodeURIComponent(env.name)}/archive`, {
                    method: "POST",
                  });
                  setConfirmArchive(false);
                  showToast("Environment archived.", "ok");
                  triggerRefresh();
                }}
              />
            )}
          </div>
        </div>
      </section>

      {!env.curated && (
        <section className="env-detail-section">
          <h2>Vault secrets</h2>
          <div className="body">
            <EnvVaultBindings env={env} />
          </div>
        </section>
      )}

      <section className="env-detail-section">
        <h2>Setup scripts</h2>
        <div className="body">
          <EnvScripts env={env} />
        </div>
      </section>

      <section className="env-detail-section">
        <h2>Script revision history</h2>
        <div className="body">
          {!history.length ? (
            <p className="muted">No script revisions recorded yet.</p>
          ) : (
            history.map((rev) => {
              const isShown = Boolean(openRevs[rev.script_revision]);
              return (
                <div key={rev.script_revision} className="call">
                  <div className="code-head">
                    <div>
                      <span className="tool">{`rev ${rev.script_revision}`}</span>
                      {rev.published_as_version != null && (
                        <>
                          {"  "}
                          <span className="badge st-published">
                            {`published v${rev.published_as_version}`}
                          </span>
                        </>
                      )}
                      <span className="meta">
                        {"  · "}
                        <span className="mono">{shortSha(rev.script_sha256)}</span>
                        {rev.script_sha256 && (
                          <CopyButton
                            text={rev.script_sha256}
                            label="Copy SHA"
                            ariaLabel={`Copy full SHA-256 for revision ${rev.script_revision}`}
                          />
                        )}
                        {" · "}
                        <TimeDisplay iso={rev.ts} includeRelative />
                      </span>
                    </div>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={() =>
                          setOpenRevs((prev) => ({
                            ...prev,
                            [rev.script_revision]: !prev[rev.script_revision],
                          }))
                        }
                      >
                        {isShown ? "Hide script" : "Show script"}
                      </button>
                      <CopyButton text={rev.script || ""} label="Copy script" />
                    </div>
                  </div>
                  <pre className="script" hidden={!isShown}>
                    {rev.script || ""}
                  </pre>
                </div>
              );
            })
          )}
        </div>
      </section>

      <section className="env-detail-section">
        <h2>{`Sessions using this environment (${envSessions.length})`}</h2>
        <div className="body">
          {!envSessions.length ? (
            <p className="muted">No sessions have used this environment yet.</p>
          ) : (
            <>
              <div className="mgmt-row">
                <a className="small" href={`/?env=${encodeURIComponent(env.name)}`}>
                  Filter in Sessions
                </a>
              </div>
              <table className="env-sess-table">
                <thead>
                  <tr>
                    <th scope="col">Status</th>
                    <th scope="col">Session</th>
                    <th scope="col">Project</th>
                    <th scope="col" className="env-sess-time">Last activity</th>
                  </tr>
                </thead>
                <tbody>
                  {envSessions.slice(0, 15).map((sess) => (
                    <tr key={sess.session_id}>
                      <td>
                        <StatusBadge status={sess.status} />
                      </td>
                      <td>
                        <a className="mono" href={`/sessions/${encodeURIComponent(sess.session_id)}`}>
                          {shortId(sess.session_id, 8)}
                        </a>
                      </td>
                      <td className="env-sess-project" title={sess.project ? undefined : "Default project"}>
                        {sess.project || "default"}
                      </td>
                      <td className="env-sess-time">
                        <TimeDisplay iso={sess.last_activity_at} includeRelative className="ts" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      </section>
    </>
  );
}
