import { useCallback, useEffect, useRef, useState } from "react";
import {
  formatBudgetInput,
  formatBytes,
  formatCostMicros,
  formatDuration,
  formatMinutes,
  formatPeriodDate,
  parseBudgetHuman,
  shortId,
  type BudgetUnit,
} from "../../dashboard-format.js";
import { api } from "../api.js";
import { CopyButton } from "../components/CopyButton.js";
import { EmptyState } from "../components/EmptyState.js";
import { InlineConfirm } from "../components/InlineConfirm.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import { useDashboardActions } from "../context.js";
import type {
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

function TenantNameCell({ tenantId }: { tenantId: string }) {
  return (
    <span className="tenant-name-cell">
      <span className="tenant-name">{tenantId}</span>
      <CopyButton
        text={tenantId}
        label="Copy tenant ID"
        ariaLabel={`Copy tenant ID ${tenantId}`}
        className="btn-ghost btn-sm tenants-copy-btn"
        icon={
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="5" y="5" width="9" height="10" rx="1.5" stroke="currentColor" />
            <path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2H4A1.5 1.5 0 0 0 2.5 3.5v6A1.5 1.5 0 0 0 4 11h1" stroke="currentColor" />
          </svg>
        }
      />
    </span>
  );
}

function TenantsTable({ payload }: { payload: AdminTenantsPayload }) {
  const rows = payload.tenants.map((row) => ({ row, usage: row.current ?? row.usage }));
  const totals = rows.reduce(
    (acc, { row, usage }) => ({
      events: acc.events + row.events,
      payload_bytes: acc.payload_bytes + row.payload_bytes,
      sessions: acc.sessions + usage.sessions,
      active_minutes: acc.active_minutes + usage.active_minutes,
      cost_micros: acc.cost_micros + usage.cost_micros,
    }),
    { events: 0, payload_bytes: 0, sessions: 0, active_minutes: 0, cost_micros: 0 },
  );
  const currency = payload.totalCurrent?.currency ?? rows[0]?.usage.currency ?? "USD";
  return (
    <div className="table-wrap">
      <table className="system-table tenants-table">
        <thead>
          <tr>
            <th>Tenant</th>
            <th className="system-num">Events</th>
            <th className="system-num">Payload bytes</th>
            <th className="system-num">Sessions</th>
            <th className="system-num">Active minutes</th>
            <th className="system-num">Est. cost</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ row, usage }) => (
            <tr key={row.tenant_id}>
              <td>
                <TenantNameCell tenantId={row.tenant_id} />
              </td>
              <td className="system-num mono">{row.events}</td>
              <td className="system-num mono">{formatBytes(row.payload_bytes)}</td>
              <td className="system-num mono">{usage.sessions}</td>
              <td className="system-num mono">{formatMinutes(usage.active_minutes)}</td>
              <td className="system-num mono">{formatCostMicros(usage.cost_micros, usage.currency)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="tenant-total-row">
            <td>Total</td>
            <td className="system-num mono">{totals.events}</td>
            <td className="system-num mono">{formatBytes(totals.payload_bytes)}</td>
            <td className="system-num mono">{totals.sessions}</td>
            <td className="system-num mono">{formatMinutes(totals.active_minutes)}</td>
            <td className="system-num mono">{formatCostMicros(totals.cost_micros, currency)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function TenantsCard({ payload }: { payload: AdminTenantsPayload }) {
  return (
    <section className="system-panel tenants-panel">
      <h2>Tenants &amp; budgets</h2>
      <div className="body">
        {payload.tenants.length === 0 ? (
          <EmptyState title="No tenants yet." />
        ) : (
          <>
            {payload.currentPeriod ? (
              <p className="tenants-note">
                {`Current period: ${formatPeriodDate(payload.currentPeriod.from)} - ${formatPeriodDate(payload.currentPeriod.to)} (UTC)`}
              </p>
            ) : null}
            <TenantsTable payload={payload} />
            <p className="tenants-note tenants-footer-note">
              Active minutes = heartbeat-supported execution time. Suspended time is not counted.
            </p>
          </>
        )}
      </div>
    </section>
  );
}

function RateCardCard({ rateCard }: { rateCard: AdminTenantsPayload["rate_card"] }) {
  if (!rateCard || rateCard.providers.length === 0) return null;
  return (
    <section className="system-panel rate-card-panel">
      <h2>
        Rate card{" "}
        <span className="tenants-note rate-card-version-label">{rateCard.version}</span>
      </h2>
      <div className="body">
        <div className="table-wrap">
          <table className="system-table rate-card-table">
            <thead>
              <tr>
                <th>Provider</th>
                <th className="system-num">Rate</th>
              </tr>
            </thead>
            <tbody>
              {rateCard.providers.map((row) => (
                <tr key={row.provider}>
                  <td className="rate-provider">{row.provider}</td>
                  <td className="system-num mono">{`${formatCostMicros(row.micros_per_hour, rateCard.currency)}/hr`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

function StorageBudgetCard({
  payload,
  onBudgetChanged,
}: {
  payload: AdminTenantsPayload;
  onBudgetChanged: () => Promise<void>;
}) {
  const { showToast } = useDashboardActions();
  const [budgetInput, setBudgetInput] = useState("");
  const [budgetUnit, setBudgetUnit] = useState<BudgetUnit>("MB");
  const [selectedTenantId, setSelectedTenantId] = useState("");
  const [confirming, setConfirming] = useState<"set" | "clear" | null>(null);
  const [posting, setPosting] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const seededBudgetRef = useRef<number | null>(null);

  // Seed the budget input from the existing budget once per budget value.
  useEffect(() => {
    const existing = payload.budget_bytes;
    if (existing !== null && existing !== undefined && seededBudgetRef.current !== existing && budgetInput === "") {
      const seeded = formatBudgetInput(existing);
      setBudgetInput(seeded.value);
      setBudgetUnit(seeded.unit);
      seededBudgetRef.current = existing;
    }
  }, [payload.budget_bytes, budgetInput]);

  const parsedBudget = parseBudgetHuman(budgetInput, budgetUnit);
  const budgetValid = parsedBudget !== null;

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
          : `Per-tenant event budget set to ${formatBytes(res.budget_bytes)} (${res.budget_bytes} bytes).`,
        "ok",
      );
      setConfirming(null);
      setBudgetInput("");
      seededBudgetRef.current = null;
      await onBudgetChanged();
    } finally {
      setPosting(false);
    }
  };

  const budget = payload.budget_bytes;
  const selectedTenant =
    payload.tenants.find((row) => row.tenant_id === selectedTenantId) ?? payload.tenants[0] ?? null;

  const focusBudgetForm = (tenantId: string) => {
    setSelectedTenantId(tenantId);
    inputRef.current?.focus();
  };

  return (
    <section className="system-panel storage-budget-panel">
      <h2>Event Log Storage Budget</h2>
      <div className="body">
        {payload.tenants.length > 0 ? (
          <div className="table-wrap">
            <table className="system-table storage-budget-table">
              <thead>
                <tr>
                  <th>Tenant</th>
                  <th className="system-num">Stored payload</th>
                  <th className="system-num">Budget</th>
                  <th>Used</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {payload.tenants.map((row) => {
                  const usedPct =
                    budget !== null && budget > 0 ? (row.payload_bytes / budget) * 100 : null;
                  return (
                    <tr key={row.tenant_id}>
                      <td>
                        <TenantNameCell tenantId={row.tenant_id} />
                      </td>
                      <td className="system-num mono">{formatBytes(row.payload_bytes)}</td>
                      <td className="system-num">
                        {budget !== null ? (
                          <span className="mono" title={`${budget} bytes`}>
                            {formatBytes(budget)}
                          </span>
                        ) : (
                          <span className="tenants-note">No budget set</span>
                        )}
                      </td>
                      <td>
                        {usedPct !== null ? (
                          <span className="budget-used">
                            <span className="budget-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(usedPct))} aria-label={`Used ${Math.round(usedPct)} percent`}>
                              <span className="budget-bar-fill" style={{ width: `${Math.min(100, usedPct)}%` }} />
                            </span>
                            <span className="mono">{`${Math.round(usedPct)}%`}</span>
                          </span>
                        ) : (
                          <span className="tenants-note">-</span>
                        )}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          disabled={posting || confirming !== null}
                          onClick={() => focusBudgetForm(row.tenant_id)}
                        >
                          {budget !== null ? "Edit" : "Set budget"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
        <p className="tenants-note">Caps stored event payload per tenant.</p>
        <form
          className="admin-budget-row storage-budget-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (budgetValid && confirming === null) setConfirming("set");
          }}
        >
          {payload.tenants.length > 0 ? (
            <label>
              <span className="system-row-label">Tenant </span>
              <select
                id="admin-budget-tenant"
                value={selectedTenant?.tenant_id ?? ""}
                disabled={posting}
                onChange={(e) => setSelectedTenantId(e.target.value)}
              >
                {payload.tenants.map((row) => (
                  <option key={row.tenant_id} value={row.tenant_id}>
                    {row.tenant_id}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <label>
            <span className="system-row-label">Budget </span>
            <input
              ref={inputRef}
              id="admin-budget-input"
              className="admin-budget-input"
              type="number"
              min={0}
              step="any"
              value={budgetInput}
              disabled={posting || confirming !== null}
              onChange={(e) => setBudgetInput(e.target.value)}
            />
          </label>
          <label>
            <span className="system-row-label">Unit </span>
            <select
              id="admin-budget-unit"
              value={budgetUnit}
              disabled={posting || confirming !== null}
              onChange={(e) => setBudgetUnit(e.target.value as BudgetUnit)}
            >
              <option value="MB">MB</option>
              <option value="GB">GB</option>
            </select>
          </label>
          {confirming !== "set" ? (
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={!budgetValid || posting || confirming !== null}
              onClick={() => budgetValid && setConfirming("set")}
            >
              Set budget
            </button>
          ) : null}
          {budget !== null && confirming !== "clear" ? (
            <button
              type="button"
              className="btn-ghost btn-sm"
              disabled={posting || confirming !== null}
              onClick={() => setConfirming("clear")}
            >
              Clear budget
            </button>
          ) : null}
        </form>
        <div className="tenants-confirm-slot">
          {confirming === "set" ? (
            <InlineConfirm
              promptText={`Set the budget to ${parsedBudget !== null ? formatBytes(parsedBudget) : ""} (${parsedBudget} bytes)? Each tenant's stored event payload bytes stay within this cap.`}
              confirmLabel="Set budget"
              confirmClassName="btn-primary"
              onConfirm={() => (parsedBudget !== null ? postBudget(parsedBudget) : Promise.resolve())}
              onCancel={() => setConfirming(null)}
            />
          ) : null}
          {confirming === "clear" ? (
            <InlineConfirm
              promptText="Clear the budget? Each tenant's stored event payload bytes carry no cap."
              confirmLabel="Clear budget"
              confirmClassName="btn-primary"
              onConfirm={() => postBudget(null)}
              onCancel={() => setConfirming(null)}
            />
          ) : null}
        </div>
      </div>
    </section>
  );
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
  if (loadError && payload === null) {
    return (
      <section className="system-panel tenants-panel">
        <h2>Tenants &amp; budgets</h2>
        <div className="body">
          <PanelError message={loadError} />
        </div>
      </section>
    );
  }
  if (payload === null) {
    return (
      <section className="system-panel tenants-panel">
        <h2>Tenants &amp; budgets</h2>
        <div className="body">
          <p className="tenants-note">Loading...</p>
        </div>
      </section>
    );
  }

  return (
    <>
      <TenantsCard payload={payload} />
      <StorageBudgetCard payload={payload} onBudgetChanged={onBudgetChanged} />
      <RateCardCard rateCard={payload.rate_card} />
    </>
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
      <VaultPanel vault={vault} loadError={vaultError} />
      <DlqPanel dlq={dlq} loadError={dlqError} />
      <ReconcilerPanel status={reconciler} loadError={reconcilerError} />
    </>
  );
}
