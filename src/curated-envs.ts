// Curated environments (ENC-806): the operator-published environments
// every tenant may read and run. Sean names additions to this list; the
// allowlist is what keeps every other operator environment (including
// the published Enclave one) operator-only by construction. A slug here
// grants read/run visibility only: decisions and setup stay with the
// environment's owner tenant.

import type { EnvironmentState } from "./types.js";
import {
  SESSION_OUTBOX_DIR,
  buildLivingDocumentGuidance,
  buildSessionOutboxGuidance,
} from "./artifact-outbox.js";

export interface CuratedEnvironment {
  slug: string;
  displayName: string;
  description: string;
}

export const CURATED_ENVIRONMENTS: readonly CuratedEnvironment[] = [
  {
    slug: "python-documents-data",
    displayName: "Python (documents & data)",
    description: buildSessionOutboxGuidance({
      environmentDescription:
        "Python environment with Pandoc, LibreOffice headless, ffmpeg, ImageMagick, poppler-utils, and Python document and data libraries. " +
        `After you place an Office document in ${SESSION_OUTBOX_DIR}/, run cac-render-preview on the document. ` +
        "The PDF preview sits beside the document. " +
        "Its name is the full document filename plus .preview.pdf. " +
        buildLivingDocumentGuidance(),
    }),
  },
  {
    slug: "node-typescript",
    displayName: "Node / TypeScript",
    description: buildSessionOutboxGuidance({
      environmentDescription:
        "Node 22 and TypeScript environment with git, jq, ripgrep, tsx, prettier, and eslint. " +
        buildLivingDocumentGuidance(),
    }),
  },
];

export function isCuratedEnvironmentSlug(name: string): boolean {
  return CURATED_ENVIRONMENTS.some((env) => env.slug === name);
}

export function curatedDisplayName(name: string): string | undefined {
  return CURATED_ENVIRONMENTS.find((env) => env.slug === name)?.displayName;
}

export function curatedDescription(name: string): string | undefined {
  return CURATED_ENVIRONMENTS.find((env) => env.slug === name)?.description;
}

/** An operator fold carrying a published snapshot (published fields non-null). */
export type PublishedEnvironmentSnapshot = EnvironmentState & {
  published_script: string;
  published_script_sha256: string;
  published_script_revision: number;
};

/**
 * Project an operator fold to the tenant-facing curated view, field by
 * field from an allowlist (ENC-806): only the published snapshot crosses
 * to another tenant, every other field takes a safe explicit default.
 * Building the full EnvironmentState here means a future field addition
 * fails compilation instead of leaking to tenants by default.
 */
export function projectCuratedEnvironment(operatorState: PublishedEnvironmentSnapshot): PublishedEnvironmentSnapshot {
  return {
    tenant_id: operatorState.tenant_id,
    name: operatorState.name,
    provider: operatorState.provider,
    status: "published",
    version: operatorState.version,
    checkpoint_ref: null,
    current_script: operatorState.published_script,
    script_revision: operatorState.published_script_revision,
    script_sha256: operatorState.published_script_sha256,
    pending_script_revision: null,
    pending_script_sha256: null,
    approved_script_revision: null,
    approved_script_sha256: null,
    published_script: operatorState.published_script,
    published_script_revision: operatorState.published_script_revision,
    published_script_sha256: operatorState.published_script_sha256,
    published_provider: operatorState.published_provider,
    published_strategy: operatorState.published_strategy,
    published_verification_duration_ms: operatorState.published_verification_duration_ms,
    published_verification_stages: operatorState.published_verification_stages,
    // CAC-111: the published checkpoint crosses with the snapshot,
    // unless the operator fold binds a repo: a repo-bound publish
    // checkpoint carries the cloned repo checkout, and the repo
    // binding never crosses to tenants (below), so those tenants
    // replay instead of forking operator files.
    published_checkpoint_ref: operatorState.repo === null ? operatorState.published_checkpoint_ref : null,
    published_checkpoint_source_ref: operatorState.repo === null ? operatorState.published_checkpoint_source_ref : null,
    published_checkpoint_sha256: operatorState.repo === null ? operatorState.published_checkpoint_sha256 : null,
    published_checkpoint_revision: operatorState.repo === null ? operatorState.published_checkpoint_revision : null,
    last_publish_error: null,
    last_checkpoint_error: operatorState.last_checkpoint_error ? { ...operatorState.last_checkpoint_error } : null,
    publishing: null,
    script_history: operatorState.script_history
      .filter((entry) => entry.script_revision === operatorState.published_script_revision)
      .map((entry) => ({ ...entry })),
    vault_secrets: [],
    vault_secret_names: [],
    setup_session_id: null,
    curated: true,
    display_name: curatedDisplayName(operatorState.name) ?? null,
    description: curatedDescription(operatorState.name) ?? null,
    owner_tenant_id: operatorState.tenant_id,
    // The operator repo binding never crosses to tenants (ENC-1013):
    // tenant curated sessions clone nothing and capture no baseline.
    repo: null,
    archived: false,
    archived_at: null,
    created_at: operatorState.created_at,
    updated_at: operatorState.updated_at,
  };
}
