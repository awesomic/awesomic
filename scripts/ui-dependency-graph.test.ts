import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findGraphProblems, lockedVersions, readInstalledGraph } from "./ui-dependency-graph";

const repoRoot = resolve(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "ui-graph-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function writePackage(dir: string, manifest: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
}

/** A hoisted tree: `ui` needs react and a lib that nests its own copy of react. */
function hoistedTree(name: string, nestedReact: string): string {
  const root = join(scratch, name);
  writePackage(join(root, "ui"), { name: "ui", dependencies: { react: "^19.0.0", lib: "1.0.0" } });
  writePackage(join(root, "node_modules", "react"), { name: "react", version: "19.3.0" });
  writePackage(join(root, "node_modules", "lib"), { name: "lib", version: "1.0.0", dependencies: { react: "*" } });
  writePackage(join(root, "node_modules", "lib", "node_modules", "react"), { name: "react", version: nestedReact });
  return root;
}

describe("readInstalledGraph", () => {
  test("follows Node's lookup, including a nested second copy", () => {
    const root = hoistedTree("nested", "19.2.5");
    expect(readInstalledGraph(join(root, "ui")).graph).toEqual(["lib@1.0.0", "react@19.2.5", "react@19.3.0"]);
  });

  test("a nested copy at the same version is a second instance, not a duplicate line folded away", () => {
    const root = hoistedTree("same-version", "19.3.0");
    const { graph, instances } = readInstalledGraph(join(root, "ui"));
    expect(graph).toEqual(["lib@1.0.0", "react@19.3.0"]);
    expect(instances).toEqual(["lib@1.0.0", "react@19.3.0", "react@19.3.0"]);
    expect(findGraphProblems(instances, new Set(graph))).toEqual([
      "react is installed 2 times (19.3.0, 19.3.0); it must load once",
    ]);
  });

  test("follows bun's isolated store through symlinks", () => {
    // bun's isolated linker: ui/node_modules/<name> links into node_modules/.bun/<id>/node_modules/<name>,
    // and a package's own dependencies are siblings inside that same store folder.
    const root = join(scratch, "isolated");
    const store = join(root, "node_modules", ".bun", "lib@1.0.0", "node_modules");
    writePackage(join(root, "ui"), { name: "ui", devDependencies: { lib: "^1.0.0" } });
    writePackage(join(store, "lib"), { name: "lib", version: "1.0.0", dependencies: { "@scope/dep": "^2.0.0" } });
    writePackage(join(store, "@scope", "dep"), { name: "@scope/dep", version: "2.1.0" });
    mkdirSync(join(root, "ui", "node_modules"), { recursive: true });
    symlinkSync(join(store, "lib"), join(root, "ui", "node_modules", "lib"));

    expect(readInstalledGraph(join(root, "ui"))).toEqual({
      graph: ["@scope/dep@2.1.0", "lib@1.0.0"],
      instances: ["@scope/dep@2.1.0", "lib@1.0.0"],
      platformSpecific: [],
      missing: [],
      outOfRange: [],
    });
  });

  test("reports a version outside its range unless a root override pins it", () => {
    const root = join(scratch, "range");
    writePackage(join(root, "ui"), { name: "ui", dependencies: { zustand: "^4.4.0" } });
    writePackage(join(root, "node_modules", "zustand"), { name: "zustand", version: "5.0.15" });

    expect(readInstalledGraph(join(root, "ui")).outOfRange).toEqual([
      `zustand@5.0.15 does not satisfy ^4.4.0 (required from ${join(root, "ui")})`,
    ]);
    expect(readInstalledGraph(join(root, "ui"), { zustand: "5.0.15" }).outOfRange).toEqual([]);
  });

  test("marks native per-platform builds so a cross-host diff can leave them out", () => {
    const root = join(scratch, "platform");
    writePackage(join(root, "ui"), { name: "ui", dependencies: { esbuild: "0.28.1" } });
    writePackage(join(root, "node_modules", "esbuild"), {
      name: "esbuild",
      version: "0.28.1",
      optionalDependencies: { "@esbuild/linux-x64": "0.28.1" },
    });
    writePackage(join(root, "node_modules", "@esbuild", "linux-x64"), {
      name: "@esbuild/linux-x64",
      version: "0.28.1",
      os: ["linux"],
      cpu: ["x64"],
    });

    expect(readInstalledGraph(join(root, "ui")).platformSpecific).toEqual(["@esbuild/linux-x64@0.28.1"]);
  });

  test("a missing required dependency is reported, a missing optional or optional peer is not", () => {
    const root = join(scratch, "missing");
    writePackage(join(root, "ui"), {
      name: "ui",
      dependencies: { gone: "1.0.0" },
      optionalDependencies: { fsevents: "^2.0.0" },
      peerDependencies: { maybe: "*" },
      peerDependenciesMeta: { maybe: { optional: true } },
    });

    expect(readInstalledGraph(join(root, "ui")).missing).toEqual([`gone (required from ${join(root, "ui")})`]);
  });
});

describe("findGraphProblems", () => {
  const locked = new Set(["react@19.3.0", "lib@1.0.0", "left-pad@1.3.0", "left-pad@1.1.0"]);

  test("an install the lock resolves, with one React, is clean", () => {
    expect(findGraphProblems(["lib@1.0.0", "react@19.3.0"], locked)).toEqual([]);
  });

  test("a version the lock never resolved fails: the image installed something CI did not", () => {
    expect(findGraphProblems(["react@19.2.5"], locked)).toEqual([
      "react@19.2.5 is installed but the root bun.lock does not resolve it",
    ]);
  });

  test("two copies of a single-copy family fail; two copies of anything else do not", () => {
    const problems = findGraphProblems(
      ["@radix-ui/react-id@1.1.1", "@radix-ui/react-id@1.1.2", "left-pad@1.1.0", "left-pad@1.3.0"],
      new Set(["@radix-ui/react-id@1.1.1", "@radix-ui/react-id@1.1.2", "left-pad@1.1.0", "left-pad@1.3.0"]),
    );
    expect(problems).toEqual(["@radix-ui/react-id is installed 2 times (1.1.1, 1.1.2); it must load once"]);
  });
});

test("lockedVersions reads bun's lock shape, trailing commas included", () => {
  const lock =
    '{"lockfileVersion": 1, "packages": {\n"react": ["react@19.3.0", "", {}, "sha512-x"],\n"lib/react": ["react@19.2.5", "", {}, "sha512-y"],\n},}';
  expect([...lockedVersions(lock)].sort()).toEqual(["react@19.2.5", "react@19.3.0"]);
});

test("the UI has no lockfile of its own: the root bun.lock is the only authority", () => {
  expect(existsSync(join(repoRoot, "ui", "bun.lock"))).toBe(false);
  expect(readFileSync(join(repoRoot, "ui", "Dockerfile"), "utf8")).toContain("COPY package.json bun.lock ./");
});

// CI's own half of the comparison: the tree this checkout installed matches the lock.
describe.skipIf(!existsSync(join(repoRoot, "node_modules")))("this checkout's install", () => {
  test("every ui package is one bun.lock resolves, in range, with one React and Radix", () => {
    const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    const { graph, instances, missing, outOfRange } = readInstalledGraph(join(repoRoot, "ui"), manifest.overrides);
    const locked = lockedVersions(readFileSync(join(repoRoot, "bun.lock"), "utf8"));

    expect(graph.length).toBeGreaterThan(100);
    expect([...missing, ...outOfRange, ...findGraphProblems(instances, locked)]).toEqual([]);
  });
});
