#!/usr/bin/env node
// CAC-118: Live Sprites 2 checkpoint restore drill.
//
// Proves against the Sprites 2 API:
//   1. Create throwaway sprite with dirty tracked edit + unpushed commit + untracked file
//   2. Capture checkpoint and verify via GET /v1/sprites/{name}/checkpoints
//   3. Cold-delete probe: DELETE /v1/sprites/{name}/checkpoints/{coldId}
//      (records whether cold-stopped sprite returns vm_not_running / needs wake)
//   4. Delete source sprite via DELETE /v1/sprites/{name}
//   5. Attempt POST /v1/sprites/{name}/fork from checkpoint ID
//   6. Assert whether checkpoint survived source delete and whether all 3
//      filesystem items survive restore (plus a live-source control fork when
//      post-delete fork fails).
//
// Credentials: read from SPRITES_TOKEN / CAC_SPRITES_TOKEN only; never printed.

import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  foldSpritesExecEvents,
  parseCheckpointList,
  parseCreateCheckpointResult,
  parseForkResult,
  parseNdjsonEvents,
} from "./providers/sprites-wire.js";
import { redactSecrets } from "./script-safety.js";

const DEFAULT_BASE_URL = "https://api.sprites.dev";
const SPRITES_API_VERSION = "2026-12-01";
const MAX_BODY_CHARS = 2000;
const DEFAULT_COLD_WAIT_MS = 65_000;
/** Bounds the socket and response read; stays above the 60 s server-side exec timeout. */
const FETCH_TIMEOUT_MS = 120_000;

export interface DrillHttpRecord {
  step: string;
  method: string;
  path: string;
  status: number;
  ok: boolean;
  body: string;
}

export interface FilesystemSurvivalResult {
  dirty_tracked_edit: boolean;
  unpushed_local_commit: boolean;
  untracked_file: boolean;
  all_survived: boolean;
  detail: string;
}

export interface ColdDeleteProbeResult {
  tested: boolean;
  /** Status of the get-source read taken right before the cold delete attempt. */
  source_status?: number | null;
  initial_status: number | null;
  initial_body: string;
  required_wake: boolean;
  after_wake_status: number | null;
  after_wake_body: string;
}

export type RestoreDrillVerdict =
  | "GO"
  | "NO_GO_SOURCE_DELETE_REMOVES_CHECKPOINTS"
  | "ERROR";

export interface RestoreDrillReport {
  ran_at: string;
  base_url: string;
  verdict: RestoreDrillVerdict;
  /** Sanitized failure detail, present when verdict is ERROR from a thrown step. */
  error?: string;
  preflight: { existing_sprite_count: number; org: Record<string, unknown> | null };
  source_sprite: string;
  checkpoint_id: string | null;
  listed_checkpoints: string[];
  checkpoint_survived_source_delete: boolean;
  post_delete_fork_sprite: string | null;
  post_delete_filesystem: FilesystemSurvivalResult | null;
  live_source_control_filesystem: FilesystemSurvivalResult | null;
  cold_delete_probe: ColdDeleteProbeResult;
  http_log: DrillHttpRecord[];
  cleaned_up_sprites: string[];
}

export interface RestoreDrillOptions {
  token: string;
  baseUrl?: string;
  coldWaitMs?: number;
  skipColdWait?: boolean;
}

const SETUP_REPO_SCRIPT = [
  "set -euo pipefail",
  "rm -rf \"$HOME/cac-workspace/drill-repo\" && mkdir -p \"$HOME/cac-workspace/drill-repo\" && cd \"$HOME/cac-workspace/drill-repo\"",
  "git init -q -b main",
  'git config user.email "drill@example.com"',
  'git config user.name "CAC Drill"',
  "printf 'v1\\n' > tracked.txt",
  "git add tracked.txt && git commit -qm 'initial commit'",
  "printf 'local-commit-payload\\n' > unpushed.txt",
  "git add unpushed.txt && git commit -qm 'unpushed local commit'",
  "printf 'v1\\ndirty-edit-payload\\n' > tracked.txt",
  "printf 'untracked-payload\\n' > untracked.txt",
  "echo SETUP_OK",
].join("\n");

