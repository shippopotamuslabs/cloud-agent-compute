import { useCallback, useEffect, useRef, useState } from "react";
import { formatBytes, formatCostMicros, formatDuration, formatMinutes, shortId } from "../../dashboard-format.js";
import { api } from "../api.js";
import { EmptyState } from "../components/EmptyState.js";
import { IdWithCopy } from "../components/IdWithCopy.js";
import { InlineConfirm } from "../components/InlineConfirm.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import { useDashboardActions } from "../context.js";
import type {
  AdminRateCard,
  AdminReconcilerStatus,
  AdminTenantsPayload,
  AdminVaultStatus,
  SystemDlqItem,
  SystemPayload,
} from "../types.js";

function formatAgeMs(ageMs: number): string {
  if (ageMs >= 60 * 60 * 1000) return `${Math.round(ageMs / (60 * 60 * 1000))}h`;
  return formatDuration(ageMs);
}


function PanelError({ message }: { message: string }) {
  return <p className="muted small">{`Unavailable right now (${message}).`}</p>;
}

function TenantsPanel({
  payload,
  loadError,
  onBudgetChanged,
}: {
  payload: AdminTenantsPayload | null;
  loadError: string | null;
  onBudgetChanged: () => Promise<void>;
}) {
  const { showToast } = useDashboardActions();
  const [budgetInput, setBudgetInput] = useState("");
  const [confirming, setConfirming] = useState<"set" | "clear" | null>(null);
  const [posting, setPosting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const parsedBudget = Number(budgetInput);
  const budgetValid =
    budgetInput.trim() !== "" &&
    Number.isInteger(parsedBudget) &&
    parsedBudget >= 1;

  const postBudget = async (bytes: number | null) => {
    setPosting(true);
    try {
      const res = await api<{ ok: true; budget_bytes: number | null }>("/api/admin/budget", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bytes }),
      });
      showToast(
        res.budget_bytes === null
          ? "Per-tenant event budget cleared."
          : `Per-tenant event budget set to ${res.budget_bytes} bytes.`,
        "ok",
      );
      setConfirming(null);
      setBudgetInput("");
      await onBudgetChanged();
    } finally {
      setPosting(false);
    }
  };

  if (loadError && payload === null) {
    return (
      <section className="system-panel">
        <h2>Tenants & budgets</h2>
        <div className="body">
          <PanelError message={loadError} />
        </div>
      </section>
    );
  }
  if (payload === null) {
    return (
      <section className="system-panel">
        <h2>Tenants & budgets</h2>
        <div className="body">
          <p className="muted small">Loading...</p>
        </div>
      </section>
    );
  }

  const budget = payload.budget_bytes;

  return (
    <section className="system-panel">
      <h2>Tenants & budgets</h2>
      <div className="body">
        {payload.tenants.length === 0 ? (
          <EmptyState title="No tenants yet." />
        ) : (
          <table className="system-table">
            <thead>
              <tr>
                <th>Tenant</th>
                <th className="system-num">Events</th>
                <th className="system-num">Payload bytes</th>
                <th className="system-num">Sessions (30d)</th>
                <th className="system-num">Minutes (30d)</th>
                <th className="system-num">Cost (30d)</th>
              </tr>
            </thead>
            <tbody>
              {payload.tenants.map((row) => (
                <tr key={row.tenant_id}>
                  <td className="mono">
                    <IdWithCopy id={row.tenant_id} />
                  </td>
                  <td className="system-num mono">{row.events}</td>
                  <td className="system-num mono">{formatBytes(row.payload_bytes)}</td>
                  <td className="system-num mono">{row.usage.sessions}</td>
                  <td className="system-num mono">{formatMinutes(row.usage.minutes)}</td>
                  <td className="system-num mono">
                    {formatCostMicros(row.usage.cost_micros, row.usage.currency)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <h3 className="sys-subhead">Event budget</h3>
        {budget !== null ? (
          <div className="system-row">
            <span className="system-row-label">Per-tenant event budget</span>
            <span className="system-row-value mono">{formatBytes(budget)}</span>
          </div>
        ) : (
          <p className="muted">No budget set (unlimited).</p>
        )}
        <div className="hooks-head">
          <label>
            <span className="system-row-label">Budget bytes </span>
            <input
              ref={inputRef}
              id="admin-budget-input"
              type="number"
              min={1}
              step={1}
              value={budgetInput}
              disabled={posting || confirming !== null}
              onChange={(e) => setBudgetInput(e.target.value)}
            />
          </label>
          {confirming === "set" ? (
            <InlineConfirm
              promptText={`Set the per-tenant event budget to ${parsedBudget} bytes? The new budget applies in memory right away and lasts until the daemon restarts. At the next boot the daemon reads the budget from cac.json or CAC_TENANT_EVENT_BUDGET_BYTES. Sessions over budget will have new events rejected until the daemon restarts or this changes.`}
              confirmLabel="Set budget"
              confirmClassName="btn-primary"
              onConfirm={() => postBudget(parsedBudget)}
              onCancel={() => setConfirming(null)}
            />
          ) : (
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={!budgetValid || posting || confirming !== null}
              onClick={() => setConfirming("set")}
            >
              Set budget
            </button>
          )}
          {budget !== null &&
            (confirming === "clear" ? (
              <InlineConfirm
                promptText="Clear the per-tenant event budget? Tenants will have no event budget cap until a new budget is set. At the next boot the daemon reads the budget from cac.json or CAC_TENANT_EVENT_BUDGET_BYTES."
                confirmLabel="Clear budget"
                confirmClassName="btn-primary"
                onConfirm={() => postBudget(null)}
                onCancel={() => setConfirming(null)}
              />
            ) : (
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={posting || confirming !== null}
                onClick={() => setConfirming("clear")}
              >
                Clear budget
              </button>
            ))}
        </div>
      </div>
    </section>
  );
}

function RateCardPanel({
  rateCard,
  loadError,
}: {
  rateCard: AdminRateCard | null | undefined;
  loadError: string | null;
}) {
  return (
    <section className="system-panel">
      <h2>Rate card</h2>
      <div className="body">
        {!rateCard ? (
          loadError ? (
            <PanelError message={loadError} />
          ) : (
            <p className="muted small">Loading...</p>
          )
        ) : (
          <>
            <p className="muted small">{`Rate card version ${rateCard.version}`}</p>
            {rateCard.providers.length === 0 ? (
              <p className="muted small">No providers in this rate card.</p>
            ) : (
              <table className="system-table">
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th className="system-num">Per hour</th>
                    <th className="system-num">Micros per hour</th>
                  </tr>
                </thead>
                <tbody>
                  {rateCard.providers.map((row) => (
                    <tr key={row.provider}>
                      <td>{row.provider}</td>
                      <td className="system-num mono">{`${formatCostMicros(row.micros_per_hour, rateCard.currency)}/hour`}</td>
                      <td className="system-num mono">{row.micros_per_hour}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function VaultPanel({
  vault,
  loadError,
}: {
  vault: AdminVaultStatus | null;
  loadError: string | null;
}) {
  return (
    <section className="system-panel">
      <h2>Vault & Secret Manager</h2>
      <div className="body">
        {vault === null ? (
          loadError ? (
            <PanelError message={loadError} />
          ) : (
            <p className="muted small">Loading...</p>
          )
        ) : vault.secret_manager_configured ? (
          <>
            <p>
              {vault.project_id
                ? `Secret Manager is configured for project ${vault.project_id}.`
                : "Secret Manager is configured."}
            </p>
            {vault.project_id ? (
              <div className="system-row">
                <span className="system-row-label">Project</span>
                <span className="system-row-value mono">{vault.project_id}</span>
              </div>
            ) : null}
          </>
        ) : (
          <p className="muted">Secret Manager is not configured yet.</p>
        )}
      </div>
    </section>
  );
}

function DlqPanel({
  dlq,
  loadError,
}: {
  dlq: SystemDlqItem[] | null;
  loadError: string | null;
}) {
  return (
    <section className={`system-panel${dlq && dlq.length ? " dlq-alert" : ""}`}>
      <h2>Dead-letter queue</h2>
      <div className="body">
        {dlq === null ? (
          loadError ? (
            <PanelError message={loadError} />
          ) : (
            <p className="muted small">Loading...</p>
          )
        ) : dlq.length === 0 ? (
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
                  {`  · session ${shortId(String(m.session_id), 8)} · seq ${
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
  );
}

function ReconcilerPanel({
  status,
  loadError,
}: {
  status: AdminReconcilerStatus | null;
  loadError: string | null;
}) {
  return (
    <section className="system-panel">
      <h2>Reconciler</h2>
      <div className="body">
        {status === null ? (
          loadError ? (
            <PanelError message={loadError} />
          ) : (
            <p className="muted small">Loading...</p>
          )
        ) : (
          <>
            <p className="muted small">
              {status.last_run_at ? (
                <>
                  {"Last run "}
                  <TimeDisplay iso={status.last_run_at} includeRelative />
                  {status.inflight || status.candidates > 0
                    ? ` · ${status.inflight ? "run in flight" : "no run in flight"} · ${status.candidates} candidates`
                    : ""}
                </>
              ) : (
                "The reconciler has not run yet."
              )}
            </p>
            {typeof status.zombie_sessions_reaped === "number" ? (
              <>
                <div className="system-row">
                  <span className="system-row-label">Zombie sessions reaped</span>
                  <span className="system-row-value mono">{status.zombie_sessions_reaped}</span>
                </div>
                {(status.recent_zombie_reaps ?? []).length === 0 ? (
                  <p className="muted">No zombie sessions reaped yet.</p>
                ) : (
                  (status.recent_zombie_reaps ?? []).slice(0, 50).map((reap, idx) => (
                    <div key={`${reap.session_id}:${reap.reaped_at}:${idx}`} className="call">
                      <span className="tool mono">{reap.sprite_name ?? "no sprite"}</span>
                      <span className="meta">
                        {reap.tenant_id ? `  · tenant ${shortId(reap.tenant_id)}` : ""}
                        {"  · session "}
                        <a
                          className="mono"
                          href={`/sessions/${encodeURIComponent(reap.session_id)}`}
                          title={reap.session_id}
                        >
                          {shortId(reap.session_id, 8)}
                        </a>
                        {`  · idle ${formatAgeMs(reap.age_ms)} · reaped `}
                        <TimeDisplay iso={reap.reaped_at} includeRelative />
                      </span>
                    </div>
                  ))
                )}
              </>
            ) : null}
            {status.recent_reaps.length === 0 ? (
              <p className="muted">No sprites reaped yet.</p>
            ) : (
              status.recent_reaps.map((reap, idx) => (
                <div key={`${reap.name}:${reap.reaped_at}:${idx}`} className="call">
                  <span className="tool mono">{reap.name}</span>
                  <span className="meta">
                    {reap.tenant_id ? `  · tenant ${shortId(reap.tenant_id)}` : ""}
                    {reap.session_id ? (
                      <>
                        {"  · session "}
                        <a
                          className="mono"
                          href={`/sessions/${encodeURIComponent(reap.session_id)}`}
                          title={reap.session_id}
                        >
                          {shortId(reap.session_id, 8)}
                        </a>
                      </>
                    ) : null}
                    {"  · reaped "}
                    <TimeDisplay iso={reap.reaped_at} includeRelative />
                  </span>
                </div>
              ))
            )}
          </>
        )}
      </div>
    </section>
  );
}

export function AdminPage() {
  const [tenants, setTenants] = useState<AdminTenantsPayload | null>(null);
  const [tenantsError, setTenantsError] = useState<string | null>(null);
  const [rateCard, setRateCard] = useState<AdminRateCard | null>(null);
  const [vault, setVault] = useState<AdminVaultStatus | null>(null);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [dlq, setDlq] = useState<SystemDlqItem[] | null>(null);
  const [dlqError, setDlqError] = useState<string | null>(null);
  const [reconciler, setReconciler] = useState<AdminReconcilerStatus | null>(null);
  const [reconcilerError, setReconcilerError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    document.title = "CAC: Admin";
  }, []);

  const loadTenants = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    try {
      const res = await api<AdminTenantsPayload>("/api/admin/tenants");
      if (seq !== reqSeqRef.current) return;
      setTenants(res);
      setTenantsError(null);
      if (res.rate_card) {
        setRateCard(res.rate_card);
      }
    } catch (e) {
      if (seq !== reqSeqRef.current) return;
      setTenantsError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void loadTenants();
    void api<AdminVaultStatus>("/api/admin/vault-status")
      .then((res) => {
        setVault(res);
        setVaultError(null);
      })
      .catch((e) => setVaultError(e instanceof Error ? e.message : String(e)));
    void api<SystemPayload>("/api/system")
      .then((res) => {
        setDlq(Array.isArray(res?.dlq) ? res.dlq : []);
        setDlqError(null);
      })
      .catch((e) => setDlqError(e instanceof Error ? e.message : String(e)));
    void api<AdminReconcilerStatus>("/api/admin/reconciler")
      .then((res) => {
        setReconciler(res);
        setReconcilerError(null);
      })
      .catch((e) => setReconcilerError(e instanceof Error ? e.message : String(e)));
  }, [loadTenants]);

  return (
    <>
      <TenantsPanel payload={tenants} loadError={tenantsError} onBudgetChanged={loadTenants} />
      <RateCardPanel rateCard={rateCard} loadError={tenantsError} />
      <VaultPanel vault={vault} loadError={vaultError} />
      <DlqPanel dlq={dlq} loadError={dlqError} />
      <ReconcilerPanel status={reconciler} loadError={reconcilerError} />
    </>
  );
}
