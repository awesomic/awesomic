/**
 * E2E test — walks fixture folders on disk, runs the orchestrator end-to-end,
 * and asserts the extracted token shape per fixture. The mobile-todo-app
 * fixture is the user's reported case (2026-05-01 dogfood); the assertions
 * pin the platform-mismatch warning + recovered taxonomy + Tailwind palette
 * so a future regression that quietly removes them shows up here.
 */

import { describe, expect, test } from "bun:test";
import { readdir, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { ImportRow } from "@/shared/types/imports.ts";
import { extractCodeFolderTokens } from "../index.ts";
import { renderPromptBlock } from "../render-prompt-block.ts";

const FIXTURES_ROOT = resolve(__dirname, "..", "..", "__fixtures__", "code-folders");

async function walkFiles(dir: string): Promise<Array<{ path: string; size: number }>> {
  const out: Array<{ path: string; size: number }> = [];
  async function recurse(current: string): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(current);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const full = join(current, name);
      const s = await stat(full);
      if (s.isDirectory()) {
        await recurse(full);
      } else if (s.isFile()) {
        out.push({ path: relative(dir, full), size: s.size });
      }
    }
  }
  await recurse(dir);
  return out;
}

async function runFixture(name: string) {
  const fixtureDir = join(FIXTURES_ROOT, name);
  const files = await walkFiles(fixtureDir);

  // Build a synthetic ImportRow. Tests pass `__fixtures__/code-folders` as the
  // imports root and `name` as the import id so the orchestrator finds the
  // files at `<importsRoot>/<id>/<path>`.
  const imp: ImportRow = {
    id: name,
    task_id: "00000000-0000-0000-0000-000000000000",
    type: "file_folder",
    label: name,
    payload: { files },
    size_bytes: files.reduce((s, f) => s + f.size, 0),
    status: "ready",
    status_message: null,
    created_at: new Date().toISOString(),
  };
  const tokens = await extractCodeFolderTokens(imp, FIXTURES_ROOT);
  const block = renderPromptBlock(tokens);
  return { tokens, block };
}

describe("e2e fixtures", () => {
  test("mobile-todo-app reproduces the user's reported failure case", async () => {
    const { tokens, block } = await runFixture("mobile-todo-app");

    // Tailwind config palette merged into colors
    expect(tokens.colors.find((c) => c.hex === "#2c3e50")).toBeTruthy(); // primary
    expect(tokens.colors.find((c) => c.hex === "#1abc9c")).toBeTruthy(); // accent

    // Typography
    expect(tokens.typography.families.find((f) => f.family === "Inter")).toBeTruthy();
    expect(tokens.typography.scale_px.length).toBeGreaterThan(0);
    expect(tokens.typography.weights).toContain(700);

    // The taxonomy is recovered (this drove "categories: now/next/later"
    // signal that the LLM cloned in the original bug)
    const cats = tokens.vocabulary.find((v) => v.key === "categories");
    expect(cats?.values).toEqual(["now", "next", "later"]);

    // Voice samples
    expect(tokens.voice_samples.length).toBeGreaterThan(0);

    // Layout flagged as mobile-bound (max-width 414px, no responsive classes)
    expect(tokens.layout_hints.max_widths_px[0]).toBe(414);
    expect(tokens.layout_hints.is_mobile_bound).toBe(true);

    // Stack signals
    expect(tokens.framework_signals.react).toBe(true);
    expect(tokens.framework_signals.tailwind).toBe(true);
    expect(tokens.framework_signals.react_native).toBe(false);

    // Warnings include the platform-mismatch line
    expect(tokens.warnings.some((w) => w.toLowerCase().includes("mobile-bound"))).toBe(true);

    // Defining property of Solution A — the rendered prompt block contains
    // ZERO raw source bytes from the fixture's source files.
    expect(block).not.toContain("export default function App");
    expect(block).not.toContain("useTaskStore");
    expect(block).not.toContain("import { create } from");
    expect(block).not.toContain("```");

    // But it DOES tell the agent the catalog is available via read_import_file
    expect(block).toContain("mcp-import.read_import_file");
    expect(block).toContain("src/App.tsx");
  });

  test("react-tailwind-saas — desktop landing source, NOT mobile-bound", async () => {
    const { tokens, block } = await runFixture("react-tailwind-saas");
    expect(tokens.layout_hints.is_mobile_bound).toBe(false);
    expect(tokens.layout_hints.max_widths_px).toContain(1280);
    expect(tokens.layout_hints.breakpoints_px.length).toBeGreaterThan(0);
    expect(tokens.framework_signals.next).toBe(true);
    expect(tokens.framework_signals.react).toBe(true);
    // Long voice sample wins ranking over short repeats
    expect(tokens.voice_samples.find((s) => s.includes("amazing things in five minutes"))).toBeTruthy();
    expect(block).not.toContain("export function Hero");
  });

  test("pure-css-landing — typography from CSS, no JSX framework signals", async () => {
    const { tokens } = await runFixture("pure-css-landing");
    expect(tokens.typography.families.find((f) => f.family === "Playfair Display")).toBeTruthy();
    expect(tokens.colors.find((c) => c.hex === "#0ea5e9")).toBeTruthy();
    expect(tokens.layout_hints.max_widths_px).toContain(1024);
    expect(tokens.framework_signals.react).toBe(false);
  });

  test("react-native — flagged mobile via deps", async () => {
    const { tokens } = await runFixture("react-native");
    expect(tokens.framework_signals.react_native).toBe(true);
    expect(tokens.framework_signals.expo).toBe(true);
    // Warning fires even without max-width signals because react-native is enough.
    expect(tokens.warnings.some((w) => w.toLowerCase().includes("mobile-bound"))).toBe(true);
  });

  test("empty folder yields valid prompt with explicit warning", async () => {
    const { tokens, block } = await runFixture("empty");
    expect(tokens.colors).toEqual([]);
    expect(tokens.typography.families).toEqual([]);
    expect(tokens.warnings.some((w) => w.includes("No core design tokens"))).toBe(true);
    // Renderer must not throw
    expect(block).toContain("design language extracted");
  });
});
