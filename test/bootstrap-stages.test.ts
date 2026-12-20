// Unit tests for ENC-1079 stage timing: marker parsing, boundary
// computation, timing-line parsing, and fold payload sanitizing.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseBootstrapStageTimings,
  parseStageMarkers,
  sanitizeStageTimings,
  stageBoundaries,
} from "../src/bootstrap-stages.js";

void test("parseStageMarkers reads cac-stage comments in file order and ignores lookalikes", () => {
  const script = [
    "#!/bin/bash",
    "# cac-stage: jdk",
    "echo a",
    "  # cac-stage: android-sdk  ",
    "echo b",
    "# cac-stage:bad-name!",
    "#cac-stage: glued",
    "echo '# cac-stage: in-string'",
    "# cac-stage: gradle_warm-up",
  ].join("\n");
  assert.deepEqual(parseStageMarkers(script), [
    { line: 2, name: "jdk" },
    { line: 4, name: "android-sdk" },
    { line: 7, name: "glued" },
    { line: 9, name: "gradle_warm-up" },
  ]);
});

void test("stageBoundaries: no markers means one script stage at line 0", () => {
  assert.deepEqual(stageBoundaries("#!/bin/bash\necho hi\n"), [{ line: 0, name: "script" }]);
});

void test("stageBoundaries: commands before the first marker form the preamble", () => {
  const script = ["#!/bin/bash", "set -e", "# cac-stage: main", "echo go"].join("\n");
  assert.deepEqual(stageBoundaries(script), [
    { line: 0, name: "preamble" },
    { line: 3, name: "main" },
  ]);
});

void test("stageBoundaries: a marker on line 1 leaves no preamble", () => {
  const script = ["# cac-stage: only", "echo go"].join("\n");
  assert.deepEqual(stageBoundaries(script), [{ line: 1, name: "only" }]);
});

void test("parseStageMarkers skips marker-shaped lines inside heredocs and function bodies", () => {
  const script = [
    "#!/bin/bash",
    "# cac-stage: real",
    "cat > template.txt <<'EOF'",
    "# cac-stage: heredoc-phantom",
    "some template text",
    "EOF",
    "helper() {",
    "  # cac-stage: function-phantom",
    "  echo hi",
    "}",
    "cat > other.txt <<-PLAIN",
    "# cac-stage: second-phantom",
    "PLAIN",
    "# cac-stage: also-real",
    "echo go",
  ].join("\n");
  assert.deepEqual(parseStageMarkers(script), [
    { line: 2, name: "real" },
    { line: 14, name: "also-real" },
  ]);
});

void test("parseBootstrapStageTimings dedupes a repeated start for the open stage", () => {
  const text = [
    'CAC_STAGE\t{"stage":"jdk","event":"start","ms":1000}',
    'CAC_STAGE\t{"stage":"jdk","event":"start","ms":1050}',
    'CAC_STAGE\t{"stage":"jdk","event":"end","ms":1600,"exit_code":0}',
  ].join("\n");
  assert.deepEqual(parseBootstrapStageTimings(text, FALLBACK), [
    { stage: "jdk", start_ms: 1000, end_ms: 1600, duration_ms: 600, exit_code: 0 },
  ]);
});

const FALLBACK = { endMs: 10_000, exitCode: 42 };

void test("parseBootstrapStageTimings pairs start/end lines into durations", () => {
  const text = [
    'CAC_STAGE\t{"stage":"jdk","event":"start","ms":1000}',
    'CAC_STAGE\t{"stage":"jdk","event":"end","ms":1600,"exit_code":0}',
    'CAC_STAGE\t{"stage":"sdk","event":"start","ms":1600}',
    'CAC_STAGE\t{"stage":"sdk","event":"end","ms":2000,"exit_code":0}',
    "",
  ].join("\n");
  assert.deepEqual(parseBootstrapStageTimings(text, FALLBACK), [
    { stage: "jdk", start_ms: 1000, end_ms: 1600, duration_ms: 600, exit_code: 0 },
    { stage: "sdk", start_ms: 1600, end_ms: 2000, duration_ms: 400, exit_code: 0 },
  ]);
});

void test("parseBootstrapStageTimings closes a dangling final stage with the fallback", () => {
  const text = [
    'CAC_STAGE\t{"stage":"jdk","event":"start","ms":1000}',
    'CAC_STAGE\t{"stage":"jdk","event":"end","ms":1600,"exit_code":0}',
    'CAC_STAGE\t{"stage":"ndk","event":"start","ms":1700}',
  ].join("\n");
  const stages = parseBootstrapStageTimings(text, FALLBACK);
  assert.equal(stages.length, 2);
  assert.deepEqual(stages[1], {
    stage: "ndk",
    start_ms: 1700,
    end_ms: 10_000,
    duration_ms: 8300,
    exit_code: 42,
  });
});

void test("parseBootstrapStageTimings ignores junk, mismatched ends, and unparseable lines", () => {
  const text = [
    "random stdout noise",
    'CAC_STAGE\t{"stage":"a","event":"start","ms":100}',
    'CAC_STAGE\t{not json',
    'CAC_STAGE\t{"stage":"b","event":"end","ms":150,"exit_code":0}',
    'CAC_STAGE\t{"stage":"a","event":"end","ms":260,"exit_code":7}',
    'CAC_STAGE\t{"stage":"a","event":"start","ms":"NaN"}',
  ].join("\n");
  assert.deepEqual(parseBootstrapStageTimings(text, FALLBACK), [
    { stage: "a", start_ms: 100, end_ms: 260, duration_ms: 160, exit_code: 7 },
  ]);
  assert.deepEqual(parseBootstrapStageTimings("", FALLBACK), []);
});

void test("sanitizeStageTimings validates fold payloads and drops malformed entries", () => {
  assert.equal(sanitizeStageTimings(null), null);
  assert.equal(sanitizeStageTimings("nope"), null);
  assert.deepEqual(sanitizeStageTimings([]), []);
  const out = sanitizeStageTimings([
    { stage: "jdk", start_ms: 1, end_ms: 5, duration_ms: 4, exit_code: 0 },
    { stage: "broken", start_ms: "x", end_ms: 5, duration_ms: 4, exit_code: 0 },
    { stage: "sdk", start_ms: 5, end_ms: 9, duration_ms: 4 },
    "garbage",
  ]);
  assert.deepEqual(out, [
    { stage: "jdk", start_ms: 1, end_ms: 5, duration_ms: 4, exit_code: 0 },
    { stage: "sdk", start_ms: 5, end_ms: 9, duration_ms: 4, exit_code: null },
  ]);
});
