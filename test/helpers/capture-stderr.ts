// Shared process.stderr capture for tests: installs a write hook that
// appends each chunk (as a string) to `lines` and returns a restore
// function. By default chunks are swallowed (the hook returns true);
// pass { forward: true } to also forward each chunk to the original
// stderr write, preserving its return value. Callers restore in a
// finally block, exactly as the inline copies did.

export function captureStderr(lines: string[], opts?: { forward?: boolean }): () => void {
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    lines.push(String(chunk));
    return opts?.forward ? (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest) : true;
  });
  return () => { process.stderr.write = originalWrite; };
}
