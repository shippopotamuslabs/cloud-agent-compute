import { useEffect, useMemo, useRef, useState } from "react";
import {
  computeEnvironmentCounts,
  dedupeEnvironments,
  environmentDisplayName,
  filterEnvironments,
  formatDuration,
  isCuratedDefaultEnvironment,
  partitionEnvironmentsByCurated,
} from "../../dashboard-format.js";
import { api } from "../api.js";
import {
  EnvManagementControls,
  EnvPublishStepper,
  EnvStatusBanners,
} from "../components/EnvCardParts.js";
import { ToolbarFilter } from "../components/controls.js";
import { InlineConfirm } from "../components/InlineConfirm.js";
import { CuratedBadge, StatusBadge } from "../components/StatusBadge.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import { useDashboardActions } from "../context.js";
import type { EnvFilterState, EnvironmentView } from "../types.js";

const DEFAULT_ENV_FILTER: EnvFilterState = {
  query: "",
  status: "all",
  provider: "all",
  archivedMode: "exclude",
};

function isEnvFiltered(f: EnvFilterState): boolean {
  return (
    Boolean(f.query) ||
    f.status !== "all" ||
    f.provider !== "all" ||
    f.archivedMode !== "exclude"
  );
}

export interface EnvironmentsPageProps {
  refreshTick: number;
  onPendingCountChange: (count: number) => void;
}

/** GitHub mark leading a bound repo slug (ENC-1119). */
function GitHubRepoMark({ repo }: { repo: string }) {
  return (
    <a
      className="env-repo"
      href={`https://github.com/${repo}`}
      target="_blank"
      rel="noreferrer"
    >
      <svg
        className="env-repo-icon"
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
      </svg>
      <span>{repo}</span>
    </a>
  );
}

