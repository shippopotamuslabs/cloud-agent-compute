import { Fragment, useCallback, useEffect, useRef, useState } from "react";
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
import { EmptyState } from "../components/EmptyState.js";
import { IdWithCopy } from "../components/IdWithCopy.js";
import { InlineConfirm } from "../components/InlineConfirm.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import { useDashboardActions } from "../context.js";
import type {
  AdminRateCard,
  AdminReconcilerStatus,
  AdminTenantRow,
  AdminTenantTotals,
  AdminTenantsPayload,
  AdminUsageSummary,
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

const LEGACY_LABEL = "Legacy (pre-metering, wall-clock, not billed)";

function RateCardLines({ usage }: { usage: AdminUsageSummary }) {
  const rows = usage.by_rate_card ?? [];
  const show =
    rows.length > 1 || rows.some((r) => r.cost_micros === 0 && r.active_minutes > 0);
  if (!show) return null;
  return (
    <>
      {rows.map((r) => (
        <span
          key={`${r.rate_card_version}\0${r.currency}`}
          className="rate-card-line"
        >{`${r.rate_card_version} · ${formatMinutes(r.active_minutes)} · ${formatCostMicros(r.cost_micros, r.currency)}`}</span>
      ))}
    </>
  );
}

function TenantUsageTable({
  tenants,
  getUsage,
  showStorage = false,
  totals = null,
  sessionsLabel,
  minutesLabel,
  costLabel,
}: {
  tenants: AdminTenantRow[];
  getUsage: (row: AdminTenantRow) => AdminUsageSummary;
  showStorage?: boolean;
  totals?: AdminTenantTotals | null;
  sessionsLabel: string;
  minutesLabel: string;
  costLabel: string;
}) {
  return (
    <table className="system-table">
      <thead>
        <tr>
          <th>Tenant</th>
          {showStorage ? <th className="system-num">Events</th> : null}
          {showStorage ? <th className="system-num">Payload bytes</th> : null}
          <th className="system-num">{sessionsLabel}</th>
          <th className="system-num">{minutesLabel}</th>
          <th className="system-num">{costLabel}</th>
        </tr>
      </thead>
      <tbody>
        {tenants.map((row) => {
          const usage = getUsage(row);
          return (
            <Fragment key={row.tenant_id}>
              <tr>
                <td className="mono">
                  <IdWithCopy id={row.tenant_id} />
                </td>
                {showStorage ? <td className="system-num mono">{row.events}</td> : null}
                {showStorage ? (
                  <td className="system-num mono">{formatBytes(row.payload_bytes)}</td>
                ) : null}
                <td className="system-num mono">{usage.sessions}</td>
                <td className="system-num mono">{formatMinutes(usage.active_minutes)}</td>
                <td className="system-num mono">
                  {formatCostMicros(usage.cost_micros, usage.currency)}
                  <RateCardLines usage={usage} />
                </td>
              </tr>
              {(usage.legacy_sessions ?? 0) > 0 ? (
                <tr className="legacy-row">
                  <td colSpan={showStorage ? 3 : 1}>{LEGACY_LABEL}</td>
                  <td className="system-num mono">{usage.legacy_sessions}</td>
                  <td className="system-num mono">{formatMinutes(usage.legacy_minutes ?? 0)}</td>
                  <td className="system-num mono">
                    {formatCostMicros(usage.legacy_cost_micros, usage.currency)}
                  </td>
                </tr>
              ) : null}
            </Fragment>
          );
        })}
        {totals ? (
          <tr>
            <td>Total</td>
            {showStorage ? <td className="system-num mono">{totals.events}</td> : null}
            {showStorage ? (
              <td className="system-num mono">{formatBytes(totals.payload_bytes)}</td>
            ) : null}
            <td className="system-num mono">{totals.sessions}</td>
            <td className="system-num mono">
              {totals.active_minutes !== null ? formatMinutes(totals.active_minutes) : "unavailable"}
            </td>
            <td className="system-num mono">{formatCostMicros(totals.cost_micros, totals.currency)}</td>
          </tr>
        ) : null}
        {totals && (totals.legacy_sessions ?? 0) > 0 ? (
          <tr className="legacy-row">
            <td colSpan={showStorage ? 3 : 1}>{LEGACY_LABEL}</td>
            <td className="system-num mono">{totals.legacy_sessions}</td>
            <td className="system-num mono">
              {totals.legacy_minutes !== null && totals.legacy_minutes !== undefined
                ? formatMinutes(totals.legacy_minutes)
                : "unavailable"}
            </td>
            <td className="system-num mono">
              {formatCostMicros(totals.legacy_cost_micros, totals.currency)}
            </td>
          </tr>
        ) : null}
      </tbody>
    </table>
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
    const existing = payload?.budget_bytes;
    if (existing !== null && existing !== undefined && seededBudgetRef.current !== existing && budgetInput === "") {
      const seeded = formatBudgetInput(existing);
      setBudgetInput(seeded.value);
      setBudgetUnit(seeded.unit);
      seededBudgetRef.current = existing;
    }
  }, [payload?.budget_bytes, budgetInput]);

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
  const selectedTenant =
    payload.tenants.find((row) => row.tenant_id === selectedTenantId) ?? payload.tenants[0] ?? null;
  const budgetUsageLine = selectedTenant
    ? budget !== null
      ? `${formatBytes(selectedTenant.payload_bytes)} stored of ${formatBytes(budget)} budget for ${selectedTenant.tenant_id}`
      : `No budget set for ${selectedTenant.tenant_id}`
    : budget !== null
      ? `${formatBytes(budget)} stored event payload bytes per tenant`
      : "No budget set";

  return (
    <section className="system-panel">
      <h2>Tenants & budgets</h2>
      <div className="body">
        {payload.tenants.length === 0 ? (
          <EmptyState title="No tenants yet." />
        ) : (
          <>
            {payload.currentPeriod ? (
              <p className="muted small">
                {`Current period: ${formatPeriodDate(payload.currentPeriod.from)} - ${formatPeriodDate(payload.currentPeriod.to)} (UTC)`}
              </p>
            ) : null}
            <TenantUsageTable
              tenants={payload.tenants}
              getUsage={(row) => row.current ?? row.usage}
              showStorage
              totals={payload.totalCurrent ?? null}
              sessionsLabel="Sessions"
              minutesLabel="Active minutes"
              costLabel="Est. cost"
            />
            {payload.tenants.some((row) => row.usage_windows_identical === false) ? (
              <>
                <h3 className="sys-subhead">
                  {payload.period
                    ? `Trailing 30 days (by settlement): ${formatPeriodDate(payload.period.from)} - ${formatPeriodDate(payload.period.to)}`
                    : "Trailing 30 days (by settlement)"}
                </h3>
                <TenantUsageTable
                  tenants={payload.tenants.filter((row) => row.usage_windows_identical === false)}
                  getUsage={(row) => row.usage}
                  sessionsLabel="Sessions (30d)"
                  minutesLabel="Active minutes (30d)"
                  costLabel="Est. cost (30d)"
                />
              </>
            ) : null}
            <p className="muted small">
              Active minutes count heartbeat-supported execution time, and legacy records show on
              their own line.
            </p>
          </>
        )}

        <h3 className="sys-subhead">Event log storage budget</h3>
        {budget !== null ? (
          <div className="system-row">
            <span className="system-row-label">Budget</span>
            <span className="system-row-value mono" title={`${budget} bytes`}>
              {formatBytes(budget)}
            </span>
          </div>
        ) : (
          <p className="muted">No budget set</p>
        )}
        <p className="muted small">Caps stored event payload bytes for each tenant.</p>
        <div className="admin-usage-row">
          {payload.tenants.length > 0 ? (
            <label>
              <span className="system-row-label">Show usage for </span>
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
          <span className="muted small">{budgetUsageLine}</span>
        </div>
        <div className="admin-budget-row">
          <label>
            <span className="system-row-label">Budget </span>
            <input
              ref={inputRef}
              id="admin-budget-input"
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
          {confirming === "set" ? (
            <InlineConfirm
              promptText={`Set the budget to ${parsedBudget !== null ? formatBytes(parsedBudget) : ""} (${parsedBudget} bytes)? Each tenant's stored event payload bytes stay within this cap.`}
              confirmLabel="Set budget"
              confirmClassName="btn-primary"
              onConfirm={() => (parsedBudget !== null ? postBudget(parsedBudget) : Promise.resolve())}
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
                promptText="Clear the budget? Each tenant's stored event payload bytes carry no cap."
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
                  </tr>
                </thead>
                <tbody>
                  {rateCard.providers.map((row) => (
                    <tr key={row.provider}>
                      <td>{row.provider}</td>
                      <td className="system-num mono">{`${formatCostMicros(row.micros_per_hour, rateCard.currency)}/hour`}</td>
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
