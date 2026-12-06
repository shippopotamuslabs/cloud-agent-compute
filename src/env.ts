// Environment variable helpers.

/**
 * Resolve an environment variable with a deprecated fallback name.
 * The primary variable wins when both are set and non-empty. When only the
 * deprecated variable is set and non-empty, logs a single-line deprecation
 * notice and returns its value.
 */
export function resolveEnvWithDeprecation(
  env: NodeJS.ProcessEnv,
  primary: string,
  deprecated: string,
  warn: (msg: string) => void = (msg) => process.stderr.write(`${msg}\n`),
): string | undefined {
  const primaryVal = env[primary];
  if (primaryVal !== undefined && primaryVal !== "") return primaryVal;
  const deprecatedVal = env[deprecated];
  if (deprecatedVal !== undefined && deprecatedVal !== "") {
    warn(`[cac] deprecation: ${deprecated} is deprecated; rename it to ${primary}`);
    return deprecatedVal;
  }
  return undefined;
}