export function EnvironmentsPage({ refreshTick, onPendingCountChange }: EnvironmentsPageProps) {
  const { showToast, triggerRefresh } = useDashboardActions();
  const [envs, setEnvs] = useState<EnvironmentView[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<EnvFilterState>(DEFAULT_ENV_FILTER);
  const [archiveTarget, setArchiveTarget] = useState<string | null>(null);
  const [newEnvName, setNewEnvName] = useState("");
  const [newEnvProvider, setNewEnvProvider] = useState("");
  const [newEnvRepo, setNewEnvRepo] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [openMenu, setOpenMenu] = useState<"status" | "provider" | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    if (openMenu === null) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest("[data-filter-menu]")) setOpenMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  useEffect(() => {
    document.title = "CAC: Environments";
    const seq = ++reqSeqRef.current;
    let active = true;
    void api<EnvironmentView[]>("/api/environments")
      .then((res) => {
        if (!active || seq !== reqSeqRef.current) return;
        const deduped = dedupeEnvironments(res || []);
        setEnvs(deduped);
        setLoadError(null);
        onPendingCountChange(
          deduped.filter((x) => !x.archived && x.status === "pending_approval").length,
        );
      })
      .catch((e) => {
        if (!active || seq !== reqSeqRef.current) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [refreshTick, onPendingCountChange]);

  const counts = useMemo(() => computeEnvironmentCounts(envs || []), [envs]);
  const filtered = useMemo(() => filterEnvironments(envs || [], filter), [envs, filter]);
  // ENC-1003: chips/search filter first, then partition into Curated
  // defaults (ENC-806 slugs) and Your environments.
  const { curatedDefaults, yourEnvironments } = useMemo(
    () => partitionEnvironmentsByCurated(filtered),
    [filtered],
  );
  const provOptions = useMemo(() => {
    const countsByProvider = new Map<string, number>();
    for (const x of envs || []) {
      if (x.provider) countsByProvider.set(x.provider, (countsByProvider.get(x.provider) || 0) + 1);
    }
    return [
      { value: "all", label: "All providers", count: (envs || []).length },
      ...[...countsByProvider.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([p, count]) => ({ value: p, label: p, count })),
    ];
  }, [envs]);

  const statusOptions = useMemo(
    () =>
      [
        { id: "all", label: "All", count: counts.total },
        { id: "pending_approval", label: "Pending approval", count: counts.pending_approval },
        { id: "approved", label: "Approved", count: counts.approved },
        { id: "publishing", label: "Publishing", count: counts.publishing },
        { id: "published", label: "Published", count: counts.published },
        { id: "draft", label: "Draft", count: counts.draft },
        { id: "archived", label: "Archived", count: counts.archived },
      ] as const,
    [counts],
  );
  const statusFilterActive = !(filter.archivedMode === "exclude" && filter.status === "all");

  // ENC-1003: list rows carry no script body; the script lives on the
  // detail page (Details link, Show script toggle, Copy script there).
  function renderEnvCard(env: EnvironmentView) {
    const histLen = Array.isArray(env.script_history) ? env.script_history.length : 0;
    const metaParts: string[] = [
      env.provider || "",
      env.version > 0 ? `v${env.version} published` : "unpublished",
      env.script_revision ? `script rev ${env.script_revision} of ${histLen}` : "",
    ];
    if (typeof env.published_verification_duration_ms === "number") {
      const vd = formatDuration(env.published_verification_duration_ms);
      if (vd) metaParts.push(`verified in ${vd}`);
    }
    const envTs = env.updated_at || env.created_at;
    const sessLabel =
      typeof env.session_count === "number"
        ? `${env.session_count}${env.session_count === 1 ? " session" : " sessions"}${
            (env.live_session_count || 0) > 0 ? ` (${env.live_session_count} live)` : ""
          }`
        : null;
    const hasMetaText = metaParts.some(Boolean);
    return (
      <div key={env.name} className="call env-card">
        <div className="env-card-head">
          <div className="env-card-title-block">
            <div className="env-card-title">
              <a className="env-card-name" href={`/environments/${encodeURIComponent(env.name)}`}>
                {environmentDisplayName(env)}
              </a>
              <StatusBadge status={env.status} />
              {isCuratedDefaultEnvironment(env) && <CuratedBadge />}
              {env.archived && <span className="tag tag-archived">Archived</span>}
            </div>
            {env.repo && <GitHubRepoMark repo={env.repo} />}
            <div className="env-card-meta">
              {metaParts.filter(Boolean).join(" · ")}
              {envTs && hasMetaText ? " · " : null}
              {envTs && (
                <>
                  {env.updated_at ? "updated " : "created "}
                  <TimeDisplay iso={envTs} includeRelative />
                </>
              )}
              {(sessLabel || env.setup_session_id) && (hasMetaText || envTs) ? " · " : null}
              {sessLabel && (
                <a className="env-meta-link" href={`/?env=${encodeURIComponent(env.name)}`}>
                  {sessLabel}
                </a>
              )}
              {sessLabel && env.setup_session_id ? " · " : null}
              {env.setup_session_id && (
                <a
                  className="env-meta-link"
                  href={`/sessions/${encodeURIComponent(env.setup_session_id)}`}
                >
                  {env.setup_session_live ? "Setup session (live)" : "Setup session"}
                </a>
              )}
            </div>
          </div>
          <div className="env-card-actions">
            <EnvManagementControls
              env={env}
              compact
              onRequestArchiveConfirm={(name) => setArchiveTarget(name)}
            />
            <a
              className="btn-ghost btn-sm env-details-link"
              href={`/environments/${encodeURIComponent(env.name)}`}
            >
              Details
              <span aria-hidden="true">→</span>
            </a>
          </div>
        </div>
        <EnvPublishStepper env={env} />
        <EnvStatusBanners env={env} />
      </div>
    );
  }

  if (loadError && envs === null) {
    return <p className="err">{`Load failed (${loadError}). Reload to try again.`}</p>;
  }
  if (envs === null) {
    return <p className="muted">Loading...</p>;
  }

  return (
    <section className="env-page">
      <h2>Environments</h2>
      <div className="body">
        <div className="toolbar">
          <input
            id="env-search"
            type="search"
            className="search-input"
            placeholder="Search name, provider, or script"
            value={filter.query}
            onChange={(e) => setFilter((prev) => ({ ...prev, query: e.target.value }))}
          />
          <ToolbarFilter
            label="Status"
            active={statusFilterActive}
            open={openMenu === "status"}
            onToggle={() => setOpenMenu(openMenu === "status" ? null : "status")}
          >
            {statusOptions.map((o) => {
              const checked =
                o.id === "archived"
                  ? filter.archivedMode === "only"
                  : filter.archivedMode === "exclude" && filter.status === o.id;
              if (o.count === 0 && !checked) return null;
              return (
                <label key={o.id} className="filter-menu-item">
                  <input
                    type="radio"
                    name="env-status-filter"
                    checked={checked}
                    onChange={() =>
                      setFilter((prev) =>
                        o.id === "archived"
                          ? { ...prev, archivedMode: "only", status: "all" }
                          : { ...prev, archivedMode: "exclude", status: o.id },
                      )
                    }
                  />
                  <span>{o.label}</span>
                  <span className="filter-menu-count tabular-nums">{o.count}</span>
                </label>
              );
            })}
          </ToolbarFilter>
          <ToolbarFilter
            label="Provider"
            active={filter.provider !== "all"}
            open={openMenu === "provider"}
            onToggle={() => setOpenMenu(openMenu === "provider" ? null : "provider")}
          >
            {provOptions.map((o) => (
              <label key={o.value} className="filter-menu-item">
                <input
                  type="radio"
                  name="env-provider-filter"
                  checked={filter.provider === o.value}
                  onChange={() => setFilter((prev) => ({ ...prev, provider: o.value }))}
                />
                <span>{o.label}</span>
                <span className="filter-menu-count tabular-nums">{o.count}</span>
              </label>
            ))}
          </ToolbarFilter>
          <button
            type="button"
            className="btn-ghost btn-sm"
            hidden={!isEnvFiltered(filter)}
            onClick={() => setFilter(DEFAULT_ENV_FILTER)}
          >
            Clear filters
          </button>
        </div>

        <form
          className="env-create-form"
          onSubmit={(e) => {
            e.preventDefault();
            setCreateError(null);
            setCreateBusy(true);
            const repo = newEnvRepo.trim();
            void api("/api/environments", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                environment: newEnvName.trim(),
                ...(newEnvProvider.trim() ? { provider: newEnvProvider.trim() } : {}),
                ...(repo ? { repo } : {}),
              }),
            })
              .then(() => {
                setNewEnvName("");
                setNewEnvProvider("");
                setNewEnvRepo("");
                showToast("Environment created. Its setup session is live.", "ok");
                triggerRefresh();
              })
              .catch((err) => {
                setCreateError(err instanceof Error ? err.message : String(err));
              })
              .finally(() => setCreateBusy(false));
          }}
        >
          <label htmlFor="env-create-name">Environment name</label>
          <input
            id="env-create-name"
            type="text"
            value={newEnvName}
            onChange={(e) => setNewEnvName(e.target.value)}
            placeholder="my-environment"
          />
          <label htmlFor="env-create-provider">Provider</label>
          <input
            id="env-create-provider"
            type="text"
            value={newEnvProvider}
            onChange={(e) => setNewEnvProvider(e.target.value)}
            placeholder="Optional"
          />
          <label htmlFor="env-create-repo">Repository</label>
          <input
            id="env-create-repo"
            type="text"
            value={newEnvRepo}
            onChange={(e) => setNewEnvRepo(e.target.value)}
            placeholder="owner/name"
          />
          <p className="muted small">
            Optional. Connect GitHub on the Account page first, then bind one repository like owner/name. Sessions clone it at
            start.
          </p>
          <button type="submit" className="btn-ghost btn-sm" disabled={createBusy || !newEnvName.trim()}>
            Create environment
          </button>
          {createError && <p className="err">{createError}</p>}
        </form>

        <div>
          {archiveTarget && (
            <InlineConfirm
              promptText={`Hides ${archiveTarget} and blocks new sessions from using it. Its history stays intact.`}
              confirmLabel="Confirm archive"
              confirmClassName="btn-danger"
              onCancel={() => setArchiveTarget(null)}
              onConfirm={async () => {
                await api(`/api/environments/${encodeURIComponent(archiveTarget)}/archive`, {
                  method: "POST",
                });
                setArchiveTarget(null);
                showToast("Environment archived.", "ok");
                triggerRefresh();
              }}
            />
          )}
        </div>

        <div className="env-list">
          {!envs.length ? (
            <p className="muted">No environments yet. Tensor starts them with env.setup_start.</p>
          ) : !filtered.length ? (
            <div className="env-actions">
              <span className="muted">No environments match these filters.</span>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => setFilter(DEFAULT_ENV_FILTER)}
              >
                Reset filters
              </button>
            </div>
          ) : (
            <>
              {[
                { label: "Curated defaults", envs: curatedDefaults },
                { label: "Your environments", envs: yourEnvironments },
              ]
                .filter((group) => group.envs.length > 0)
                .map((group) => (
                  <section key={group.label} className="env-group-card" aria-label={group.label}>
                    <h3 className="env-section-heading">{group.label}</h3>
                    {group.envs.map(renderEnvCard)}
                  </section>
                ))}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
