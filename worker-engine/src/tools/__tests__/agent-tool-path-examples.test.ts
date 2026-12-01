import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const modules = ["mcp-quality.ts", "mcp-browser.ts"] as const;
const legacyShapes = ["artifacts/run-id", "/ui_design/", "run-id/reference/"] as const;

describe("agent-facing tool path examples", () => {
  for (const module of modules) {
    test(`${module} uses task-workspace path examples`, () => {
      const source = readFileSync(join(import.meta.dir, "..", module), "utf-8");
      for (const shape of legacyShapes) expect(source).not.toContain(shape);
      expect(source).toContain("resolve against your task workspace");
    });
  }
});
