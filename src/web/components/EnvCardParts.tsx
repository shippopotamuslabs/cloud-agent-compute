import { useState } from "react";
import { envPublishStep, environmentCheckpointMissing, formatDuration, publishErrorMessage } from "../../dashboard-format.js";
import { api, ApiError } from "../api.js";
import { useDashboardActions } from "../context.js";
import type { EnvironmentView } from "../types.js";
import { ScriptBlock } from "./ScriptBlock.js";
import { shortSha } from "./ShaWithCopy.js";
import { TimeDisplay } from "./TimeDisplay.js";

export { shortSha };

/**
 * ENC-1003 publish stepper: Setup, Script set, Approve, Publish (verify),
 * Published. Compact on list rows (step names, checkmarks for done steps,
 * current step highlighted); the detail page passes withActor to show the
 * plain-language actor and next-action line under the steps. Derivation
 * lives in envPublishStep (dashboard-format) so tests pin it purely.
 */
export function EnvPublishStepper({
  env,
  withActor = false,
}: {
  env: EnvironmentView;
  withActor?: boolean;
}) {
  const { steps, currentIndex, actorText } = envPublishStep(env);
  return (
    <div className="env-stepper">
      <ol className="env-stepper-track">
        {steps.map((step, i) => {
          const isCurrent = i === currentIndex;
          return (
            <li
              key={step.label}
              className={`env-step is-${step.state}${isCurrent ? " is-current" : ""}`}
              aria-current={isCurrent ? "step" : undefined}
            >
              <span className="env-step-mark" aria-hidden="true">
                {step.state === "done" ? "✓" : ""}
              </span>
              <span className="env-step-label">{step.label}</span>
            </li>
          );
        })}
      </ol>
      <span className="env-stepper-progress">{`Step ${currentIndex + 1} of ${steps.length}: ${steps[currentIndex].label}`}</span>
      {withActor && <p className="env-stepper-actor">{actorText}</p>}
    </div>
  );
}

export function EnvStatusBanners({ env }: { env: EnvironmentView }) {
  // Publishing progress now lives in EnvPublishStepper; these banners
  // carry the publish failure and the checkpoint-less state (CAC-111),
  // in plain language.
  const checkpointMissing = environmentCheckpointMissing(env);
  return (
    <>
      {env.last_publish_error && (
        <div className="env-error">
          <div>
            {[
              "Publish verification failed",
              env.last_publish_error.script_revision != null
                ? `rev ${env.last_publish_error.script_revision}`
                : "",
              env.last_publish_error.exit_code != null
                ? `exit ${env.last_publish_error.exit_code}`
                : "",
              env.last_publish_error.duration_ms != null
                ? formatDuration(env.last_publish_error.duration_ms)
                : "",
            ]
              .filter(Boolean)
              .join(" · ")}
            {env.last_publish_error.at && (
              <>
                {" · "}
                <TimeDisplay iso={env.last_publish_error.at} includeRelative />
              </>
            )}
          </div>
          {env.last_publish_error.message && (
            <div>{publishErrorMessage(env.last_publish_error.message)}</div>
          )}
        </div>
      )}
      {checkpointMissing && (
        <div className="env-error">
          <div>
            {[
              "Checkpoint missing",
              checkpointMissing.script_revision != null ? `rev ${checkpointMissing.script_revision}` : "",
            ]
              .filter(Boolean)
              .join(" · ")}
            {checkpointMissing.at && (
              <>
                {" · "}
                <TimeDisplay iso={checkpointMissing.at} includeRelative />
              </>
            )}
          </div>
          <div>
            {checkpointMissing.message ??
              "This publish recorded no checkpoint. Sessions start with full setup replay."}
          </div>
        </div>
      )}
    </>
  );
}

