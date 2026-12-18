// Unified-diff parsing for the dashboard Files changed section (ENC-1014).
// Pure and self-contained (no imports, no module-scope state) so it bundles
// into the web bundle exactly like dashboard-format helpers do.

export type ParsedDiffLineKind = "context" | "add" | "del" | "hunk";

export interface ParsedDiffLine {
  kind: ParsedDiffLineKind;
  text: string;
}

export type ParsedDiffFileStatus = "added" | "deleted" | "modified";

export interface ParsedDiffFile {
  path: string;
  /** Previous path, present only when the file was renamed (old path differs from path). */
  oldPath?: string;
  status: ParsedDiffFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  lines: ParsedDiffLine[];
}

/** Display word for a parsed file status in the Files changed list. */
export const DIFF_STATUS_WORD: Record<ParsedDiffFileStatus, string> = {
  added: "Added",
  deleted: "Deleted",
  modified: "Modified",
};

const C_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/** Index of the closing quote of a git-quoted path starting at `start`, or -1. */
function scanQuotedEnd(s: string, start: number): number {
  for (let i = start + 1; i < s.length; i++) {
    if (s[i] === "\\") {
      i++;
      continue;
    }
    if (s[i] === '"') return i;
  }
  return -1;
}

/**
 * Decode the inside of a git C-style quoted path. Git quotes non-ASCII
 * bytes as octal escapes (e.g. `"a/caf\303\251.ts"` for café.ts), so the
 * escapes are decoded to bytes first and the bytes decoded as UTF-8.
 * Falls back to the raw inner text when the bytes are not valid UTF-8.
 */
function decodeGitQuoted(inner: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const pushText = (text: string) => {
    for (const b of encoder.encode(text)) bytes.push(b);
  };
  for (let i = 0; i < inner.length; ) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (next >= "0" && next <= "7") {
        let value = 0;
        let j = i + 1;
        let count = 0;
        while (count < 3 && j < inner.length && inner[j] >= "0" && inner[j] <= "7") {
          value = value * 8 + (inner[j].charCodeAt(0) - 48);
          j++;
          count++;
        }
        bytes.push(value & 0xff);
        i = j;
        continue;
      }
      const escaped = C_ESCAPES[next];
      if (escaped !== undefined) {
        bytes.push(escaped);
      } else {
        pushText(next);
      }
      i += 2;
      continue;
    }
    const text = String.fromCodePoint(inner.codePointAt(i)!);
    pushText(text);
    i += text.length;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return inner;
  }
}

/** Remove git path quoting (C-style, including octal byte escapes) when present. */
export function unquoteDiffPath(p: string): string {
  const t = p.trim();
  if (t.length >= 2 && t.charAt(0) === '"' && t.charAt(t.length - 1) === '"') {
    const inner = t.slice(1, -1);
    if (/\\u[0-9a-fA-F]{4}/.test(inner)) {
      try {
        const parsed = JSON.parse(t);
        if (typeof parsed === "string") return parsed;
      } catch {
        return inner;
      }
    }
    return decodeGitQuoted(inner);
  }
  return t;
}

function stripPrefix(p: string, prefix: string): string {
  let t = unquoteDiffPath(p.split("\t")[0]);
  if (t.startsWith(prefix)) t = t.slice(prefix.length);
  return t;
}

/** Parse the `a/X b/Y` pair from a `diff --git` header line. */
export function parseGitHeader(line: string): { oldPath: string; newPath: string } | null {
  const rest = line.slice("diff --git ".length).trim();
  if (!rest) return null;
  if (rest.charAt(0) === '"') {
    const firstEnd = scanQuotedEnd(rest, 0);
    if (firstEnd === -1) return null;
    const remainder = rest.slice(firstEnd + 1);
    const newPart = remainder.startsWith(" ") ? remainder.slice(1) : remainder;
    return {
      oldPath: stripPrefix(rest.slice(0, firstEnd + 1), "a/"),
      newPath: stripPrefix(newPart, "b/"),
    };
  }
  const sep = rest.indexOf(" b/");
  if (sep === -1) {
    const sep2 = rest.indexOf(" ");
    if (sep2 === -1) return null;
    return { oldPath: stripPrefix(rest.slice(0, sep2), "a/"), newPath: stripPrefix(rest.slice(sep2 + 1), "b/") };
  }
  return { oldPath: stripPrefix(rest.slice(0, sep), "a/"), newPath: stripPrefix(rest.slice(sep + 1), "b/") };
}

/**
 * Split a binary-files body (`X and Y`) into its two path tokens, honoring
 * git quoting: a quoted first path may itself contain " and ", so the split
 * happens after its closing quote instead of at the first " and ".
 */
export function splitParsedDiffPath(body: string): [string, string] | null {
  if (body.charAt(0) === '"') {
    const end = scanQuotedEnd(body, 0);
    if (end === -1) return null;
    const rest = body.slice(end + 1);
    if (!rest.startsWith(" and ")) return null;
    return [body.slice(0, end + 1), rest.slice(5)];
  }
  const sep = body.indexOf(" and ");
  if (sep === -1) return null;
  return [body.slice(0, sep), body.slice(sep + 5)];
}

interface DraftDiffFile {
  oldPath: string;
  newPath: string;
  added: boolean;
  deleted: boolean;
  oldIsDevNull: boolean;
  newIsDevNull: boolean;
  binary: boolean;
  additions: number;
  deletions: number;
  lines: ParsedDiffLine[];
  inHunks: boolean;
}

