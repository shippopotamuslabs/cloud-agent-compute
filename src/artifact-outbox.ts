// Session artifact outbox convention (CAC-94).
//
// Single source of truth for the workspace directory where a session places
// files the user should keep. Everything inside this directory transfers
// unconditionally at session end; everything outside it stays temporary.

import { posix } from "node:path";

/** Relative directory inside every run session workspace holding files the user should keep. */
export const SESSION_OUTBOX_DIR = "outbox" as const;

/**
 * A custody filename is a relative POSIX path with no empty, `.`,
 * or `..` segment, no absolute prefix, no backslash, and no NUL.
 * Spaces and other ordinary filename bytes stay legal. This leaf
 * module stays dependency-free so every consumer shares one
 * definition (CAC-95 review round 4).
 */
export function isValidCapturedArtifactFilename(filename: string): boolean {
  if (filename.length === 0 || filename.startsWith("/") || filename.includes("\\") || filename.includes("\0")) {
    return false;
  }
  return filename.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/** Git pathspec magic excluding the session outbox from a diff scope. */
export function outboxExcludePathspec(): string {
  return `:(exclude)${SESSION_OUTBOX_DIR}`;
}

/** Absolute path of the session outbox directory inside a session workspace. */
export function sessionOutboxPath(workdir: string): string {
  if (workdir.trim().length === 0) {
    throw new Error("session workdir must be non-empty");
  }
  return posix.join(workdir, SESSION_OUTBOX_DIR);
}

/**
 * Reserved manifest filename at the outbox root (CAC-100). The
 * file lives at `outbox/<name>` and transfers like any other
 * outbox file. A nested file with the same basename in a
 * subdirectory is an ordinary file, not the reserved manifest.
 * The daemon never parses or executes this file at capture time.
 * Enclave ingest owns document identity and migration execution.
 */
export const OUTBOX_MANIFEST_FILENAME = "outbox-manifest.json" as const;

/** Declarative state migrations for one updated document (CAC-100). */
export interface OutboxManifestMigrations {
  renames?: Record<string, string>;
  drops?: string[];
  defaults?: Record<string, unknown>;
}

/** One document entry in the outbox manifest. */
export interface OutboxManifestEntry {
  filename: string;
  replaces_item_id?: string;
  schema_version?: number;
  schema_hash?: string;
  migrations?: OutboxManifestMigrations;
}

/**
 * The outbox manifest (CAC-100): a reserved artifact, not a new
 * daemon event or store field. It carries no tenant field. Tenant
 * identity comes only from the verified assertion header.
 */
export interface OutboxManifest {
  version: 1;
  items: OutboxManifestEntry[];
}

/** True only for the exact reserved manifest filename at the outbox root. */
export function isOutboxManifestFilename(filename: string): boolean {
  return filename === OUTBOX_MANIFEST_FILENAME;
}

/** The manifest entry for one filename, or undefined when absent. */
export function outboxManifestEntryFor(
  manifest: OutboxManifest,
  filename: string,
): OutboxManifestEntry | undefined {
  return manifest.items.find((entry) => entry.filename === filename);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasWhitespaceOrControl(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || /\s/.test(ch)) return true;
  }
  return false;
}

function collectUnknownKeyErrors(
  record: Record<string, unknown>,
  allowedKeys: Set<string>,
  path: string,
  errors: string[],
  describe: (key: string, path: string) => string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      errors.push(describe(key, path));
    }
  }
}

