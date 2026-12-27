// CAC-98: cac-render-preview helper installed by the
// python-documents-data setup script renders a PDF preview beside
// each Office document inside an outbox directory.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SESSION_OUTBOX_DIR } from "../src/artifact-outbox.js";

const SETUP_SCRIPT = "docs/curated-environments/python-documents-data.sh";
const BEGIN_MARKER = "# BEGIN cac-render-preview";
const END_MARKER = "# END cac-render-preview";
const HEREDOC_DELIM = "CAC_RENDER_PREVIEW_EOF";

function repoFileText(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../${relPath}`, import.meta.url)), "utf8");
}

/** Extract the helper body from the setup script heredoc between markers. */
function extractHelper(): string {
  const lines = repoFileText(SETUP_SCRIPT).split("\n");
  const beginIndexes = lines.flatMap((line, i) => (line === BEGIN_MARKER ? [i] : []));
  const endIndexes = lines.flatMap((line, i) => (line === END_MARKER ? [i] : []));
  assert.equal(beginIndexes.length, 1, "setup script has one BEGIN marker");
  assert.equal(endIndexes.length, 1, "setup script has one END marker");
  const block = lines.slice(beginIndexes[0] + 1, endIndexes[0]);
  const heredocStart = block.findIndex((line) => line.includes(`<<'${HEREDOC_DELIM}'`));
  assert.notEqual(heredocStart, -1, "setup script has the quoted heredoc start");
  const heredocEnd = block.findIndex((line, i) => i > heredocStart && line === HEREDOC_DELIM);
  assert.notEqual(heredocEnd, -1, "setup script has the heredoc end line");
  return `${block.slice(heredocStart + 1, heredocEnd).join("\n")}\n`;
}

const FAKE_SOFFICE = `#!/bin/bash
set -euo pipefail
if [ "\${FAKE_SOFFICE_FAIL:-}" = "1" ]; then
  echo "fake soffice failure" >&2
  exit 3
fi
outdir=""
input=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --outdir) outdir="$2"; shift 2 ;;
    --outdir=*) outdir="\${1#--outdir=}"; shift ;;
    --headless) shift ;;
    -env:*) shift ;;
    --convert-to) shift 2 ;;
    *) input="$1"; shift ;;
  esac
done
base="$(basename -- "$input")"
case "$base" in
  *.*) stem="\${base%.*}" ;;
  *) stem="$base" ;;
esac
if [ -z "$stem" ]; then
  stem="$base"
fi
printf 'fake soffice stdout noise\\n'
if [ "\${FAKE_SOFFICE_MODE:-}" = "renamed" ]; then
  printf 'fake-pdf:%s\\n' "$base" > "$outdir/converted-output.pdf"
  exit 0
fi
if [ "\${FAKE_SOFFICE_MODE:-}" = "ambiguous" ]; then
  printf 'fake-pdf:%s\\n' "$base" > "$outdir/a.pdf"
  printf 'fake-pdf:%s\\n' "$base" > "$outdir/b.pdf"
  exit 0
fi
if [ "\${FAKE_SOFFICE_MODE:-}" = "nopdf" ]; then
  exit 0
