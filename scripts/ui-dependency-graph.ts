/**
 * The UI that ships is the UI CI tested only if both install the same packages.
 * `ui/Dockerfile` and CI both install from the root `bun.lock`; this reads what an
 * install actually put on disk for the `ui` workspace and checks it against that lock.
 *
 *   bun scripts/ui-dependency-graph.ts                 check this checkout's install
 *   bun scripts/ui-dependency-graph.ts --print         also print the graph, one `name@version` per line
 *                                                      (per-platform native builds left out)
 *   bun scripts/ui-dependency-graph.ts --root <dir>    check another install (e.g. inside the UI image)
 *
 * CI prints the graph from its own install and from the built image and diffs the two,
 * so any difference between what CI tests and what ships fails the build.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** Families whose module-scoped state breaks when two copies load (see radix-single-instance.ts). */
export const SINGLE_COPY_FAMILIES = [/^react$/, /^react-dom$/, /^@radix-ui\//] as const;

interface Manifest {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  os?: string[];
  cpu?: string[];
  libc?: string[];
}

function readManifest(dir: string): Manifest {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
}

/** Node's lookup: `<ancestor>/node_modules/<name>` for every ancestor not itself named node_modules. */
function locate(fromDir: string, name: string): string | undefined {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    if (basename(dir) !== "node_modules") {
      const candidate = join(dir, "node_modules", name);
      if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * Every package reachable from the workspace's dependencies and devDependencies (the build
 * needs both), as sorted unique `name@version`, plus `instances`: one `name@version` per
 * physical package directory, so two copies of one version stay visible. A required dependency that is missing, or
 * installed outside its declared range, is reported; a missing optional or optional-peer
 * dependency is skipped, as Node would. bun does not re-check ranges on `--frozen-lockfile`,
 * so a hand-edited lock can install a version its dependent never accepted.
 */
export function readInstalledGraph(
  workspaceDir: string,
  overrides: Record<string, string> = {},
): { graph: string[]; instances: string[]; platformSpecific: string[]; missing: string[]; outOfRange: string[] } {
  const root = readManifest(workspaceDir);
  const seen = new Set<string>();
  const graph = new Set<string>();
  const instances: string[] = [];
  const platformSpecific = new Set<string>();
  const missing = new Set<string>();
  const outOfRange = new Set<string>();
  // `range` is checked for dependencies only: an unmet peer range is a warning bun allows on purpose.
  const queue: Array<{ from: string; name: string; optional: boolean; range?: string }> = [];

  const enqueue = (from: string, manifest: Manifest, includeDev: boolean) => {
    const optionalPeers = manifest.peerDependenciesMeta ?? {};
    const required = { ...manifest.dependencies, ...(includeDev ? manifest.devDependencies : {}) };
    for (const [name, range] of Object.entries(required)) queue.push({ from, name, optional: false, range });
    for (const [name, range] of Object.entries(manifest.optionalDependencies ?? {})) {
      queue.push({ from, name, optional: true, range });
    }
    for (const name of Object.keys(manifest.peerDependencies ?? {})) {
      queue.push({ from, name, optional: optionalPeers[name]?.optional === true });
    }
  };

  enqueue(workspaceDir, root, true);
  while (queue.length > 0) {
    const { from, name, optional, range } = queue.shift() as (typeof queue)[number];
    const dir = locate(from, name);
    if (!dir) {
      if (!optional) missing.add(`${name} (required from ${from})`);
      continue;
    }
    const manifest = readManifest(dir);
    // A root `overrides` pin replaces the dependent's range on purpose (security pins, Radix dedupe).
    const wanted = overrides[name] ?? range;
    if (wanted && isSemverRange(wanted) && !Bun.semver.satisfies(manifest.version ?? "", wanted)) {
      outOfRange.add(`${name}@${manifest.version} does not satisfy ${wanted} (required from ${from})`);
    }
    if (seen.has(dir)) continue;
    seen.add(dir);
    const id = `${manifest.name ?? name}@${manifest.version ?? "?"}`;
    graph.add(id);
    instances.push(id);
    if (manifest.os || manifest.cpu || manifest.libc) platformSpecific.add(id);
    enqueue(dir, manifest, false);
  }

  return {
    graph: [...graph].sort(),
    instances: instances.sort(),
    platformSpecific: [...platformSpecific].sort(),
    missing: [...missing].sort(),
    outOfRange: [...outOfRange].sort(),
  };
}

/** Workspace, alias, git, file and URL specifiers carry no version range to check. */
function isSemverRange(range: string): boolean {
  return !/^(workspace:|npm:|file:|link:|git|github:|https?:)/.test(range) && !range.includes("/");
}

/** Every `name@version` the lock resolves; bun stores it as the first element of each package entry. */
export function lockedVersions(lockText: string): Set<string> {
  const lock = JSON.parse(lockText.replace(/,(\s*[}\]])/g, "$1")) as { packages?: Record<string, unknown[]> };
  const out = new Set<string>();
  for (const entry of Object.values(lock.packages ?? {})) {
    if (typeof entry[0] === "string") out.add(entry[0]);
  }
  return out;
}

function splitId(id: string): [string, string] {
  const at = id.lastIndexOf("@");
  return [id.slice(0, at), id.slice(at + 1)];
}

/**
 * One line per problem; empty when the install matches the lock and holds one copy of each
 * watched family. `instances` has one entry per physical package directory: a bundler keys
 * modules by path, so two directories at the same version are still two module instances.
 */
export function findGraphProblems(instances: string[], locked: Set<string>): string[] {
  const problems: string[] = [];
  const copies = new Map<string, string[]>();
  for (const id of new Set(instances)) {
    if (!locked.has(id)) problems.push(`${id} is installed but the root bun.lock does not resolve it`);
  }
  for (const id of instances) {
    const [name, version] = splitId(id);
    copies.set(name, [...(copies.get(name) ?? []), version]);
  }
  for (const [name, found] of copies) {
    if (found.length > 1 && SINGLE_COPY_FAMILIES.some((family) => family.test(name))) {
      problems.push(`${name} is installed ${found.length} times (${found.join(", ")}); it must load once`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const rootFlag = args.indexOf("--root");
  const repoRoot = resolve(rootFlag >= 0 ? (args[rootFlag + 1] ?? ".") : join(import.meta.dir, ".."));
  const rootManifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    overrides?: Record<string, string>;
  };
  const { graph, instances, platformSpecific, missing, outOfRange } = readInstalledGraph(
    join(repoRoot, "ui"),
    rootManifest.overrides,
  );
  const problems = [
    ...missing.map((entry) => `${entry} is not installed`),
    ...outOfRange,
    ...findGraphProblems(instances, lockedVersions(readFileSync(join(repoRoot, "bun.lock"), "utf8"))),
  ];
  if (graph.length === 0) problems.push("no ui dependencies found; is the install missing?");

  // Native builds (esbuild, rollup, …) differ by host on purpose: the Alpine image gets musl
  // binaries, a CI runner glibc ones. Their version is pinned by the package that pulls them in.
  const portable = graph.filter((id) => !platformSpecific.includes(id));
  if (args.includes("--print")) console.log(portable.join("\n"));
  if (problems.length > 0) {
    console.error(`ui dependency graph does not match bun.lock:\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }
  console.error(`ui dependency graph: ${graph.length} packages, all resolved by bun.lock`);
}
