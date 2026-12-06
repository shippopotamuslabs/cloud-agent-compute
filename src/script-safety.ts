// Static secret scanning, redaction, and serialized-byte size enforcement
// for environment setup scripts and persisted session logs.
//
// Setup scripts are plain recipes, never credential carriers: literal secrets
// are REJECTED loudly (never silently redacted) so the owner removes them.
// Error messages report only the secret kind and line number — never the
// secret text itself.

import { MAX_MESSAGE_BYTES } from "./cf-broker.js";

/** Raw UTF-8 byte cap on setup scripts (leaves headroom for JSON escaping + envelope). */
export const MAX_SETUP_SCRIPT_BYTES = 48 * 1024;

/** Conservative serialized-event cap safely below Cloudflare Queues' 128 KB limit. */
export const MAX_ENV_EVENT_BYTES = 112 * 1024;

export interface SecretFinding {
  kind: string;
  line: number;
}

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const GITHUB_TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g;
const GITHUB_PAT_RE = /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const SK_KEY_RE = /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g;
const FLY_V1_RE = /\bflyv1(?:\s+[A-Za-z0-9_.+/=-]{12,}|[A-Za-z0-9_.+/=-]{12,})/gi;
const FLY_FM_RE = /\bFM[12]_[A-Za-z0-9_.+/=-]{12,}\b/g;
const FLY_FO1_RE = /\bfo1_[A-Za-z0-9_.+/=-]{12,}\b/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const AUTH_BEARER_RE = /(authorization\s*:\s*bearer\s+)(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"']+))/gi;
const BEARER_TOKEN_RE = /(bearer\s+)([A-Za-z0-9._~+/=-]{12,})/gi;
const CRED_ASSIGN_RE =
  /((?:^|[\s;|&(])(?:export\s+)?(?:[A-Za-z0-9_]+[_-](?:token|secret|key|password|passwd)|api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|secret)\s*[=:]\s*)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"'`;|&)]+))/gi;

function isSafePlaceholderOrVar(raw: string): boolean {
  const v = raw.trim();
  if (!v || v === "<redacted>" || v === "<redacted-private-key>") return true;
  if (v.startsWith("$")) return true; // shell variable reference like $TOKEN or ${TOKEN}
  if (v === "***") return true;
  return false;
}

/**
 * Redact credential-shaped substrings from text that will be PERSISTED
 * (audit F6): tool-call targets and bounded stderr tails must never store
 * literal credentials in the durable event log or queue.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(PEM_BLOCK_RE, "<redacted-private-key>")
    .replace(PEM_HEADER_RE, "<redacted-private-key>")
    .replace(GITHUB_TOKEN_RE, "<redacted>")
    .replace(GITHUB_PAT_RE, "<redacted>")
    .replace(SK_KEY_RE, "<redacted>")
    .replace(FLY_V1_RE, "<redacted>")
    .replace(FLY_FM_RE, "<redacted>")
    .replace(FLY_FO1_RE, "<redacted>")
    .replace(AWS_KEY_RE, "<redacted>")
    .replace(AUTH_BEARER_RE, (full, prefix: string, dq?: string, sq?: string, bare?: string) => {
      const val = dq ?? sq ?? bare ?? "";
      if (isSafePlaceholderOrVar(val)) return full;
      return `${prefix}<redacted>`;
    })
    .replace(CRED_ASSIGN_RE, (full, prefix: string, dq?: string, sq?: string, bare?: string) => {
      const val = dq ?? sq ?? bare ?? "";
      if (isSafePlaceholderOrVar(val)) return full;
      return `${prefix}<redacted>`;
    })
    .replace(BEARER_TOKEN_RE, (full, prefix: string, tok: string) => {
      if (isSafePlaceholderOrVar(tok)) return full;
      return `${prefix}<redacted>`;
    });
}

function matchAny(re: RegExp, line: string): boolean {
  re.lastIndex = 0;
  return re.test(line);
}

/**
 * Scan a setup script line-by-line for literal secrets. Returns only the
 * finding classification and 1-based line number — never the secret text.
 */
export function scanScriptForSecrets(script: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = script.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const line = lines[idx];

    if (PEM_HEADER_RE.test(line)) {
      findings.push({ kind: "PEM private key", line: lineNum });
    }
    if (matchAny(GITHUB_TOKEN_RE, line)) {
      findings.push({ kind: "GitHub token", line: lineNum });
    }
    if (matchAny(GITHUB_PAT_RE, line)) {
      findings.push({ kind: "GitHub fine-grained token", line: lineNum });
    }
    if (matchAny(SK_KEY_RE, line)) {
      findings.push({ kind: "API secret key (sk-)", line: lineNum });
    }
    if (matchAny(FLY_V1_RE, line) || matchAny(FLY_FM_RE, line) || matchAny(FLY_FO1_RE, line)) {
      findings.push({ kind: "Fly.io token", line: lineNum });
    }
    if (matchAny(AWS_KEY_RE, line)) {
      findings.push({ kind: "AWS access key", line: lineNum });
    }

    AUTH_BEARER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = AUTH_BEARER_RE.exec(line)) !== null) {
      const val = m[2] ?? m[3] ?? m[4] ?? "";
      if (!isSafePlaceholderOrVar(val)) {
        findings.push({ kind: "Authorization Bearer header", line: lineNum });
        break;
      }
    }

    BEARER_TOKEN_RE.lastIndex = 0;
    while ((m = BEARER_TOKEN_RE.exec(line)) !== null) {
      if (!isSafePlaceholderOrVar(m[2])) {
        findings.push({ kind: "Bearer token", line: lineNum });
        break;
      }
    }

    CRED_ASSIGN_RE.lastIndex = 0;
    while ((m = CRED_ASSIGN_RE.exec(line)) !== null) {
      const val = (m[2] ?? m[3] ?? m[4] ?? "").trim();
      if (!isSafePlaceholderOrVar(val) && val.length >= 4) {
        findings.push({ kind: "credential assignment", line: lineNum });
        break;
      }
    }
  }

  return findings;
}

