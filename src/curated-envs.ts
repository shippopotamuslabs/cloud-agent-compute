// Curated environments (ENC-806): the operator-published environments
// every tenant may read and run. Sean names additions to this list; the
// allowlist is what keeps every other operator environment (including
// the published Enclave one) operator-only by construction. A slug here
// grants read/run visibility only: decisions and setup stay with the
// environment's owner tenant.

export interface CuratedEnvironment {
  slug: string;
  displayName: string;
}

export const CURATED_ENVIRONMENTS: readonly CuratedEnvironment[] = [
  { slug: "python-documents-data", displayName: "Python (documents & data)" },
  { slug: "node-typescript", displayName: "Node / TypeScript" },
];

export function isCuratedEnvironmentSlug(name: string): boolean {
  return CURATED_ENVIRONMENTS.some((env) => env.slug === name);
}

export function curatedDisplayName(name: string): string | undefined {
  return CURATED_ENVIRONMENTS.find((env) => env.slug === name)?.displayName;
}
