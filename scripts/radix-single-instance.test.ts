import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describeRadixInstances, findRadixInstances } from "./radix-single-instance";

const repoRoot = resolve(import.meta.dir, "..");
const LOCKFILES = ["bun.lock"] as const;

/** A lockfile fragment in bun's shape: resolution keys, then a nested install path. */
function lock(entries: string[]): string {
  return `{"lockfileVersion": 1, "packages": {\n${entries.join(",\n")}\n}}`;
}

describe("radix duplicate detection", () => {
  // Without this pair the suite below could pass on a lockfile it failed to
  // parse: zero findings would read as a healthy tree either way.
  test("reports a package resolved to two versions", () => {
    const report = findRadixInstances(
      lock([
        '"@radix-ui/react-dismissable-layer": ["@radix-ui/react-dismissable-layer@1.1.16", "", {}, "sha512-x"]',
        '"@radix-ui/react-dialog/@radix-ui/react-dismissable-layer": ["@radix-ui/react-dismissable-layer@1.1.19", "", {}, "sha512-y"]',
      ]),
    );

    expect(report.multiVersion).toEqual({ "@radix-ui/react-dismissable-layer": ["1.1.16", "1.1.19"] });
    expect(report.nestedPaths).toEqual(["@radix-ui/react-dialog/@radix-ui/react-dismissable-layer"]);
    expect(describeRadixInstances(report)).toEqual([
      "@radix-ui/react-dismissable-layer resolved to 1.1.16 and 1.1.19",
      "@radix-ui/react-dialog/@radix-ui/react-dismissable-layer is a nested second copy",
    ]);
  });

  test("a nested copy at the same version is still a second copy", () => {
    // Two dependents can land on one version and still get separate physical
    // directories; the bundler keys modules by path, so this is the production
    // failure shape even though no version disagrees.
    const report = findRadixInstances(
      lock([
        '"@radix-ui/react-dismissable-layer": ["@radix-ui/react-dismissable-layer@1.1.16", "", {}, "sha512-x"]',
        '"cmdk/@radix-ui/react-dismissable-layer": ["@radix-ui/react-dismissable-layer@1.1.16", "", {}, "sha512-x"]',
      ]),
    );

    expect(report.multiVersion).toEqual({});
    expect(report.nestedPaths).toEqual(["cmdk/@radix-ui/react-dismissable-layer"]);
  });

  test("a single hoisted copy reports nothing", () => {
    const report = findRadixInstances(
      lock(['"@radix-ui/react-dismissable-layer": ["@radix-ui/react-dismissable-layer@1.1.16", "", {}, "sha512-x"]']),
    );

    expect(describeRadixInstances(report)).toEqual([]);
    expect(report.packagesSeen).toBe(1);
  });
});

describe.each(LOCKFILES)("%s holds one copy of every @radix-ui package", (lockfile) => {
  const report = findRadixInstances(readFileSync(resolve(repoRoot, lockfile), "utf8"));

  // Upper bound: a lockfile that parsed to nothing would satisfy every
  // assertion below. The UI pulls the whole Radix surface through `radix-ui`,
  // so the real count is far above this floor.
  test("resolves the Radix surface at all", () => {
    expect(report.packagesSeen).toBeGreaterThan(20);
  });

  test("resolves each package exactly once", () => {
    expect(describeRadixInstances(report)).toEqual([]);
  });
});

test("the shipped UI image installs from the lockfile", () => {
  // The bundle the deploy serves is built by this Dockerfile. A floating
  // install resolves Radix fresh at image-build time, which is how two parallel
  // trees reached production while every lane here stayed green.
  const dockerfile = readFileSync(resolve(repoRoot, "ui/Dockerfile"), "utf8");

  expect(dockerfile).toContain("bun install --frozen-lockfile");
});