function startDraft(drafts: DraftDiffFile[]): DraftDiffFile {
  const draft: DraftDiffFile = {
    oldPath: "",
    newPath: "",
    added: false,
    deleted: false,
    oldIsDevNull: false,
    newIsDevNull: false,
    binary: false,
    additions: 0,
    deletions: 0,
    lines: [],
    inHunks: false,
  };
  drafts.push(draft);
  return draft;
}

/** Apply a `Binary files X and Y differ` body to a draft (quoted paths included). */
function consumeBinaryBody(file: DraftDiffFile, body: string): void {
  file.binary = true;
  const split = splitParsedDiffPath(body);
  if (!split) return;
  const left = stripPrefix(split[0], "a/");
  const right = stripPrefix(split[1], "b/");
  if (left !== "/dev/null") file.oldPath = left;
  else file.oldIsDevNull = true;
  if (right !== "/dev/null") file.newPath = right;
  else file.newIsDevNull = true;
}

/** Apply one pre-hunk header line (modes, rename/copy, ---/+++, @@) to a draft. */
function consumeHeaderLine(file: DraftDiffFile, line: string): void {
  if (line.startsWith("new file mode")) {
    file.added = true;
  } else if (line.startsWith("deleted file mode")) {
    file.deleted = true;
  } else if (line.startsWith("GIT binary patch")) {
    file.binary = true;
  } else if (line.startsWith("rename from ")) {
    file.oldPath = stripPrefix(line.slice("rename from ".length), "a/");
  } else if (line.startsWith("rename to ")) {
    file.newPath = stripPrefix(line.slice("rename to ".length), "b/");
  } else if (line.startsWith("copy from ")) {
    file.oldPath = stripPrefix(line.slice("copy from ".length), "a/");
  } else if (line.startsWith("copy to ")) {
    file.newPath = stripPrefix(line.slice("copy to ".length), "b/");
  } else if (line.startsWith("--- ")) {
    const p = stripPrefix(line.slice(4), "a/");
    if (p === "/dev/null") file.oldIsDevNull = true;
    else if (p) file.oldPath = p;
  } else if (line.startsWith("+++ ")) {
    const p = stripPrefix(line.slice(4), "b/");
    if (p === "/dev/null") file.newIsDevNull = true;
    else if (p) file.newPath = p;
  } else if (line.startsWith("@@")) {
    file.inHunks = true;
    file.lines.push({ kind: "hunk", text: line });
  }
}

/** Apply one hunk-body line to a draft, counting +/- lines (never headers). */
function consumeHunkLine(file: DraftDiffFile, line: string): void {
  if (line.startsWith("@@")) {
    file.lines.push({ kind: "hunk", text: line });
  } else if (line.startsWith("+")) {
    file.additions += 1;
    file.lines.push({ kind: "add", text: line });
  } else if (line.startsWith("-")) {
    file.deletions += 1;
    file.lines.push({ kind: "del", text: line });
  } else if (line.startsWith("\\")) {
    // "\ No newline at end of file" marker: metadata, not a content line.
    return;
  } else {
    file.lines.push({ kind: "context", text: line });
  }
}

/** Derive the public file entry (status, display path, rename oldPath) from a draft. */
function finalizeDraft(d: DraftDiffFile): ParsedDiffFile {
  const added = d.added || d.oldIsDevNull;
  const deleted = d.deleted || d.newIsDevNull;
  const status: ParsedDiffFileStatus = added ? "added" : deleted ? "deleted" : "modified";
  let path = d.newPath || d.oldPath;
  if (status === "deleted" && d.oldPath) path = d.oldPath;
  const file: ParsedDiffFile = {
    path,
    status,
    additions: d.additions,
    deletions: d.deletions,
    binary: d.binary,
    lines: d.lines,
  };
  if (d.oldPath && d.oldPath !== path && !added) file.oldPath = d.oldPath;
  return file;
}

/**
 * Parse unified git diff text into per-file entries (ENC-1014). Handles
 * `diff --git a/X b/Y` headers, new/deleted file modes, ---/+++ lines
 * (including /dev/null), rename/copy from-to lines, and binary files
 * (flagged with no hunks). Addition/deletion counts cover hunk body lines
 * only, never the +++/--- header lines. Lines before the first @@ of a
 * file are headers, not counts. Empty input returns []. CRLF input is
 * tolerated. Pure and self-contained (no module-scope state).
 */
export function parseUnifiedDiff(diffText: string | null | undefined): ParsedDiffFile[] {
  if (typeof diffText !== "string" || !diffText.trim()) return [];

  const drafts: DraftDiffFile[] = [];
  let current: DraftDiffFile | null = null;

  const rawLines = diffText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      current = startDraft(drafts);
      const parsed = parseGitHeader(line);
      if (parsed) {
        current.oldPath = parsed.oldPath;
        current.newPath = parsed.newPath;
      }
      continue;
    }
    if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      const file: DraftDiffFile = current ?? startDraft(drafts);
      current = file;
      consumeBinaryBody(file, line.slice("Binary files ".length, line.length - " differ".length));
      continue;
    }
    if (!current) {
      if (line.startsWith("--- ")) current = startDraft(drafts);
      else continue;
    }
    const file = current;
    if (!file.inHunks) {
      consumeHeaderLine(file, line);
      continue;
    }
    consumeHunkLine(file, line);
  }

  return drafts.map(finalizeDraft);
}
