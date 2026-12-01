/**
 * Module boundaries for `src/modules/` (epic #4485), checked with plain `bun test`.
 *
 *   1. A file under `src/modules/<name>/` never imports `src/api/` — not even `import type`.
 *      A module receives what it needs from the API layer as parameters (see
 *      `admin-operations/http/operation-history-route.ts`, whose `protect` wrapper the server
 *      passes in). There is no exception list: shared types a module needs live outside `api/`
 *      (`auth/require-real-admin.ts` `RealAdminCandidate`, `shared/errors.ts`).
 *   2. A file under `src/modules/<name>/` imports another module only through
 *      `src/modules/<other>/index.ts`.
 *   3. A file anywhere else in `src/` imports a module only through its `index.ts`.
 *
 * Imports are read with TypeScript's own pre-processor (static, `export ... from`, `import type`,
 * dynamic `import()` and `require`), so comments and strings never count. Package imports are
 * ignored; `@/` is `src/`. A module's own tests sit inside it and follow the same rules.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import ts from "typescript";

const WORKER_ROOT = join(import.meta.dir, "../../..");

interface SourceFile {
  /** Relative to `worker-engine/`, POSIX separators: `src/modules/x/http/route.ts`. */
  path: string;
  source: string;
}

interface BoundaryViolation {
  file: string;
  specifier: string;
  rule: "module-imports-api" | "module-imports-other-module-internals" | "outside-imports-module-internals";
}

/** `src/modules/<name>/...` → `<name>`; `__tests__` and files directly under `src/modules/` are no module. */
function moduleOf(path: string): string | null {
  const name = /^src\/modules\/([^/]+)\//.exec(path)?.[1];
  return name && !name.startsWith("__") ? name : null;
}

function resolveSpecifier(from: string, specifier: string): string | null {
  if (specifier.startsWith("@/")) return posix.normalize(`src/${specifier.slice(2)}`);
  if (specifier.startsWith(".")) return posix.normalize(posix.join(posix.dirname(from), specifier));
  return null;
}

/** A path that is a module's public entry: `src/modules/<name>`, `/index` or `/index.ts`. */
function isModuleIndex(resolved: string, moduleName: string): boolean {
  const rest = resolved.slice(`src/modules/${moduleName}`.length);
  return rest === "" || rest === "/index" || rest === "/index.ts";
}

function findBoundaryViolations(files: readonly SourceFile[]): BoundaryViolation[] {
  const violations: BoundaryViolation[] = [];
  for (const file of files) {
    const own = moduleOf(file.path);
    for (const { fileName: specifier } of ts.preProcessFile(file.source, true, true).importedFiles) {
      const resolved = resolveSpecifier(file.path, specifier);
      if (!resolved) continue;
      if (own && (resolved === "src/api" || resolved.startsWith("src/api/"))) {
        violations.push({ file: file.path, specifier, rule: "module-imports-api" });
        continue;
      }
      const target = /^src\/modules\/([^/]+)/.exec(resolved)?.[1];
      if (!target || target.startsWith("__") || target === own || isModuleIndex(resolved, target)) continue;
      violations.push({
        file: file.path,
        specifier,
        rule: own ? "module-imports-other-module-internals" : "outside-imports-module-internals",
      });
    }
  }
  return violations;
}

function sourceFiles(dir: string, out: SourceFile[] = []): SourceFile[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(?:[cm]?ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      const path = relative(WORKER_ROOT, full).split("\\").join("/");
      const source = readFileSync(full, "utf8");
      // Only a file inside a module, or one that names `modules/`, can break a rule.
      if (moduleOf(path) || source.includes("modules/")) out.push({ path, source });
    }
  }
  return out;
}

describe("module boundaries", () => {
  test("the worker tree has no boundary violation", () => {
    const files = sourceFiles(join(WORKER_ROOT, "src"));
    expect(files.some((file) => moduleOf(file.path) === "admin-operations")).toBe(true);
    expect(findBoundaryViolations(files)).toEqual([]);
  });

  test("catches a module importing the API layer, a type import included", () => {
    const files: SourceFile[] = [
      { path: "src/modules/alpha/http/route.ts", source: 'import { jsonResponse } from "@/api/utils.ts";\n' },
      {
        path: "src/modules/alpha/application/use-case.ts",
        source: 'import type { AuthContext } from "../../../api/middleware/auth.ts";\n',
      },
      { path: "src/modules/alpha/http/lazy.ts", source: 'export const load = () => import("@/api/server.ts");\n' },
    ];
    expect(findBoundaryViolations(files).map((v) => [v.file, v.rule])).toEqual([
      ["src/modules/alpha/http/route.ts", "module-imports-api"],
      ["src/modules/alpha/application/use-case.ts", "module-imports-api"],
      ["src/modules/alpha/http/lazy.ts", "module-imports-api"],
    ]);
  });

  test("catches a module reaching into another module's internals, by alias or relative path", () => {
    const files: SourceFile[] = [
      { path: "src/modules/alpha/application/a.ts", source: 'import { x } from "@/modules/beta/infra/repo.ts";\n' },
      { path: "src/modules/alpha/application/b.ts", source: 'export { y } from "../../beta/domain/y.ts";\n' },
    ];
    expect(findBoundaryViolations(files).map((v) => v.rule)).toEqual([
      "module-imports-other-module-internals",
      "module-imports-other-module-internals",
    ]);
  });

  test("catches code outside the modules importing a module's internals", () => {
    const files: SourceFile[] = [
      { path: "src/api/server.ts", source: 'import { h } from "@/modules/beta/http/route.ts";\n' },
    ];
    expect(findBoundaryViolations(files)).toEqual([
      {
        file: "src/api/server.ts",
        specifier: "@/modules/beta/http/route.ts",
        rule: "outside-imports-module-internals",
      },
    ]);
  });

  test("allows own internals, another module's index, shared code, packages, and comments that mention the API", () => {
    const files: SourceFile[] = [
      {
        path: "src/modules/alpha/application/ok.ts",
        source: [
          'import { a } from "../domain/a.ts";',
          'import { b } from "@/modules/alpha/infra/b.ts";',
          'import { c } from "@/modules/beta/index.ts";',
          'import { d } from "../../beta";',
          'import { e } from "@/shared/errors.ts";',
          'import pg from "pg";',
          '// import { f } from "@/api/utils.ts";',
          'const note = "@/api/server.ts";',
        ].join("\n"),
      },
      { path: "src/api/server.ts", source: 'import { g } from "@/modules/beta/index.ts";\n' },
    ];
    expect(findBoundaryViolations(files)).toEqual([]);
  });
});
