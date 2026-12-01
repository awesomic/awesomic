/**
 * Radix keeps `originalBodyPointerEvents` and its open-layer registry in module
 * scope (`@radix-ui/react-dismissable-layer`). Two physical copies of that
 * package therefore mean two registries that cannot see each other: a modal
 * Dialog mounted while a DropdownMenu from the *other* copy already holds
 * `body { pointer-events: none }` records `none` as the pristine value and
 * restores it on close, so the whole page stops taking clicks until reload.
 *
 * bun installs a second physical copy of a package whenever two dependents
 * disagree on its version, so "one resolved version per package" and "no nested
 * install path" are the same invariant read two ways. The root workspace lock
 * carries it: CI, local dev and `ui/Dockerfile` all install from it.
 */

export interface RadixInstanceReport {
  /** Package name -> every resolved version, for packages resolved more than once. */
  multiVersion: Record<string, string[]>;
  /** Install paths that nest a second physical copy, e.g. `cmdk/@radix-ui/react-id`. */
  nestedPaths: string[];
  /** Distinct `@radix-ui/*` packages the lockfile resolved; 0 means the parse missed. */
  packagesSeen: number;
}

/** `"@radix-ui/react-dialog@1.1.20"` — a resolution key, name and version in one string. */
const RESOLUTION = /"(@radix-ui\/[a-z0-9-]+)@(\d+\.\d+\.\d+[^"]*)"/g;
/** `"cmdk/@radix-ui/react-id": [...]` — a dependent-scoped, i.e. nested, install. */
const NESTED_INSTALL = /"([a-z@][a-zA-Z0-9@/._-]*\/@radix-ui\/[a-z0-9-]+)":/g;

export function findRadixInstances(lockText: string): RadixInstanceReport {
  const versions = new Map<string, Set<string>>();
  for (const [, name, version] of lockText.matchAll(RESOLUTION)) {
    const seen = versions.get(name) ?? new Set<string>();
    seen.add(version);
    versions.set(name, seen);
  }

  const multiVersion: Record<string, string[]> = {};
  for (const [name, seen] of versions) {
    if (seen.size > 1) multiVersion[name] = [...seen].sort();
  }

  return {
    multiVersion,
    nestedPaths: [...lockText.matchAll(NESTED_INSTALL)].map(([, path]) => path).sort(),
    packagesSeen: versions.size,
  };
}

/** One line per problem, ready to print; empty when the tree holds a single copy of everything. */
export function describeRadixInstances(report: RadixInstanceReport): string[] {
  return [
    ...Object.entries(report.multiVersion).map(([name, found]) => `${name} resolved to ${found.join(" and ")}`),
    ...report.nestedPaths.map((path) => `${path} is a nested second copy`),
  ];
}