export function EnvScripts({ env }: { env: EnvironmentView }) {
  const hasPublishedScript = env.version > 0 && env.published_script != null;
  const draftDiffersFromPublished =
    hasPublishedScript &&
    (env.status !== "published" ||
      (env.published_script_revision != null &&
        env.script_revision !== env.published_script_revision) ||
      Boolean(
        env.published_script_sha256 &&
          env.script_sha256 &&
          env.script_sha256 !== env.published_script_sha256,
      ));

  const pubParts = [`Published script (v${env.version}`];
  if (env.published_script_revision != null) pubParts.push(`rev ${env.published_script_revision}`);
  if (env.published_script_sha256) pubParts.push(`sha256 ${shortSha(env.published_script_sha256)}`);

  const pubInfo = env.publishing || null;
  const curSha =
    pubInfo?.script_sha256 ||
    env.pending_script_sha256 ||
    env.approved_script_sha256 ||
    env.script_sha256;
  const curRev =
    pubInfo?.script_revision ??
    env.pending_script_revision ??
    env.approved_script_revision ??
    env.script_revision;
  const roleLabel =
    env.status === "pending_approval"
      ? "Pending approval script"
      : env.status === "publishing"
        ? "Verifying script"
        : env.status === "approved"
          ? "Approved script"
          : hasPublishedScript
            ? "Draft script (unpublished)"
            : "Setup script";
  let curLabel = "";
  if (env.current_script != null) {
    const curParts = [roleLabel];
    if (curRev) curParts.push(`rev ${curRev}`);
    if (curSha) curParts.push(`sha256 ${shortSha(curSha)}`);
    curLabel = curParts.join(" · ");
  }

  return (
    <>
      {hasPublishedScript && (
        <ScriptBlock
          labelText={`${pubParts.join(" · ")})`}
          fullSha={env.published_script_sha256}
          scriptText={env.published_script}
        />
      )}
      {(!hasPublishedScript || draftDiffersFromPublished) && (
        <ScriptBlock labelText={curLabel} fullSha={curSha} scriptText={env.current_script} />
      )}
    </>
  );
}

export interface EnvManagementControlsProps {
  env: EnvironmentView;
  onRequestArchiveConfirm: (envName: string) => void;
  // List rows sit in the title row: buttons only, no explanatory spans.
  // The detail page keeps the full copy by omitting this prop.
  compact?: boolean;
}