function defineOwnProperty(record: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

const MANIFEST_ROOT_KEYS = new Set(["version", "items"]);
const MANIFEST_ENTRY_KEYS = new Set([
  "filename",
  "replaces_item_id",
  "schema_version",
  "schema_hash",
  "migrations",
]);
const MANIFEST_MIGRATION_KEYS = new Set(["renames", "drops", "defaults"]);

function parseMigrations(
  value: Record<string, unknown>,
  path: string,
  errors: string[],
): OutboxManifestMigrations | undefined {
  const migrations: OutboxManifestMigrations = {};
  let valid = true;
  const unknownBefore = errors.length;
  collectUnknownKeyErrors(value, MANIFEST_MIGRATION_KEYS, path, errors, (key, p) => `${p}.${key}: unknown migrations key`);
  if (errors.length > unknownBefore) valid = false;
  const validatedDrops: string[] = [];
  if ("drops" in value) {
    const drops = value.drops;
    if (!Array.isArray(drops)) {
      errors.push(`${path}.drops: must be an array of unique non-empty strings`);
      valid = false;
    } else {
      const seen = new Set<string>();
      for (const drop of drops) {
        if (typeof drop !== "string" || drop.length === 0) {
          errors.push(`${path}.drops: each drop must be a non-empty string`);
          valid = false;
        } else if (drop === "__proto__") {
          errors.push(`${path}.drops: drop "__proto__" is not allowed`);
          valid = false;
        } else if (seen.has(drop)) {
          errors.push(`${path}.drops: duplicate drop "${drop}"`);
          valid = false;
        } else {
          seen.add(drop);
          validatedDrops.push(drop);
        }
      }
      migrations.drops = validatedDrops;
    }
  }
  if ("renames" in value) {
    const renames = value.renames;
    if (!isPlainRecord(renames)) {
      errors.push(`${path}.renames: must be an object mapping non-empty string to non-empty string`);
      valid = false;
    } else {
      const seenTargets = new Set<string>();
      const parsed: Record<string, string> = {};
      for (const [oldKey, newKey] of Object.entries(renames)) {
        if (oldKey.length === 0) {
          errors.push(`${path}.renames: rename source must be a non-empty string`);
          valid = false;
          continue;
        }
        if (oldKey === "__proto__") {
          errors.push(`${path}.renames: rename source "__proto__" is not allowed`);
          valid = false;
          continue;
        }
        if (typeof newKey !== "string" || newKey.length === 0) {
          errors.push(`${path}.renames.${oldKey}: rename target must be a non-empty string`);
          valid = false;
          continue;
        }
        if (newKey === "__proto__") {
          errors.push(`${path}.renames.${oldKey}: rename target "__proto__" is not allowed`);
          valid = false;
          continue;
        }
        if (oldKey === newKey) {
          errors.push(`${path}.renames: rename source and target must differ ("${oldKey}")`);
          valid = false;
          continue;
        }
        if (seenTargets.has(newKey)) {
          errors.push(`${path}.renames: duplicate rename target "${newKey}"`);
          valid = false;
          continue;
        }
        if (validatedDrops.includes(oldKey)) {
          errors.push(`${path}.renames: rename source "${oldKey}" also appears in drops`);
          valid = false;
          continue;
        }
        seenTargets.add(newKey);
        parsed[oldKey] = newKey;
      }
      for (const newKey of Object.values(parsed)) {
        if (Object.hasOwn(parsed, newKey)) {
          errors.push(`${path}.renames: rename target "${newKey}" is also a rename source`);
          valid = false;
        }
      }
      migrations.renames = parsed;
    }
  }
  if ("defaults" in value) {
    const defaults = value.defaults;
    if (!isPlainRecord(defaults)) {
      errors.push(`${path}.defaults: must be an object with non-empty string keys`);
      valid = false;
    } else {
      const parsed: Record<string, unknown> = {};
      for (const [key, defaultValue] of Object.entries(defaults)) {
        if (key.length === 0) {
          errors.push(`${path}.defaults: default keys must be non-empty strings`);
          valid = false;
          continue;
        }
        if (key === "__proto__") {
          errors.push(`${path}.defaults: default key "__proto__" is not allowed`);
          valid = false;
          continue;
        }
        parsed[key] = defaultValue;
      }
      migrations.defaults = parsed;
    }
  }
  return valid ? migrations : undefined;
}

/**
 * Validate an unknown manifest value (CAC-100). Pure and total:
 * never throws on bad input, and collects human-readable errors
 * that name the offending field. The manifest carries no tenant
 * field; any tenant key at root or in an entry is rejected.
 */
export function parseOutboxManifest(
  value: unknown,
): { ok: true; manifest: OutboxManifest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainRecord(value)) {
    return { ok: false, errors: ["root: manifest must be a plain object"] };
  }
  collectUnknownKeyErrors(value, MANIFEST_ROOT_KEYS, "root", errors, (key, p) => `${p}.${key}: unknown root key "${key}"`);
  if (value.version !== 1) {
    errors.push("version: must be exactly 1");
  }
  if (!Array.isArray(value.items)) {
    errors.push("items: must be an array");
    return { ok: false, errors };
  }
  const items: OutboxManifestEntry[] = [];
  const seenFilenames = new Set<string>();
  const seenReplaces = new Set<string>();
  value.items.forEach((rawEntry, index) => {
    const path = `items[${index}]`;
    if (!isPlainRecord(rawEntry)) {
      errors.push(`${path}: entry must be a plain object`);
      return;
    }
    collectUnknownKeyErrors(rawEntry, MANIFEST_ENTRY_KEYS, path, errors, (key, p) => `${p}.${key}: unknown entry key "${key}"`);
    const entry: OutboxManifestEntry = { filename: "" };
    const filename = rawEntry.filename;
    if (typeof filename !== "string" || filename.length === 0) {
      errors.push(`${path}.filename: filename is required and must be a non-empty string`);
    } else if (!isValidCapturedArtifactFilename(filename)) {
      errors.push(`${path}.filename: invalid captured artifact filename "${filename}"`);
    } else if (filename === OUTBOX_MANIFEST_FILENAME) {
      errors.push(`${path}.filename: filename must not name the reserved manifest itself`);
    } else if (seenFilenames.has(filename)) {
      errors.push(`${path}.filename: duplicate filename "${filename}"`);
    } else {
      seenFilenames.add(filename);
      entry.filename = filename;
    }
    if ("replaces_item_id" in rawEntry) {
      const replaces = rawEntry.replaces_item_id;
      if (typeof replaces !== "string" || replaces.length === 0 || hasWhitespaceOrControl(replaces)) {
        errors.push(
          `${path}.replaces_item_id: replaces_item_id must be a non-empty string with no whitespace or control characters`,
        );
      } else if (seenReplaces.has(replaces)) {
        errors.push(`${path}.replaces_item_id: duplicate replaces_item_id "${replaces}"`);
      } else {
        seenReplaces.add(replaces);
        entry.replaces_item_id = replaces;
      }
    }
    if ("schema_version" in rawEntry) {
      const schemaVersion = rawEntry.schema_version;
      if (typeof schemaVersion !== "number" || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
        errors.push(`${path}.schema_version: schema_version must be a positive integer`);
      } else {
        entry.schema_version = schemaVersion;
      }
    }
    if ("schema_hash" in rawEntry) {
      const schemaHash = rawEntry.schema_hash;
      if (typeof schemaHash !== "string" || schemaHash.length === 0) {
        errors.push(`${path}.schema_hash: schema_hash must be a non-empty string`);
      } else {
        entry.schema_hash = schemaHash;
      }
    }
    if ("migrations" in rawEntry) {
      const migrations = rawEntry.migrations;
      if (!isPlainRecord(migrations)) {
        errors.push(`${path}.migrations: migrations must be a plain object`);
      } else {
        const parsed = parseMigrations(migrations, `${path}.migrations`, errors);
        if (parsed !== undefined) entry.migrations = parsed;
      }
    }
    items.push(entry);
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, manifest: { version: 1, items } };
}

/**
 * Reference semantics for declarative state migrations (CAC-100):
 * copy state, remove drops keys, apply renames (an old key that
 * is present sets the new key, overwriting it, and deletes the
 * old key), then apply defaults only for keys absent after the
 * drops and renames. The input state is never mutated.
 *
 * Enclave ingest owns execution in production. This helper pins
 * the shared semantics for validators and tests only; the daemon
 * never runs it at capture time.
 */
export function applyOutboxStateMigrations(
  state: Record<string, unknown>,
  migrations: OutboxManifestMigrations,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...state };
  for (const drop of migrations.drops ?? []) {
    delete result[drop];
  }
  for (const [oldKey, newKey] of Object.entries(migrations.renames ?? {})) {
    if (oldKey === newKey) continue;
    if (Object.hasOwn(result, oldKey)) {
      const renamedValue = result[oldKey];
      delete result[oldKey];
      defineOwnProperty(result, newKey, renamedValue);
    }
  }
  for (const [key, defaultValue] of Object.entries(migrations.defaults ?? {})) {
    if (!Object.hasOwn(result, key)) {
      defineOwnProperty(result, key, defaultValue);
    }
  }
  return result;
}

