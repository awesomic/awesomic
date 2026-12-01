import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "..");
const HELPER = "utils/uuid.ts";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

// `crypto.randomUUID` exists only on secure origins; the plain-http local dev
// host is not one, so a direct call throws there. Use `uuid()`/`secureUuid()`.
test("no source file calls crypto.randomUUID outside the uuid helper", () => {
  const offenders = sourceFiles(SRC)
    .map((path) => relative(SRC, path))
    .filter((path) => path !== HELPER && readFileSync(join(SRC, path), "utf8").includes("crypto.randomUUID("));
  expect(offenders).toEqual([]);
});