const VERIFY_REPO_SCRIPT = [
  "set -uo pipefail",
  "cd \"$HOME/cac-workspace/drill-repo\" || { echo 'MISSING_DIR'; exit 0; }",
  "if git diff -- tracked.txt | grep -q 'dirty-edit-payload' && grep -q 'dirty-edit-payload' tracked.txt; then echo 'DIRTY=PASS'; else echo 'DIRTY=FAIL'; fi",
  "COUNT=$(git rev-list --count HEAD 2>/dev/null || echo 0)",
  "if [ \"$COUNT\" = '2' ] && git show HEAD:unpushed.txt 2>/dev/null | grep -q 'local-commit-payload'; then echo 'UNPUSHED=PASS'; else echo \"UNPUSHED=FAIL(count=$COUNT)\"; fi",
  "if [ -f untracked.txt ] && grep -q 'untracked-payload' untracked.txt; then echo 'UNTRACKED=PASS'; else echo 'UNTRACKED=FAIL'; fi",
].join("\n");

function shortHex(): string {
  return randomBytes(4).toString("hex");
}

function sanitizeBody(text: string): string {
  return redactSecrets(text).slice(0, MAX_BODY_CHARS);
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export async function runRestoreDrill(opts: RestoreDrillOptions): Promise<RestoreDrillReport> {
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const coldWaitMs = opts.skipColdWait ? 0 : (opts.coldWaitMs ?? DEFAULT_COLD_WAIT_MS);
  const http_log: DrillHttpRecord[] = [];
  const createdSprites = new Set<string>();
  const cleaned_up_sprites: string[] = [];

  const call = async (
    step: string,
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; ok: boolean; text: string }> => {
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${opts.token}`,
          "Sprites-Api-Version": SPRITES_API_VERSION,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      text = await res.text();
    } catch (err) {
      http_log.push({
        step,
        method,
        path,
        status: 0,
        ok: false,
        body: sanitizeBody(err instanceof Error ? err.message : String(err)),
      });
      throw err;
    }
    http_log.push({ step, method, path, status: res.status, ok: res.ok, body: sanitizeBody(text) });
    return { status: res.status, ok: res.ok, text };
  };

  const execOn = async (step: string, sprite: string, script: string) => {
    const res = await call(step, "POST", `/v1/sprites/${encodeURIComponent(sprite)}/exec`, {
      argv: ["bash", "-c", script],
      timeout_ms: 60_000,
      output_encoding: "base64",
    });
    if (!res.ok) return { ok: false, stdout: "", stderr: res.text };
    const folded = foldSpritesExecEvents(res.text).result;
    return { ok: folded.exit_code === 0, stdout: folded.stdout, stderr: folded.stderr };
  };

  const assertSurvival = async (step: string, sprite: string): Promise<FilesystemSurvivalResult> => {
    const res = await execOn(step, sprite, VERIFY_REPO_SCRIPT);
    const out = res.stdout;
    const dirty_tracked_edit = out.includes("DIRTY=PASS");
    const unpushed_local_commit = out.includes("UNPUSHED=PASS");
    const untracked_file = out.includes("UNTRACKED=PASS");
    return {
      dirty_tracked_edit,
      unpushed_local_commit,
      untracked_file,
      all_survived: res.ok && dirty_tracked_edit && unpushed_local_commit && untracked_file,
      detail: sanitizeBody(out.trim() || res.stderr.trim()),
    };
  };

  const source_sprite = `cac-drill-src-${shortHex()}`;
  const report: RestoreDrillReport = {
    ran_at: new Date().toISOString(),
    base_url: baseUrl,
    verdict: "ERROR",
    preflight: { existing_sprite_count: 0, org: null },
    source_sprite,
    checkpoint_id: null,
    listed_checkpoints: [],
    checkpoint_survived_source_delete: false,
    post_delete_fork_sprite: null,
    post_delete_filesystem: null,
    live_source_control_filesystem: null,
    cold_delete_probe: {
      tested: false,
      initial_status: null,
      initial_body: "",
      required_wake: false,
      after_wake_status: null,
      after_wake_body: "",
    },
    http_log,
    cleaned_up_sprites,
  };

  try {
    // Preflight: record current sprite count and org plan metadata.
    const pre = await call("preflight.list_sprites", "GET", "/v1/sprites");
    if (pre.ok) {
      const parsed = JSON.parse(pre.text) as Record<string, unknown>;
      report.preflight.existing_sprite_count = Array.isArray(parsed.sprites)
        ? parsed.sprites.length
        : 0;
      report.preflight.org =
        parsed.org && typeof parsed.org === "object"
          ? (parsed.org as Record<string, unknown>)
          : null;
    }

    // Step 1: Create throwaway source sprite and seed dirty + unpushed + untracked repo.
    const created = await call("source.create", "POST", "/v1/sprites", { name: source_sprite });
    if (!created.ok) return report;
    createdSprites.add(source_sprite);
    await call("source.get", "GET", `/v1/sprites/${encodeURIComponent(source_sprite)}`);
    const seeded = await execOn("source.seed_repo", source_sprite, SETUP_REPO_SCRIPT);
    if (!seeded.ok) return report;

    // Step 2: Capture checkpoint and verify via GET /checkpoints.
    const capRes = await call(
      "checkpoint.create",
      "POST",
      `/v1/sprites/${encodeURIComponent(source_sprite)}/checkpoint`,
      { id: "cac-drill-ckpt-1", comment: "CAC-118 restore drill" },
    );
    if (!capRes.ok) return report;
    const ckptId = parseCreateCheckpointResult(
      parseNdjsonEvents(capRes.text, "drill create checkpoint"),
      "drill create checkpoint",
    );
    report.checkpoint_id = ckptId;

    const listRes = await call(
      "checkpoint.list_before_delete",
      "GET",
      `/v1/sprites/${encodeURIComponent(source_sprite)}/checkpoints`,
    );
    if (listRes.ok) {
      report.listed_checkpoints = parseCheckpointList(listRes.text, "drill list checkpoints");
    }

    // Step 6a: Cold-delete probe on a second checkpoint before deleting source.
    const coldCap = await call(
      "cold_probe.create_checkpoint",
      "POST",
      `/v1/sprites/${encodeURIComponent(source_sprite)}/checkpoint`,
      { id: "cac-drill-ckpt-cold", comment: "CAC-118 cold-delete probe" },
    );
    if (coldCap.ok) {
      const coldId = parseCreateCheckpointResult(
        parseNdjsonEvents(coldCap.text, "drill cold checkpoint"),
        "drill cold checkpoint",
      );
      await sleep(coldWaitMs);
      const srcRes = await call(
        "cold_probe.get_source",
        "GET",
        `/v1/sprites/${encodeURIComponent(source_sprite)}`,
      );
      const delPath = `/v1/sprites/${encodeURIComponent(source_sprite)}/checkpoints/${encodeURIComponent(coldId)}`;
      const firstDel = await call("cold_probe.delete_checkpoint", "DELETE", delPath);
      report.cold_delete_probe = {
        tested: true,
        source_status: srcRes.status,
        initial_status: firstDel.status,
        initial_body: sanitizeBody(firstDel.text),
        required_wake: false,
        after_wake_status: null,
        after_wake_body: "",
      };
      if (!firstDel.ok) {
        const wakeRelated = /not_running|cold|wake/i.test(firstDel.text);
        await execOn("cold_probe.wake_source", source_sprite, "true");
        const retryDel = await call("cold_probe.delete_after_wake", "DELETE", delPath);
        report.cold_delete_probe.required_wake = wakeRelated || retryDel.ok;
        report.cold_delete_probe.after_wake_status = retryDel.status;
        report.cold_delete_probe.after_wake_body = sanitizeBody(retryDel.text);
      }
    }

    // Step 3: Delete source sprite. Only an ok or 404 delete leaves the
    // cleanup set; any other failure retries in the finally cleanup.
    const srcDel = await call("source.delete", "DELETE", `/v1/sprites/${encodeURIComponent(source_sprite)}`);
    if (srcDel.ok || srcDel.status === 404) {
      createdSprites.delete(source_sprite);
    }

    // Step 4: Check checkpoints and attempt fork after source delete.
    await call(
      "checkpoint.list_after_delete",
      "GET",
      `/v1/sprites/${encodeURIComponent(source_sprite)}/checkpoints`,
    );
    const restoredName = `cac-drill-restored-${shortHex()}`;
    const forkRes = await call(
      "fork.after_delete",
      "POST",
      `/v1/sprites/${encodeURIComponent(source_sprite)}/fork`,
      { id: ckptId, new_sprite_name: restoredName },
    );

    if (forkRes.ok) {
      const forkedName = parseForkResult(
        parseNdjsonEvents(forkRes.text, "drill fork after delete"),
        "drill fork after delete",
      );
      createdSprites.add(forkedName);
      report.checkpoint_survived_source_delete = true;
      report.post_delete_fork_sprite = forkedName;
      report.post_delete_filesystem = await assertSurvival("verify.post_delete_fork", forkedName);
      report.verdict = report.post_delete_filesystem.all_survived ? "GO" : "ERROR";
      return report;
    }

    // Post-delete fork failed. Only a sprite_deleted failure proves
    // source delete removed the checkpoints; any other failure (a
    // transient 500, a bad id) leaves the drill inconclusive.
    report.checkpoint_survived_source_delete = false;
    report.verdict = forkRes.text.includes("sprite_deleted")
      ? "NO_GO_SOURCE_DELETE_REMOVES_CHECKPOINTS"
      : "ERROR";
    if (report.verdict === "ERROR") {
      report.error = sanitizeBody(`post-delete fork failed (${forkRes.status}): ${forkRes.text}`);
    }

    // Run live-source control fork so all 3 filesystem items are still verified.
    const ctrlSrc = `cac-drill-ctrl-src-${shortHex()}`;
    const ctrlFork = `cac-drill-ctrl-fork-${shortHex()}`;
    const ctrlCreated = await call("control.create", "POST", "/v1/sprites", { name: ctrlSrc });
    if (ctrlCreated.ok) {
      createdSprites.add(ctrlSrc);
      const ctrlSeeded = await execOn("control.seed_repo", ctrlSrc, SETUP_REPO_SCRIPT);
      if (ctrlSeeded.ok) {
        const ctrlCap = await call(
          "control.checkpoint",
          "POST",
          `/v1/sprites/${encodeURIComponent(ctrlSrc)}/checkpoint`,
          { id: "cac-drill-ctrl-1", comment: "CAC-118 live-source control" },
        );
        if (ctrlCap.ok) {
          const ctrlCkptId = parseCreateCheckpointResult(
            parseNdjsonEvents(ctrlCap.text, "control checkpoint"),
            "control checkpoint",
          );
          const ctrlForkRes = await call(
            "control.fork_live",
            "POST",
            `/v1/sprites/${encodeURIComponent(ctrlSrc)}/fork`,
            { id: ctrlCkptId, new_sprite_name: ctrlFork },
          );
          if (ctrlForkRes.ok) {
            const forkedName = parseForkResult(
              parseNdjsonEvents(ctrlForkRes.text, "control fork"),
              "control fork",
            );
            createdSprites.add(forkedName);
            report.live_source_control_filesystem = await assertSurvival(
              "verify.live_source_control",
              forkedName,
            );
          }
        }
      }
    }
    // A NO_GO verdict needs a working live-source control: if the
    // control also fails, the drill itself is broken, so report ERROR.
    if (
      report.verdict === "NO_GO_SOURCE_DELETE_REMOVES_CHECKPOINTS" &&
      (report.live_source_control_filesystem === null ||
        !report.live_source_control_filesystem.all_survived)
    ) {
      report.verdict = "ERROR";
      report.error = sanitizeBody(
        "live-source control verification failed; drill result is inconclusive",
      );
    }
    return report;
  } catch (err) {
    report.verdict = "ERROR";
    report.error = sanitizeBody(err instanceof Error ? err.message : String(err));
    return report;
  } finally {
    for (const sprite of [...createdSprites]) {
      const del = await call(`cleanup.${sprite}`, "DELETE", `/v1/sprites/${encodeURIComponent(sprite)}`).catch(
        () => null,
      );
      if (del && (del.ok || del.status === 404)) cleaned_up_sprites.push(sprite);
    }
  }
}

export function formatRestoreDrillMarkdown(report: RestoreDrillReport): string {
  const lines: string[] = [
    "# CAC-118 Sprites 2 Checkpoint Restore Drill",
    "",
    `Ran at: ${report.ran_at}`,
    `Base URL: ${report.base_url}`,
    `Verdict: ${report.verdict}`,
    ...(report.error ? [`Error: ${report.error}`] : []),
    `Existing sprites (preflight): ${report.preflight.existing_sprite_count}`,
    `Org metadata: \`${JSON.stringify(report.preflight.org)}\``,
    `Checkpoint survived source delete: ${report.checkpoint_survived_source_delete}`,
    `Cold-delete probe: tested=${report.cold_delete_probe.tested}, initial=${report.cold_delete_probe.initial_status}, required_wake=${report.cold_delete_probe.required_wake}, after_wake=${report.cold_delete_probe.after_wake_status}${report.cold_delete_probe.source_status != null ? `, source_status=${report.cold_delete_probe.source_status}` : ""}`,
    "",
    "## Filesystem Survival Assertions",
    "",
    "| Run | Dirty edit | Unpushed commit | Untracked file | All survived | Detail |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  const pushFs = (label: string, fs: FilesystemSurvivalResult | null) => {
    if (!fs) return;
    const detail = fs.detail.replaceAll("\n", " ").replaceAll("|", "\\|").slice(0, 160);
    lines.push(
      `| ${label} | ${fs.dirty_tracked_edit} | ${fs.unpushed_local_commit} | ${fs.untracked_file} | ${fs.all_survived} | \`${detail}\` |`,
    );
  };
  pushFs("Post-delete fork", report.post_delete_filesystem);
  pushFs("Live-source control fork", report.live_source_control_filesystem);
  lines.push("", "## HTTP Evidence Log", "", "| Step | Method | Path | Status | Body |", "| --- | --- | --- | --- | --- |");
  for (const entry of report.http_log) {
    lines.push(
      `| ${entry.step} | ${entry.method} | \`${entry.path}\` | ${entry.status} | \`${entry.body.replaceAll("\n", " ").replaceAll("|", "\\|").slice(0, 180)}\` |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let baseUrl = DEFAULT_BASE_URL;
  let coldWaitMs = DEFAULT_COLD_WAIT_MS;
  let outPath: string | null = null;
  let asJson = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--base-url") baseUrl = args[++i];
    else if (a === "--cold-wait-ms") coldWaitMs = Number(args[++i]);
    else if (a === "--out") outPath = args[++i];
    else if (a === "--json") asJson = true;
    else throw new Error(`unknown argument: ${a}`);
  }

  const token = process.env.SPRITES_TOKEN || process.env.CAC_SPRITES_TOKEN || "";
  if (!token) {
    throw new Error("SPRITES_TOKEN (or CAC_SPRITES_TOKEN) is required to run the live restore drill");
  }

  const report = await runRestoreDrill({ token, baseUrl, coldWaitMs });
  const md = formatRestoreDrillMarkdown(report);
  if (outPath) writeFileSync(outPath, md, "utf8");
  process.stdout.write(asJson ? JSON.stringify(report, null, 2) + "\n" : md);
  process.exit(report.verdict === "GO" ? 0 : 2);
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  try {
    await main();
  } catch (err) {
    process.stderr.write(`[cac-restore-drill] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
