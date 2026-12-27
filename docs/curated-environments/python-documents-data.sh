#!/bin/bash
# Curated environment: python-documents-data (ENC-806)
# Python document and data stack for sessions that build and read
# documents, spreadsheets, presentations, and PDFs.
#
# Execution model: CAC runs this script on a fresh clean-room VM with
# `bash -euo pipefail`, a scrubbed environment, and stdin from
# /dev/null. Keep it idempotent, non-interactive, and loud on failure:
# every install step either completes or exits nonzero.
#
# Put every file the user should keep in outbox/ inside the session workspace.
# At session end, everything in outbox/ transfers to the user unconditionally.
# Files left outside outbox/ stay temporary and are removed when the session ends.
# Living HTML documents follow the contract in the environment description:
# use window.CACBridge for state, keep one self-contained HTML file,
# and declare the data-cac-state-schema block inside the file.
# This script also installs cac-render-preview. The helper renders a PDF
# preview beside each Office document inside an outbox/ directory.
# This script also installs cac-validate-html from this script. The helper
# checks living HTML documents inside the session.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  SUDO="sudo -n"
fi

# System tools: Pandoc (document conversion), LibreOffice headless
# (office conversion), ffmpeg (media), ImageMagick (images), and
# poppler-utils (pdftotext and friends).
$SUDO apt-get update
$SUDO apt-get install -y --no-install-recommends \
  python3 \
  python3-pip \
  pandoc \
  libreoffice \
  ffmpeg \
  imagemagick \
  poppler-utils \
  fonts-dejavu-core \
  nodejs

# Python document/data libraries.
python3 -m pip install --break-system-packages \
  python-pptx \
  python-docx \
  openpyxl \
  reportlab \
  pypdf \
  pandas

# BEGIN cac-render-preview
$SUDO tee /usr/local/bin/cac-render-preview >/dev/null <<'CAC_RENDER_PREVIEW_EOF'
#!/bin/bash
# cac-render-preview <document-path>
#
# Render a PDF preview beside a document inside an outbox directory.
# The preview name is the full document filename plus ".preview.pdf",
# so report.xlsx.preview.pdf pairs with report.xlsx only.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "cac-render-preview: expected exactly one document path" >&2
  exit 1
fi

doc="$1"

if [ ! -f "$doc" ]; then
  echo "cac-render-preview: not a regular file: $doc" >&2
  exit 1
fi

doc_dir="$(dirname -- "$doc")"
doc_base="$(basename -- "$doc")"