export function EnvManagementControls({
  env,
  onRequestArchiveConfirm,
  compact = false,
}: EnvManagementControlsProps) {
  const { showToast, triggerRefresh } = useDashboardActions();
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [decisionStatus, setDecisionStatus] = useState("");
  const [pubBusy, setPubBusy] = useState(false);
  const [restBusy, setRestBusy] = useState(false);

  const pendingRev =
    env.pending_script_revision != null ? env.pending_script_revision : env.script_revision;
  const pendingSha = env.pending_script_sha256 || env.script_sha256;

  const appRev =
    env.approved_script_revision != null ? env.approved_script_revision : env.script_revision;
  const appSha = env.approved_script_sha256 || env.script_sha256;

  const handleDecision = async (action: "approve" | "reject") => {
    setDecisionBusy(true);
    try {
      await api(`/api/environments/${encodeURIComponent(env.name)}/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ script_revision: pendingRev, script_sha256: pendingSha }),
      });
      const msg =
        action === "approve"
          ? "Approved. Event appended to the log."
          : "Rejected. Event appended to the log.";
      setDecisionStatus(msg);
      showToast(msg, "ok");
      triggerRefresh();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const msg = "Script changed before approval saved. Reloading the latest revision.";
        setDecisionStatus(msg);
        showToast(msg, "err");
        triggerRefresh();
      } else {
        const msg = e instanceof Error ? e.message : String(e);
        setDecisionStatus(`Save failed (${msg}). Try again.`);
        setDecisionBusy(false);
      }
    }
  };

  const handlePublish = async () => {
    setPubBusy(true);
    try {
      await api(`/api/environments/${encodeURIComponent(env.name)}/publish`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ script_revision: appRev, script_sha256: appSha }),
      });
      showToast("Publish verification started.", "ok");
      triggerRefresh();
    } catch (e) {
      setPubBusy(false);
      const msg = e instanceof Error ? e.message : String(e);
      showToast(publishErrorMessage(msg), "err");
    }
  };

  const handleRestore = async () => {
    setRestBusy(true);
    try {
      await api(`/api/environments/${encodeURIComponent(env.name)}/unarchive`, { method: "POST" });
      showToast("Environment restored.", "ok");
      triggerRefresh();
    } catch (e) {
      setRestBusy(false);
      const msg = e instanceof Error ? e.message : String(e);
      showToast(`Restore failed (${msg}). Try again.`, "err");
    }
  };

  return (
    <>
      {env.status === "pending_approval" && (
        <div className="env-actions">
          <button
            type="button"
            className="btn-approve"
            disabled={decisionBusy}
            onClick={() => {
              void handleDecision("approve");
            }}
          >
            Approve
          </button>
          <button
            type="button"
            className="btn-reject"
            disabled={decisionBusy}
            onClick={() => {
              void handleDecision("reject");
            }}
          >
            Reject
          </button>
          <span className="muted small">{decisionStatus}</span>
          {!compact && (
            <span className="muted small">
              Appends one decision event. Tensor publishes the verified environment separately.
            </span>
          )}
        </div>
      )}

      {env.status === "approved" && !env.archived && (
        <div className="env-actions">
          <button
            type="button"
            className="btn-primary"
            disabled={pubBusy}
            onClick={() => {
              void handlePublish();
            }}
          >
            {env.last_publish_error ? "Retry publish" : "Publish"}
          </button>
          {!compact && (
            <span className="muted small">
              Runs clean-room verification on a fresh VM for this approved script.
            </span>
          )}
        </div>
      )}

      {!env.curated && env.name !== "default" && env.status !== "publishing" && !env.setup_session_live && (
        <div className="env-actions">
          {!env.archived ? (
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => onRequestArchiveConfirm(env.name)}
            >
              Archive
            </button>
          ) : (
            <button
              type="button"
              className="btn-ghost btn-sm"
              disabled={restBusy}
              onClick={() => {
                void handleRestore();
              }}
            >
              Restore
            </button>
          )}
        </div>
      )}
    </>
  );
}

/**
 * Vault scoping controls: bind/unbind vault secret NAMES to this
 * environment. Names and bindings only; values stay on the daemon and
 * reach sessions through the vault pull.
 */
export function EnvVaultBindings({ env }: { env: EnvironmentView }) {
  const { showToast, triggerRefresh } = useDashboardActions();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [selected, setSelected] = useState("");

  // Curated environments carry their owner's vault scope; the tenant
  // view shows vault controls for owned environments only.
  if (env.curated) return null;

  const bound = env.vault_secrets ?? [];
  const available = (env.vault_secret_names ?? []).filter((n) => !bound.includes(n));
  const selectedName = available.includes(selected) ? selected : (available[0] ?? "");

  const postVault = async (action: "bind" | "unbind", secretName: string) => {
    setBusy(true);
    try {
      await api(
        `/api/environments/${encodeURIComponent(env.name)}/vault-secrets/${action}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ secret_name: secretName }),
        },
      );
      const msg =
        action === "bind"
          ? "Binding saved. Event appended to the log."
          : "Binding removed. Event appended to the log.";
      setStatus(msg);
      showToast(msg, "ok");
      triggerRefresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setStatus(`Save failed (${msg}). Try again.`);
      setBusy(false);
    }
  };

  if (!bound.length && !available.length) {
    return <p className="muted">No vault secrets on the daemon.</p>;
  }

  return (
    <>
      <p className="muted small">
        Bound secrets reach sessions in this environment through the vault pull. Names and
        bindings live here; values stay on the daemon.
      </p>
      {bound.map((name) => (
        <div key={name} className="env-actions">
          <span className="mono small">{name}</span>
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={busy}
            onClick={() => {
              void postVault("unbind", name);
            }}
          >
            Unbind
          </button>
        </div>
      ))}
      {available.length > 0 && (
        <div className="env-actions">
          <select
            value={selectedName}
            onChange={(e) => setSelected(e.target.value)}
            aria-label="Vault secret to bind"
          >
            {available.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={busy || !selectedName}
            onClick={() => {
              void postVault("bind", selectedName);
            }}
          >
            Bind
          </button>
        </div>
      )}
      {status && <span className="muted small">{status}</span>}
    </>
  );
}