/**
 * Build the living-document contract (CAC-101). One canonical text
 * serves every curated environment description. Authors compose it
 * from the shared outbox constants. No surface paraphrases it.
 */
export function buildLivingDocumentGuidance(): string {
  return (
    "Living HTML documents follow one contract. " +
    "The host injects window.CACBridge. Enclave ENC-1088 provides the bridge on device. " +
    "Call window.CACBridge.getState() on load. Read the item state as one JSON object per item. " +
    "Call window.CACBridge.setState(state) on every change. Pass the whole JSON object each time. " +
    "Use this pattern: `const state = await window.CACBridge.getState();` then `await window.CACBridge.setState(state);` " +
    "Store state through the bridge only. " +
    "Never use localStorage, sessionStorage, IndexedDB, or invented storage APIs. " +
    "Write each living document as a single self-contained HTML file. Put CSS and JS inline in the file. " +
    "Use assets only as data URIs or as generated inline content. Use no relative sibling asset paths. Use no external references. " +
    "Declare the state schema inside the HTML. " +
    "Add a script element with type application/json and the attribute data-cac-state-schema. " +
    "Give the element version 1 plus a keys map. Give each key a type and a default value. " +
    "Accept types string, number, boolean, array, and object. Match each default value to its type. " +
    'Example: `<script type="application/json" data-cac-state-schema>{"version":1,"keys":{"title":{"type":"string","default":""}}}</script>` ' +
    "Preserve existing state keys when you edit a document. " +
    `When a key must change, declare the change in the reserved outbox manifest ${OUTBOX_MANIFEST_FILENAME} in ${SESSION_OUTBOX_DIR}/. ` +
    "Put renames, drops, and defaults under the migrations object on the same manifest entry as filename and replaces_item_id. " +
    "Declare renames from the old key to the new key. Declare drops for removed keys. Declare defaults from each new key to its default value. " +
    "Keys placed directly on the entry are invalid. " +
    "Keep replaces_item_id stable for updates to an existing item. " +
    "Run cac-validate-html on the file before you leave a living HTML file in the outbox. " +
    "Place the update manifest with the update when you update a document."
  );
}

/**
 * Build session guidance describing the workspace outbox contract.
 * Optionally prepends an environment description without duplicating the
 * outbox guidance when it is already present.
 */
export function buildSessionOutboxGuidance(opts?: { environmentDescription?: string | null }): string {
  const base =
    `Put every file the user should keep in ${SESSION_OUTBOX_DIR}/ inside the session workspace. ` +
    `At session end, everything in ${SESSION_OUTBOX_DIR}/ transfers to the user unconditionally. ` +
    `Files left outside ${SESSION_OUTBOX_DIR}/ stay temporary and are removed when the session ends.`;
  const envDesc = opts?.environmentDescription?.trim();
  if (!envDesc) return base;
  if (envDesc.includes(base)) return envDesc;
  return `${envDesc} ${base}`;
}