abs_dir="$(cd -- "$doc_dir" && pwd -P)"
case "/$abs_dir/" in
  */outbox/*)
    ;;
  *)
    echo "cac-render-preview: document is outside an outbox directory: $doc" >&2
    exit 1
    ;;
esac

preview="$doc_dir/$doc_base.preview.pdf"

if [ -d "$preview" ]; then
  echo "cac-render-preview: preview path is a directory: $preview" >&2
  exit 1
fi

if ! command -v soffice >/dev/null 2>&1; then
  echo "cac-render-preview: soffice is missing" >&2
  exit 1
fi

tmpdir="$(mktemp -d)"
trap 'rm -rf -- "$tmpdir"' EXIT

if ! soffice --headless -env:UserInstallation="file://$tmpdir/lo-profile" --convert-to pdf --outdir "$tmpdir" "$doc" 1>&2; then
  echo "cac-render-preview: soffice conversion failed: $doc" >&2
  exit 1
fi

converted=""
count=0
for candidate in "$tmpdir"/*.pdf; do
  if [ -f "$candidate" ]; then
    count=$((count + 1))
    converted="$candidate"
  fi
done
if [ "$count" -eq 0 ]; then
  echo "cac-render-preview: soffice produced no PDF: $doc" >&2
  exit 1
fi
if [ "$count" -ne 1 ]; then
  echo "cac-render-preview: soffice produced multiple PDFs: $doc" >&2
  exit 1
fi

staging="$doc_dir/.cac-render-preview.$$"

if ! mv -- "$converted" "$staging"; then
  rm -f -- "$staging"
  echo "cac-render-preview: could not place preview beside document: $doc" >&2
  exit 1
fi

if ! mv -- "$staging" "$preview"; then
  rm -f -- "$staging"
  echo "cac-render-preview: could not place preview beside document: $doc" >&2
  exit 1
fi

printf '%s\n' "$preview"
CAC_RENDER_PREVIEW_EOF
$SUDO chmod 0755 /usr/local/bin/cac-render-preview
# END cac-render-preview

# BEGIN cac-validate-html
$SUDO tee /usr/local/bin/cac-validate-html >/dev/null <<'CAC_VALIDATE_HTML_EOF'
#!/usr/bin/env node
// cac-validate-html <file.html> [--state <sample-state.json>] [--manifest <outbox-manifest.json>]
// Fast-loop advisory check for living HTML. Enclave ENC-1096 on-device gate remains publish authority.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const PREFIX = "cac-validate-html: ";
const VM_TIMEOUT_MS = 3000;
const HEADLESS_BUDGET_MS = 5000;
const WORKER_TERMINATE_MS = 6000; // The extra second is worker shutdown grace.
function failUsage(msg) { process.stderr.write(PREFIX + msg + "\n"); process.exit(1); }
function isPlain(v) { return typeof v === "object" && v !== null && !Array.isArray(v); }
function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
function defineOwn(o, k, v) { Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true }); }
const SCHEMA_TYPES = new Set(["string", "number", "boolean", "array", "object"]);
function typeMatches(v, t) {
  if (t === "string") return typeof v === "string";
  if (t === "number") return typeof v === "number" && Number.isFinite(v);
  if (t === "boolean") return typeof v === "boolean";
  if (t === "array") return Array.isArray(v);
  if (t === "object") return isPlain(v);
  return false;
}
function checkStateAgainstSchema(state, schemaKeys, errors, label) {
  const name = label || "state";
  for (const k of Object.keys(state)) {
    if (!has(schemaKeys, k)) errors.push(`${name} key "${k}" is not in schema`);
    else if (!typeMatches(state[k], schemaKeys[k].type)) errors.push(`${name} key "${k}" does not match type ${schemaKeys[k].type}`);
  }
}
function validFilename(fn) {
  if (fn.length === 0 || fn.startsWith("/") || fn.includes("\\") || fn.includes("\0")) return false;
  return fn.split("/").every((s) => s.length > 0 && s !== "." && s !== "..");
}
function hasWSControl(s) {
  for (const ch of s) { const c = ch.codePointAt(0) ?? 0; if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || /\s/.test(ch)) return true; }
  return false;
}
function parseMigrations(value, pth, errors) {
  const mig = {}; let valid = true;
  for (const k of Object.keys(value)) if (!["renames", "drops", "defaults"].includes(k)) { errors.push(`${pth}.${k}: unknown migrations key`); valid = false; }
  const drops = [];
  if ("drops" in value) {
    if (!Array.isArray(value.drops)) { errors.push(`${pth}.drops: must be an array of unique non-empty strings`); valid = false; }
    else {
      const seen = new Set();
      for (const d of value.drops) {
        if (typeof d !== "string" || d.length === 0) { errors.push(`${pth}.drops: each drop must be a non-empty string`); valid = false; }
        else if (d === "__proto__") { errors.push(`${pth}.drops: drop "__proto__" is not allowed`); valid = false; }
        else if (seen.has(d)) { errors.push(`${pth}.drops: duplicate drop "${d}"`); valid = false; }
        else { seen.add(d); drops.push(d); }
      }
      mig.drops = drops;
    }
  }
  if ("renames" in value) {
    if (!isPlain(value.renames)) { errors.push(`${pth}.renames: must be an object mapping non-empty string to non-empty string`); valid = false; }
    else {
      const seenT = new Set(); const parsed = {};
      for (const [oldK, newK] of Object.entries(value.renames)) {
        if (oldK.length === 0) { errors.push(`${pth}.renames: rename source must be a non-empty string`); valid = false; continue; }
        if (oldK === "__proto__") { errors.push(`${pth}.renames: rename source "__proto__" is not allowed`); valid = false; continue; }
        if (typeof newK !== "string" || newK.length === 0) { errors.push(`${pth}.renames.${oldK}: rename target must be a non-empty string`); valid = false; continue; }
        if (newK === "__proto__") { errors.push(`${pth}.renames.${oldK}: rename target "__proto__" is not allowed`); valid = false; continue; }
        if (oldK === newK) { errors.push(`${pth}.renames: rename source and target must differ ("${oldK}")`); valid = false; continue; }
        if (seenT.has(newK)) { errors.push(`${pth}.renames: duplicate rename target "${newK}"`); valid = false; continue; }
        if (drops.includes(oldK)) { errors.push(`${pth}.renames: rename source "${oldK}" also appears in drops`); valid = false; continue; }
        seenT.add(newK); parsed[oldK] = newK;
      }
      for (const n of Object.values(parsed)) if (has(parsed, n)) { errors.push(`${pth}.renames: rename target "${n}" is also a rename source`); valid = false; }
      mig.renames = parsed;
    }
  }
  if ("defaults" in value) {
    if (!isPlain(value.defaults)) { errors.push(`${pth}.defaults: must be an object with non-empty string keys`); valid = false; }
    else {
      const parsed = {};
      for (const [k, v] of Object.entries(value.defaults)) {
        if (k.length === 0) { errors.push(`${pth}.defaults: default keys must be non-empty strings`); valid = false; continue; }
        if (k === "__proto__") { errors.push(`${pth}.defaults: default key "__proto__" is not allowed`); valid = false; continue; }
        parsed[k] = v;
      }
      mig.defaults = parsed;
    }
  }
  return valid ? mig : undefined;
}
function parseManifest(value) {
  const errors = [];
  if (!isPlain(value)) return { errors: ["root: manifest must be a plain object"] };
  for (const k of Object.keys(value)) if (!["version", "items"].includes(k)) errors.push(`root.${k}: unknown root key "${k}"`);
  if (value.version !== 1) errors.push("version: must be exactly 1");
  if (!Array.isArray(value.items)) { errors.push("items: must be an array"); return { errors }; }
  const items = []; const seenF = new Set(); const seenR = new Set();
  value.items.forEach((raw, i) => {
    const p = `items[${i}]`;
    if (!isPlain(raw)) { errors.push(`${p}: entry must be a plain object`); return; }
    for (const k of Object.keys(raw)) if (!["filename", "replaces_item_id", "schema_version", "schema_hash", "migrations"].includes(k)) errors.push(`${p}.${k}: unknown entry key "${k}"`);
    const entry = { filename: "" };
    const fn = raw.filename;
    if (typeof fn !== "string" || fn.length === 0) errors.push(`${p}.filename: filename is required and must be a non-empty string`);
    else if (!validFilename(fn)) errors.push(`${p}.filename: invalid captured artifact filename "${fn}"`);
    else if (fn === "outbox-manifest.json") errors.push(`${p}.filename: filename must not name the reserved manifest itself`);
    else if (seenF.has(fn)) errors.push(`${p}.filename: duplicate filename "${fn}"`);
    else { seenF.add(fn); entry.filename = fn; }
    if ("replaces_item_id" in raw) {
      const r = raw.replaces_item_id;
      if (typeof r !== "string" || r.length === 0 || hasWSControl(r)) errors.push(`${p}.replaces_item_id: replaces_item_id must be a non-empty string with no whitespace or control characters`);
      else if (seenR.has(r)) errors.push(`${p}.replaces_item_id: duplicate replaces_item_id "${r}"`);
      else { seenR.add(r); entry.replaces_item_id = r; }
    }
    if ("schema_version" in raw) {
      const v = raw.schema_version;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 1) errors.push(`${p}.schema_version: schema_version must be a positive integer`);
      else entry.schema_version = v;
    }
    if ("schema_hash" in raw) {
      const v = raw.schema_hash;
      if (typeof v !== "string" || v.length === 0) errors.push(`${p}.schema_hash: schema_hash must be a non-empty string`);
      else entry.schema_hash = v;
    }
    if ("migrations" in raw) {
      if (!isPlain(raw.migrations)) errors.push(`${p}.migrations: migrations must be a plain object`);
      else { const m = parseMigrations(raw.migrations, `${p}.migrations`, errors); if (m !== undefined) entry.migrations = m; }
    }
    items.push(entry);
  });
  return errors.length ? { errors } : { manifest: { version: 1, items } };
}
function parseAttrs(raw) {
  const m = {}; const re = /([^\s"'`=<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g; let x;
  while ((x = re.exec(raw))) m[x[1].toLowerCase()] = x[2] ?? x[3] ?? x[4] ?? "";
  return m;
}
function checkSrcset(value, checkRef) {
  let i = 0;
  while (i < value.length) {
    while (i < value.length && (/\s/.test(value[i]) || value[i] === ",")) i++;
    if (i >= value.length) break;
    let j = i;
    while (j < value.length && !/\s/.test(value[j])) j++;
    let url = value.slice(i, j);
    const trailingComma = url.endsWith(",");
    while (url.endsWith(",")) url = url.slice(0, -1);
    if (url) checkRef(url);
    i = j;
    if (!trailingComma) {
      while (i < value.length && value[i] !== ",") i++;
      if (i < value.length) i++;
    }
  }
}
const FACTORY = `
(() => {
  const sampleJson = globalThis.__cacSampleStateJson;
  delete globalThis.__cacSampleStateJson;
  let sampleState = null;
  try { sampleState = JSON.parse(sampleJson); } catch (e) { sampleState = null; }
  const deepCopy = (v) => {
    if (v === undefined) return undefined;
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return v; }
  };
  const isPlainObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  const setStateCalls = [];
  const bridgeErrors = [];
  const lock = (name, value, enumerable) => {
    Object.defineProperty(globalThis, name, { value, enumerable: !!enumerable, writable: false, configurable: false });
  };
  lock("__cacSnapshotCalls", () => {
    try { return JSON.stringify(setStateCalls); } catch (e) { return null; }
  }, false);
  lock("__cacSnapshotCallsRaw", () => setStateCalls, false);
  lock("__cacDrainBridgeErrors", () => {
    const out = bridgeErrors.slice();
    bridgeErrors.length = 0;
    return out;
  }, false);
  const CACBridge = {
    getState: async () => (sampleState ? deepCopy(sampleState) : {}),
    setState: async (s) => {
      if (!isPlainObj(s)) bridgeErrors.push("setState expects one JSON object");
      setStateCalls.push(deepCopy(s));
    },
  };
  Object.freeze(CACBridge);
  let now = 0;
  let nextId = 1;
  const timers = [];
  const schedule = (cb, delay, args, interval) => {
    const id = nextId++;
    const d = typeof delay === "number" && delay > 0 ? delay : 0;
    timers.push({ id, due: now + d, cb, args, interval: interval ? Math.max(1, d) : 0 });
    return id;
  };
  const clearTimer = (id) => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  lock("setTimeout", (cb, delay, ...args) => schedule(cb, delay, args, false), true);
  lock("setInterval", (cb, delay, ...args) => schedule(cb, delay, args, true), true);
  lock("clearTimeout", clearTimer, true);
  lock("clearInterval", clearTimer, true);
  if (typeof globalThis.queueMicrotask !== "function") {
    lock("queueMicrotask", (cb) => { Promise.resolve().then(cb); }, true);
  }
  lock("__cacFlushTimers", async () => {
    let iterations = 0;
    while (timers.length > 0 && iterations < 1000 && now <= 10000) {
      timers.sort((a, b) => (a.due - b.due) || (a.id - b.id));
      const t = timers[0];
      now = Math.max(now, t.due);
      if (now > 10000) break;
      if (t.interval) t.due = t.due + t.interval;
      else timers.splice(0, 1);
      iterations++;
      if (typeof t.cb === "function") {
        const r = t.cb(...t.args);
        if (r && typeof r.then === "function") await r;
      }
    }
  }, false);
  const makeElement = (tag) => {
    const el = {
      tagName: (tag || "div").toUpperCase(), id: "", className: "", textContent: "", innerHTML: "", value: "",
      style: {}, dataset: {}, children: [], childNodes: [], parentNode: null, attributes: {}, _handlers: {},
      classList: { _s: new Set(),
        add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
        toggle(c) { if (this._s.has(c)) this._s.delete(c); else this._s.add(c); }, contains(c) { return this._s.has(c); } },
      addEventListener(t, f) { (el._handlers[t] = el._handlers[t] || []).push(f); },
      removeEventListener() {},
      appendChild(c) { el.children.push(c); el.childNodes.push(c); return c; },
      removeChild(c) { el.children = el.children.filter((y) => y !== c); return c; },
      remove() {}, focus() {}, blur() {}, click() {},
      setAttribute(k, v) { el.attributes[k] = String(v); if (k === "id") el.id = String(v); if (k === "class") el.className = String(v); },
      getAttribute(k) { return k in el.attributes ? el.attributes[k] : null; },
      querySelector() { return makeElement("div"); }, querySelectorAll() { return []; },
    };
    return el;
  };
  const byId = new Map();
  const bySel = new Map();
  const winHandlers = {};
  const docHandlers = {};
  const documentStub = {
    getElementById(id) { if (!byId.has(id)) byId.set(id, makeElement("div")); byId.get(id).id = String(id); return byId.get(id); },
    querySelector(sel) { if (!bySel.has(sel)) bySel.set(sel, makeElement("div")); return bySel.get(sel); },
    querySelectorAll() { return []; },
    addEventListener(t, f) { (docHandlers[t] = docHandlers[t] || []).push(f); },
    removeEventListener(t, f) { if (docHandlers[t]) docHandlers[t] = docHandlers[t].filter((x) => x !== f); },
    createElement(tag) { return makeElement(tag); },
    createTextNode(text) { const e = makeElement("#text"); e.textContent = String(text); return e; },
    body: makeElement("body"), head: makeElement("head"), documentElement: makeElement("html"),
  };
  lock("document", documentStub, true);
  lock("CACBridge", CACBridge, true);
  lock("navigator", { userAgent: "cac-validate-html", platform: "", language: "en", onLine: true }, true);
  lock("console", { log() {}, warn() {}, error() {}, info() {}, debug() {}, trace() {} }, true);
  const onWindow = (t, f) => { (winHandlers[t] = winHandlers[t] || []).push(f); };
  const offWindow = (t, f) => { if (winHandlers[t]) winHandlers[t] = winHandlers[t].filter((x) => x !== f); };
  lock("addEventListener", onWindow, true);
  lock("removeEventListener", offWindow, true);
  lock("__cacDispatchReady", async () => {
    const evt = (type) => ({ type });
    for (const h of [...(docHandlers.DOMContentLoaded || []), ...(winHandlers.DOMContentLoaded || [])]) await h(evt("DOMContentLoaded"));
    for (const h of [...(docHandlers.load || []), ...(winHandlers.load || [])]) await h(evt("load"));
  }, false);
  globalThis.window = globalThis;
  globalThis.self = globalThis;
})();
`;
async function runHeadless(bodies, bridgeState, errors) {
  const sandbox = {};
  const context = vm.createContext(sandbox);
  sandbox.__cacSampleStateJson = bridgeState ? JSON.stringify(bridgeState) : "null";
  const scripterror = (e) => { errors.push(`script error: ${e && e.message ? e.message : String(e)}`); };
  const drain = () => {
    try {
      const out = vm.runInContext("globalThis.__cacDrainBridgeErrors()", context, { timeout: VM_TIMEOUT_MS });
      for (const e of out) errors.push(e);
    } catch (e) {}
  };
  const snapshotCalls = () => {
    try {
      const snap = vm.runInContext("globalThis.__cacSnapshotCalls()", context, { timeout: VM_TIMEOUT_MS });
      if (typeof snap === "string") return JSON.parse(snap);
      const raw = vm.runInContext("globalThis.__cacSnapshotCallsRaw()", context, { timeout: VM_TIMEOUT_MS });
      return Array.from(raw);
    } catch (e) { return []; }
  };
  try {
    vm.runInContext(FACTORY, context, { timeout: VM_TIMEOUT_MS, filename: "cac-validate-factory" });
  } catch (e) { scripterror(e); return []; }
  let failed = false;
  if (bodies.length) {
    try {
      const code = `(async () => {\n${bodies.join("\n;\n")}\n})()`;
      const script = new vm.Script(code, { filename: "inline-script" });
      await script.runInContext(context, { timeout: VM_TIMEOUT_MS });
    } catch (e) { drain(); scripterror(e); failed = true; }
  }
  if (!failed) {
    try {
      await vm.runInContext("globalThis.__cacDispatchReady()", context, { timeout: VM_TIMEOUT_MS });
    } catch (e) { drain(); scripterror(e); failed = true; }
  }
  drain();
  if (!failed) {
    try {
      await vm.runInContext("globalThis.__cacFlushTimers()", context, { timeout: VM_TIMEOUT_MS });
    } catch (e) { drain(); scripterror(e); failed = true; }
  }
  drain();
  return snapshotCalls();
}
async function runHeadlessBounded(bodies, bridgeState, errors) {
  // The boundary uses structured clone for bodies and bridgeState (null or a JSON.parse result); calls return as callsJson.
  let worker;
  try {
    worker = new Worker(__filename, { workerData: { bodies, bridgeState } });
  } catch (e) {
    errors.push(`script error: ${e && e.message ? e.message : String(e)}`);
    return [];
  }
  let timer = null;
  const done = new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    worker.once("message", (m) => settle(resolve, m));
    worker.once("error", (e) => settle(reject, e));
    worker.once("exit", (code) => settle(reject, new Error(code !== 0 ? `worker exited with code ${code}` : "worker exited without a result")));
  });
  const timedOut = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`timed out after ${HEADLESS_BUDGET_MS / 1000}s`)), WORKER_TERMINATE_MS); });
  try {
    const result = await Promise.race([done, timedOut]);
    if (result && Array.isArray(result.errors)) for (const e of result.errors) errors.push(e);
    try { const calls = JSON.parse(result && typeof result.callsJson === "string" ? result.callsJson : "[]"); return Array.isArray(calls) ? calls : []; } catch (e) { return []; }
  } catch (e) {
    errors.push(`script error: ${e && e.message ? e.message : String(e)}`);
    return [];
  } finally {
    if (timer) clearTimeout(timer);
    try { worker.terminate(); } catch (e) {}
  }
}
function readJsonFile(p, label, errors) {
  let text;
  try { text = fs.readFileSync(p, "utf8"); } catch (e) { errors.push(`${label}: cannot read ${p}: ${e.message}`); return { ok: false }; }
  try { return { ok: true, value: JSON.parse(text) }; } catch (e) { errors.push(`${label}: invalid JSON: ${e.message}`); return { ok: false }; }
}
async function main() {
  const argv = process.argv.slice(2);
  const positional = []; let statePath = null; let manifestPath = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--state" || a === "--manifest") {
      if (i + 1 >= argv.length) failUsage(`${a} requires a value`);
      if (a === "--state") statePath = argv[++i]; else manifestPath = argv[++i];
    } else if (a.startsWith("-")) failUsage(`unknown flag "${a}"`);
    else positional.push(a);
  }
  if (positional.length !== 1) failUsage("expected exactly one HTML file");
  const target = positional[0];
  const buckets = { page: [], schema: [], headless: [], state: [], manifest: [] };
  let html = null;
  try {
    const st = fs.statSync(target);
    if (!st.isFile()) throw new Error("not a regular file");
    fs.accessSync(target, fs.constants.R_OK);
    html = fs.readFileSync(target, "utf8");
  } catch (e) { buckets.page.push(`not a regular readable file: ${target}`); }
  if (html === null) { fs.writeSync(2, PREFIX + buckets.page[0] + "\n"); process.exit(1); }
  const forbidden = [[/\blocalStorage\b/i, "localStorage"], [/\bsessionStorage\b/i, "sessionStorage"], [/\bindexedDB\b/i, "indexedDB"], [/\bopenDatabase\b/i, "openDatabase"], [/\bdocument\s*\.\s*cookie\b/i, "document.cookie"], [/\bcaches\s*\./i, "caches."]];
  for (const [re, name] of forbidden) if (re.test(html)) buckets.page.push(`forbidden persistence API: ${name}`);
  const checkRef = (v) => { const t = String(v).trim(); if (t === "") return; if (t.startsWith("#") || /^data:/i.test(t)) return; buckets.page.push(`external or non-self-contained reference: ${t}`); };
  const REF_TAGS = new Set(["link", "script", "img", "source", "video", "audio", "iframe", "embed", "track", "input", "object"]);
  const tagRe = /<([a-zA-Z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g; let tm;
  while ((tm = tagRe.exec(html))) {
    const tag = tm[1].toLowerCase();
    if (!REF_TAGS.has(tag)) continue;
    const at = parseAttrs(tm[2]);
    if (has(at, "src")) checkRef(at.src);
    if (has(at, "href")) checkRef(at.href);
    if (has(at, "poster")) checkRef(at.poster);
    if (tag === "object" && has(at, "data")) checkRef(at.data);
    if (has(at, "srcset")) checkSrcset(at.srcset, checkRef);
  }
  const cssTexts = [];
  const styleRe = /<style\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/style\s*>/gi; let sm;
  while ((sm = styleRe.exec(html))) cssTexts.push(sm[1]);
  const styleAttrRe = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi; let sam;
  while ((sam = styleAttrRe.exec(html))) cssTexts.push(sam[1] ?? sam[2] ?? "");
  for (const css of cssTexts) {
    const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi; let um;
    while ((um = urlRe.exec(css))) checkRef((um[1] ?? um[2] ?? um[3] ?? "").trim());
    const impRe = /@import\s+(?:"([^"]*)"|'([^']*)')/gi; let im;
    while ((im = impRe.exec(css))) checkRef(im[1] ?? im[2] ?? "");
  }
  const scriptsAll = [];
  const scriptRe = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi; let scm;
  while ((scm = scriptRe.exec(html))) scriptsAll.push({ attrs: parseAttrs(scm[1]), body: scm[2] });
  const schemaBlocks = scriptsAll.filter((s) => (s.attrs.type || "").trim().toLowerCase() === "application/json" && has(s.attrs, "data-cac-state-schema"));
  let schemaKeys = null;
  const serr = (msg) => buckets.schema.push(msg);
  if (schemaBlocks.length === 0) serr("state schema: missing state schema block");
  else if (schemaBlocks.length > 1) serr(`state schema: expected exactly one state schema block, found ${schemaBlocks.length}`);
  else {
    let parsed = null; let bad = false;
    try { parsed = JSON.parse(schemaBlocks[0].body); } catch (e) { serr(`state schema: invalid JSON: ${e.message}`); bad = true; }
    if (!bad && !isPlain(parsed)) { serr("state schema: must be a plain object"); bad = true; }
    if (!bad) {
      for (const k of Object.keys(parsed)) if (!["version", "keys"].includes(k)) { serr(`state schema: unknown key "${k}"`); bad = true; }
      if (parsed.version !== 1) { serr("state schema: version must be exactly 1"); bad = true; }
      if (!isPlain(parsed.keys)) { serr("state schema: keys must be a plain object"); bad = true; }
      else {
        for (const [k, v] of Object.entries(parsed.keys)) {
          if (k.length === 0) { serr("state schema: key names must be non-empty"); bad = true; continue; }
          if (!isPlain(v)) { serr(`state schema: key "${k}" must be a plain object`); bad = true; continue; }
          for (const p of Object.keys(v)) if (!["type", "default"].includes(p)) { serr(`state schema: key "${k}" unknown property "${p}"`); bad = true; }
          if (!SCHEMA_TYPES.has(v.type)) { serr(`state schema: key "${k}" has unknown type "${v.type}"`); bad = true; }
          if (!has(v, "default")) { serr(`state schema: key "${k}" is missing a default`); bad = true; }
          else if (SCHEMA_TYPES.has(v.type) && !typeMatches(v.default, v.type)) { serr(`state schema: key "${k}" default does not match type ${v.type}`); bad = true; }
        }
      }
    }
    if (!bad) schemaKeys = parsed.keys;
  }
  const stateRead = statePath ? readJsonFile(statePath, "state", buckets.state) : null;
  if (stateRead && stateRead.ok && !isPlain(stateRead.value)) buckets.state.push("state: must be a plain JSON object");
  const sampleState = stateRead && stateRead.ok && isPlain(stateRead.value) ? stateRead.value : null;
  const classic = scriptsAll.filter((s) => { const t = (s.attrs.type || "").trim().toLowerCase(); return t === "" || t === "text/javascript" || t === "module" || t === "javascript"; }).map((s) => s.body);
  let setStateCalls = [];
  try {
    setStateCalls = await runHeadlessBounded(classic, sampleState, buckets.headless);
  } catch (e) { buckets.headless.push(`script error: ${e && e.message ? e.message : String(e)}`); }
  if (schemaKeys) {
    for (const call of setStateCalls) {
      if (isPlain(call)) checkStateAgainstSchema(call, schemaKeys, buckets.headless, "setState");
    }
  }
  let manifestEntry = null;
  if (manifestPath) {
    const mErrs = [];
    const mr = readJsonFile(manifestPath, "manifest", mErrs);
    if (!mr.ok) buckets.manifest.push(...mErrs);
    else {
      const pr = parseManifest(mr.value);
      if (pr.errors) buckets.manifest.push(...pr.errors.map((e) => `manifest: ${e}`));
      else {
        const base = path.basename(target);
        let normTarget = target.split(path.sep).join("/");
        normTarget = path.posix.normalize(normTarget);
        const matches = pr.manifest.items.filter((en) => en.filename === normTarget || normTarget.endsWith("/" + en.filename));
        if (matches.length === 0) buckets.manifest.push(`manifest: no entry for ${base}`);
        else {
          const longest = Math.max(...matches.map((en) => en.filename.length));
          const winners = matches.filter((en) => en.filename.length === longest);
          if (winners.length > 1) buckets.manifest.push(`manifest: ambiguous entry for ${base}`);
          else manifestEntry = winners[0];
        }
      }
    }
  }
  if (schemaKeys && manifestEntry) {
    const mig = manifestEntry.migrations || {};
    const renames = mig.renames || {}; const defaults = mig.defaults || {};
    for (const [src, tgt] of Object.entries(renames)) if (!has(schemaKeys, tgt)) buckets.state.push(`manifest: rename target "${tgt}" for "${src}" is not in schema`);
    for (const [k, v] of Object.entries(defaults)) {
      if (!has(schemaKeys, k)) buckets.state.push(`state schema: migrations default key "${k}" is not in schema`);
      else if (!typeMatches(v, schemaKeys[k].type)) buckets.state.push(`state schema: migrations default key "${k}" does not match type ${schemaKeys[k].type}`);
    }
  }
  if (sampleState && schemaKeys) {
    if (manifestPath) {
      if (manifestEntry) {
        const mig = manifestEntry.migrations || {};
        const renames = mig.renames || {}; const drops = mig.drops || []; const defaults = mig.defaults || {};
        for (const k of Object.keys(sampleState)) {
          if (has(schemaKeys, k)) continue;
          if (has(renames, k) && has(schemaKeys, renames[k])) continue;
          if (drops.includes(k)) continue;
          buckets.state.push(`state key "${k}" would be silently lost: not retained, renamed, or dropped`);
        }
        const result = Object.create(null);
        for (const [k, v] of Object.entries(sampleState)) defineOwn(result, k, v);
        for (const d of drops) delete result[d];
        for (const [o, n] of Object.entries(renames)) if (has(result, o)) { const v = result[o]; delete result[o]; defineOwn(result, n, v); }
        for (const [k, v] of Object.entries(defaults)) if (!has(result, k)) defineOwn(result, k, v);
        checkStateAgainstSchema(result, schemaKeys, buckets.state);
      }
    } else {
      checkStateAgainstSchema(sampleState, schemaKeys, buckets.state);
    }
  }
  const errors = [...buckets.page, ...buckets.schema, ...buckets.headless, ...buckets.state, ...buckets.manifest];
  if (errors.length) { for (const e of errors) fs.writeSync(2, PREFIX + e + "\n"); process.exit(1); }
  fs.writeSync(1, target + "\n");
  process.exit(0);
}
if (!isMainThread) {
  const data = workerData || {};
  const bodies = Array.isArray(data.bodies) ? data.bodies : [];
  const bridgeState = isPlain(data.bridgeState) ? data.bridgeState : null;
  const errors = [];
  const post = (calls) => {
    let callsJson = "[]";
    try { callsJson = JSON.stringify(calls); } catch (e) { errors.push("script error: setState value is not JSON-serializable"); callsJson = "[]"; }
    if (parentPort) parentPort.postMessage({ callsJson, errors });
  };
  runHeadless(bodies, bridgeState, errors).then(post, (e) => { errors.push(`script error: ${e && e.message ? e.message : String(e)}`); post([]); });
} else {
  main().catch((e) => { process.stderr.write(PREFIX + (e && e.message ? e.message : String(e)) + "\n"); process.exit(1); });
}
CAC_VALIDATE_HTML_EOF
$SUDO chmod 0755 /usr/local/bin/cac-validate-html
# END cac-validate-html

# Fail loudly when a promised tool is missing.
command -v python3 >/dev/null
command -v pandoc >/dev/null
command -v soffice >/dev/null
command -v cac-render-preview >/dev/null
command -v cac-validate-html >/dev/null
command -v node >/dev/null
command -v ffmpeg >/dev/null
command -v convert >/dev/null
command -v pdftotext >/dev/null
python3 -c "import pptx, docx, openpyxl, reportlab, pypdf, pandas"
