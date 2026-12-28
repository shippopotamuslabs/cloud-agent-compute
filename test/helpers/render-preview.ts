// Shared cac-render-preview fixture bits (CAC-98/CAC-99): marker
// extraction from the curated setup script, plus the fake soffice
// the suites install on PATH. This helper sits one directory
// deeper than a suite, so repo paths resolve with ../../../.

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SETUP_SCRIPT = "docs/curated-environments/python-documents-data.sh";
export const BEGIN_MARKER = "# BEGIN cac-render-preview";
export const END_MARKER = "# END cac-render-preview";
export const HEREDOC_DELIM = "CAC_RENDER_PREVIEW_EOF";

/** Read a repo-root-relative file as utf8. */
export function repoFileText(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../${relPath}`, import.meta.url)), "utf8");
}

/** Extract a helper body from one setup script heredoc between markers. */
export function extractHeredocHelper(
  scriptRelPath: string,
  beginMarker: string,
  endMarker: string,
  delim: string,
): string {
  const lines = repoFileText(scriptRelPath).split("\n");
  const beginIndexes = lines.flatMap((line, i) => (line === beginMarker ? [i] : []));
  const endIndexes = lines.flatMap((line, i) => (line === endMarker ? [i] : []));
  assert.equal(beginIndexes.length, 1, "setup script has one BEGIN marker");
  assert.equal(endIndexes.length, 1, "setup script has one END marker");
  const block = lines.slice(beginIndexes[0] + 1, endIndexes[0]);
  const heredocStart = block.findIndex((line) => line.includes(`<<'${delim}'`));
  assert.notEqual(heredocStart, -1, "setup script has the quoted heredoc start");
  const heredocEnd = block.findIndex((line, i) => i > heredocStart && line === delim);
  assert.notEqual(heredocEnd, -1, "setup script has the heredoc end line");
  return `${block.slice(heredocStart + 1, heredocEnd).join("\n")}\n`;
}

/** Extract the render-preview helper body from the setup script heredoc. */
export function extractHelper(): string {
  return extractHeredocHelper(SETUP_SCRIPT, BEGIN_MARKER, END_MARKER, HEREDOC_DELIM);
}

export const FAKE_SOFFICE = `#!/bin/bash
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

/** Install the fake soffice executable into a bin directory. */
export function writeFakeSoffice(binDir: string): void {
  mkdirSync(binDir, { recursive: true });
  const soffice = join(binDir, "soffice");
  writeFileSync(soffice, FAKE_SOFFICE);
  chmodSync(soffice, 0o755);
}