/**
 * Reject a setup script if any literal secret is detected. The error message
 * never echoes the secret or surrounding line content.
 */
export function assertScriptHasNoSecrets(script: string): void {
  const findings = scanScriptForSecrets(script);
  if (findings.length === 0) return;
  const summary = findings
    .slice(0, 5)
    .map((f) => `${f.kind} on line ${f.line}`)
    .join(", ");
  const extra = findings.length > 5 ? ` (+${findings.length - 5} more)` : "";
  throw new Error(
    `setup script rejected: literal secret detected (${summary}${extra}). Remove all credentials from the script and retry.`,
  );
}

/**
 * Enforce both the conservative raw UTF-8 byte cap (MAX_SETUP_SCRIPT_BYTES)
 * and a worst-case serialized broker envelope check so env.script_updated,
 * env.approval_requested, and env.published stay safely under the 128 KB
 * Cloudflare Queues message limit even after JSON escaping.
 */
export function validateSetupScriptSize(
  script: string,
  meta: { tenantId: string; sessionId: string; environment: string; provider: string },
): void {
  const rawBytes = Buffer.byteLength(script, "utf8");
  if (rawBytes > MAX_SETUP_SCRIPT_BYTES) {
    throw new Error(
      `setup script too large (${rawBytes} bytes UTF-8, max ${MAX_SETUP_SCRIPT_BYTES} bytes)`,
    );
  }
  const worstCaseEvent = {
    body: {
      tenant_id: meta.tenantId,
      session_id: meta.sessionId,
      seq: 999_999,
      type: "env.published",
      ts: "2026-12-06T00:00:00.000Z",
      payload: {
        environment: meta.environment,
        version: 999,
        script,
        script_revision: 999,
        script_sha256: "0".repeat(64),
        provider: meta.provider,
        strategy: "clean-room-replay",
        verification_duration_ms: 999_999_999,
        verify_session_id: "0".repeat(36),
      },
    },
  };
  const serializedBytes = Buffer.byteLength(JSON.stringify(worstCaseEvent), "utf8");
  if (serializedBytes > MAX_ENV_EVENT_BYTES || serializedBytes >= MAX_MESSAGE_BYTES) {
    throw new Error(
      `setup script exceeds serialized event cap after JSON escaping (${serializedBytes} bytes, max ${MAX_ENV_EVENT_BYTES} bytes)`,
    );
  }
}
