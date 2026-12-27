// CAC-98: cac-render-preview helper installed by the
// python-documents-data setup script renders a PDF preview beside
// each Office document inside an outbox directory.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
  const outbox = join(workspace, "outbox");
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
  extractHelper();
  assert.ok(text.includes("$SUDO tee /usr/local/bin/cac-render-preview"), "helper installs to /usr/local/bin");
  assert.ok(text.includes("command -v cac-render-preview >/dev/null"), "fail-loud check names the helper");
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
    assert.equal(xlsxRun.stdout.trim(), xlsxPreview);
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