fi
printf 'fake-pdf:%s\\n' "$base" > "$outdir/$stem.pdf"
`;

interface Fixture {
  root: string;
  helper: string;
  binDir: string;
  workspace: string;
  outbox: string;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "cac-render-preview-"));
  const binDir = join(root, "bin");
  const workspace = join(root, "workspace");
  const outbox = join(workspace, SESSION_OUTBOX_DIR);
  mkdirSync(binDir, { recursive: true });
  mkdirSync(outbox, { recursive: true });
  const helper = join(root, "cac-render-preview");
  writeFileSync(helper, extractHelper());
  chmodSync(helper, 0o755);
  const soffice = join(binDir, "soffice");
  writeFileSync(soffice, FAKE_SOFFICE);
  chmodSync(soffice, 0o755);
  return { root, helper, binDir, workspace, outbox };
}

function runHelper(fx: Fixture, args: string[], env: Record<string, string> = {}) {
  return spawnSync(fx.helper, args, {
    encoding: "utf8",
    env: { ...process.env, PATH: `${fx.binDir}:${process.env.PATH ?? ""}`, ...env },
  });
}

void test("cac-render-preview: setup script installs the helper and checks it loudly", () => {
  const text = repoFileText(SETUP_SCRIPT);
  const helper = extractHelper();
  assert.ok(text.includes("$SUDO tee /usr/local/bin/cac-render-preview"), "helper installs to /usr/local/bin");
  assert.ok(text.includes("$SUDO chmod 0755 /usr/local/bin/cac-render-preview"), "helper installs executable");
  assert.ok(text.includes("command -v cac-render-preview >/dev/null"), "fail-loud check names the helper");
  assert.ok(helper.includes(`*/${SESSION_OUTBOX_DIR}/*)`), "helper pin matches the outbox segment constant");
  assert.ok(helper.includes("pwd -P"), "helper resolves the directory physically");
  assert.ok(
    helper.includes('-env:UserInstallation="file://$tmpdir/lo-profile"'),
    "helper uses a per-run LibreOffice profile",
  );
  assert.ok(helper.includes(".cac-render-preview.$$"), "helper stages beside the destination");
  assert.equal(helper.includes('rm -f -- "$preview"'), false, "helper never deletes the preview path");
  const fx = makeFixture();
  try {
    const helperCheck = spawnSync("bash", ["-n", fx.helper], { encoding: "utf8" });
    assert.equal(helperCheck.status, 0, helperCheck.stderr);
    const scriptPath = fileURLToPath(new URL(`../../${SETUP_SCRIPT}`, import.meta.url));
    const scriptCheck = spawnSync("bash", ["-n", scriptPath], { encoding: "utf8" });
    assert.equal(scriptCheck.status, 0, scriptCheck.stderr);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-render-preview: document inside outbox gets a paired preview beside it", () => {
  const fx = makeFixture();
  try {
    const xlsx = join(fx.outbox, "report.xlsx");
    const docx = join(fx.outbox, "report.docx");
    writeFileSync(xlsx, "spreadsheet");
    writeFileSync(docx, "document");

    const xlsxRun = runHelper(fx, [xlsx]);
    assert.equal(xlsxRun.status, 0, xlsxRun.stderr);
    const xlsxPreview = join(fx.outbox, "report.xlsx.preview.pdf");
    assert.equal(xlsxRun.stdout, `${xlsxPreview}\n`, "stdout carries only the preview path");
    assert.equal(readFileSync(xlsxPreview, "utf8"), "fake-pdf:report.xlsx\n");

    const docxRun = runHelper(fx, [docx]);
    assert.equal(docxRun.status, 0, docxRun.stderr);
    const docxPreview = join(fx.outbox, "report.docx.preview.pdf");
    assert.equal(docxRun.stdout.trim(), docxPreview);
    assert.equal(readFileSync(docxPreview, "utf8"), "fake-pdf:report.docx\n");

    const nestedDir = join(fx.outbox, "sub");
    mkdirSync(nestedDir);
    const nested = join(nestedDir, "notes.xlsx");
    writeFileSync(nested, "nested");
    const nestedRun = runHelper(fx, [nested]);
    assert.equal(nestedRun.status, 0, nestedRun.stderr);
    assert.equal(readFileSync(join(nestedDir, "notes.xlsx.preview.pdf"), "utf8"), "fake-pdf:notes.xlsx\n");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-render-preview: rejects documents outside an outbox directory", () => {
  const fx = makeFixture();
  try {
    const plain = join(fx.workspace, "report.xlsx");
    writeFileSync(plain, "spreadsheet");
    const plainRun = runHelper(fx, [plain]);
    assert.notEqual(plainRun.status, 0);
    assert.match(plainRun.stderr, /outbox/);
    assert.equal(existsSync(`${plain}.preview.pdf`), false);

    const lookalikeDir = join(fx.workspace, "outbox2");
    mkdirSync(lookalikeDir);
    const lookalike = join(lookalikeDir, "report.xlsx");
    writeFileSync(lookalike, "spreadsheet");
    const lookalikeRun = runHelper(fx, [lookalike]);
    assert.notEqual(lookalikeRun.status, 0);
    assert.equal(existsSync(`${lookalike}.preview.pdf`), false);

    assert.deepEqual(
      readdirSync(fx.workspace).filter((name) => name.endsWith(".preview.pdf")),
      [],
      "no preview lands outside outbox",
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-render-preview: soffice failure changes no preview", () => {
  const fx = makeFixture();
  try {
    const doc = join(fx.outbox, "report.xlsx");
    const preview = `${doc}.preview.pdf`;
    writeFileSync(doc, "spreadsheet");

    const freshRun = runHelper(fx, [doc], { FAKE_SOFFICE_FAIL: "1" });
    assert.notEqual(freshRun.status, 0);
    assert.match(freshRun.stderr, /soffice/);
    assert.equal(existsSync(preview), false, "no partial preview after failed conversion");

    writeFileSync(preview, "previous preview\n");
    const staleRun = runHelper(fx, [doc], { FAKE_SOFFICE_FAIL: "1" });
    assert.notEqual(staleRun.status, 0);
    assert.equal(readFileSync(preview, "utf8"), "previous preview\n", "existing preview survives a failed conversion");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-render-preview: filenames with spaces and idempotent re-runs work", () => {
  const fx = makeFixture();
  try {
    const doc = join(fx.outbox, "my report.xlsx");
    const preview = `${doc}.preview.pdf`;
    writeFileSync(doc, "spreadsheet");

    const first = runHelper(fx, [doc]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim(), preview);
    assert.equal(readFileSync(preview, "utf8"), "fake-pdf:my report.xlsx\n");

    writeFileSync(preview, "stale\n");
    const second = runHelper(fx, [doc]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(readFileSync(preview, "utf8"), "fake-pdf:my report.xlsx\n", "re-run overwrites the preview");

    const third = runHelper(fx, [doc]);
    assert.equal(third.status, 0, third.stderr);
    assert.equal(readFileSync(preview, "utf8"), "fake-pdf:my report.xlsx\n", "re-run stays idempotent");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-render-preview: rejects a missing argument and non-regular files", () => {
  const fx = makeFixture();
  try {
    const missing = runHelper(fx, []);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /exactly one/);

    const extra = runHelper(fx, [join(fx.outbox, "a.xlsx"), join(fx.outbox, "b.xlsx")]);
    assert.notEqual(extra.status, 0);
    assert.match(extra.stderr, /exactly one/);

    const ghost = join(fx.outbox, "ghost.xlsx");
    const ghostRun = runHelper(fx, [ghost]);
    assert.notEqual(ghostRun.status, 0);
    assert.match(ghostRun.stderr, /not a regular file/);
    assert.equal(existsSync(`${ghost}.preview.pdf`), false);

    const dirRun = runHelper(fx, [fx.outbox]);
    assert.notEqual(dirRun.status, 0);
    assert.match(dirRun.stderr, /not a regular file/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-render-preview: symlinked dirs cannot escape the outbox gate", () => {
  const fx = makeFixture();
  try {
    const outside = join(fx.root, "outside");
    mkdirSync(outside);
    const escapeBase = join(fx.workspace, "escape");
    mkdirSync(escapeBase);
    symlinkSync(outside, join(escapeBase, SESSION_OUTBOX_DIR), "dir");
    const escaped = join(escapeBase, SESSION_OUTBOX_DIR, "report.xlsx");
    writeFileSync(escaped, "spreadsheet");
    const escapedRun = runHelper(fx, [escaped]);
    assert.notEqual(escapedRun.status, 0);
    assert.match(escapedRun.stderr, /outside an outbox/);
    assert.equal(existsSync(join(outside, "report.xlsx.preview.pdf")), false);

    const storage = join(fx.workspace, "storage");
    const realOutbox = join(storage, SESSION_OUTBOX_DIR);
    mkdirSync(realOutbox, { recursive: true });
    const linkDir = join(fx.workspace, "link");
    symlinkSync(storage, linkDir, "dir");
    const linked = join(linkDir, SESSION_OUTBOX_DIR, "report.xlsx");
    writeFileSync(linked, "spreadsheet");
    const linkedRun = runHelper(fx, [linked]);
    assert.equal(linkedRun.status, 0, linkedRun.stderr);
    assert.equal(linkedRun.stdout, `${linked}.preview.pdf\n`);
    assert.equal(readFileSync(join(realOutbox, "report.xlsx.preview.pdf"), "utf8"), "fake-pdf:report.xlsx\n");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-render-preview: rejects when the preview path is a directory", () => {
  const fx = makeFixture();
  try {
    const doc = join(fx.outbox, "report.xlsx");
    const previewDir = `${doc}.preview.pdf`;
    writeFileSync(doc, "spreadsheet");
    mkdirSync(previewDir);
    const run = runHelper(fx, [doc]);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /preview path is a directory/);
    assert.equal(statSync(previewDir).isDirectory(), true);
    assert.deepEqual(readdirSync(previewDir), []);
    assert.deepEqual(
      readdirSync(fx.outbox).filter((name) => name.startsWith(".cac-render-preview.")),
      [],
      "no staging file remains",
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-render-preview: a failed placement keeps the existing preview", () => {
  if (typeof process.getuid === "function" && process.getuid() === 0) return;
  const fx = makeFixture();
  const lockedDir = join(fx.outbox, "locked");
  try {
    mkdirSync(lockedDir);
    const doc = join(lockedDir, "report.xlsx");
    const preview = `${doc}.preview.pdf`;
    writeFileSync(doc, "spreadsheet");
    writeFileSync(preview, "previous preview\n");
    chmodSync(lockedDir, 0o555);
    const run = runHelper(fx, [doc]);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /could not place preview/);
    assert.equal(readFileSync(preview, "utf8"), "previous preview\n", "existing preview survives a failed placement");
    assert.deepEqual(
      readdirSync(lockedDir).filter((name) => name.startsWith(".cac-render-preview.")),
      [],
      "no staging file remains",
    );
  } finally {
    chmodSync(lockedDir, 0o755);
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("cac-render-preview: fallback accepts exactly one converted PDF", () => {
  const fx = makeFixture();
  try {
    const renamed = join(fx.outbox, "renamed.xlsx");
    writeFileSync(renamed, "spreadsheet");
    const renamedRun = runHelper(fx, [renamed], { FAKE_SOFFICE_MODE: "renamed" });
    assert.equal(renamedRun.status, 0, renamedRun.stderr);
    assert.equal(readFileSync(`${renamed}.preview.pdf`, "utf8"), "fake-pdf:renamed.xlsx\n");

    const ambiguous = join(fx.outbox, "ambiguous.xlsx");
    writeFileSync(ambiguous, "spreadsheet");
    const ambiguousRun = runHelper(fx, [ambiguous], { FAKE_SOFFICE_MODE: "ambiguous" });
    assert.notEqual(ambiguousRun.status, 0);
    assert.match(ambiguousRun.stderr, /multiple PDFs/);
    assert.equal(existsSync(`${ambiguous}.preview.pdf`), false);

    const nopdf = join(fx.outbox, "nopdf.xlsx");
    writeFileSync(nopdf, "spreadsheet");
    const nopdfRun = runHelper(fx, [nopdf], { FAKE_SOFFICE_MODE: "nopdf" });
    assert.notEqual(nopdfRun.status, 0);
    assert.match(nopdfRun.stderr, /no PDF/);
    assert.equal(existsSync(`${nopdf}.preview.pdf`), false);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
