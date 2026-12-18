import { DIFF_STATUS_WORD, type ParsedDiffFile } from "../../dashboard-diff.js";
import type { FallbackFileGroup } from "../../dashboard-format.js";
import { Chevron } from "./Chevron.js";
import { TimeDisplay } from "./TimeDisplay.js";

export interface SessionFilesPanelProps {
  /** Per-file entries parsed from the captured diff (empty in fallback mode). */
  parsedDiffFiles: ParsedDiffFile[];
  /** Successful write/edit groups shown when no diff was recorded. */
  fallbackGroups: FallbackFileGroup[];
  truncated: boolean;
  expandedDiffFiles: ReadonlySet<string>;
  onToggleDiffFile: (key: string) => void;
}

/** Stable expansion/React key for a diff file row: paths only, never array position. */
export function diffFileKey(file: Pick<ParsedDiffFile, "oldPath" | "path">): string {
  return `${file.oldPath ?? ""}->${file.path}`;
}

/**
 * "Files changed" section of the session detail page (ENC-1014): the
 * captured-diff file list when a diff exists, otherwise the grouped
 * successful write/edit calls. Renders nothing when neither is present.
 */
export function SessionFilesPanel({
  parsedDiffFiles,
  fallbackGroups,
  truncated,
  expandedDiffFiles,
  onToggleDiffFile,
}: SessionFilesPanelProps) {
  if (parsedDiffFiles.length === 0 && fallbackGroups.length === 0) return null;
  return (
    <section>
      <h2>Files changed</h2>
      <div className="body">
        {parsedDiffFiles.length > 0 ? (
          <>
            {truncated && <p className="muted small diff-note">Diff truncated at capture.</p>}
            <div>
              {parsedDiffFiles.map((file) => {
                const fileKey = diffFileKey(file);
                const expanded = expandedDiffFiles.has(fileKey);
                return (
                  <div key={fileKey} className="diff-file">
                    <button
                      type="button"
                      className="diff-file-toggle"
                      aria-expanded={expanded}
                      onClick={() => onToggleDiffFile(fileKey)}
                    >
                      <Chevron className="row-chevron diff-chevron" />
                      <span className="diff-file-path mono">
                        {file.oldPath && (
                          <>
                            <span>{file.oldPath}</span>
                            <span className="muted" aria-hidden="true">{" -> "}</span>
                          </>
                        )}
                        <span>{file.path}</span>
                      </span>
                      <span className="muted small">{DIFF_STATUS_WORD[file.status]}</span>
                      {file.binary ? (
                        <span className="muted small">Binary file</span>
                      ) : (
                        <span className="diff-counts small">
                          <span className="exit-ok">{`+${file.additions}`}</span>{" "}
                          <span className="exit-fail">{`-${file.deletions}`}</span>
                        </span>
                      )}
                    </button>
                    {expanded && (
                      <div className="diff-block mono">
                        {file.binary ? (
                          <div className="diff-line diff-context">Binary file</div>
                        ) : (
                          file.lines.map((line, lineIdx) => (
                            <div key={lineIdx} className={`diff-line diff-${line.kind}`}>
                              {line.text ? line.text : " "}
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          <>
            <p className="muted small diff-note">No diff was recorded for this session.</p>
            <div>
              {fallbackGroups.map((group) => (
                <div key={group.path} className="call diff-fallback-row">
                  <span className="diff-file-path mono">{group.path}</span>
                  <span className="meta">
                    {`  · ${group.edits} ${group.edits === 1 ? "edit" : "edits"} · `}
                    <TimeDisplay iso={group.mostRecent} includeRelative />
                  </span>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
