/**
 * file-type-policy — UI-side smoke + worker-parity test.
 *
 * The full coverage (every rejected category, every allowed family) lives
 * in the worker test. Here we:
 *   1. smoke-test the public API works on the UI bundle (catches typos
 *      that wouldn't show up at typecheck);
 *   2. assert the UI's allow + reject maps match the worker's exactly —
 *      the worker is the authoritative validator and the UI is a UX
 *      courtesy, so drift between the two would silently let the UI
 *      accept a file the server then 422s.
 */

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  classifyFileForUpload,
  describeRejectReason,
  FILE_INPUT_ACCEPT_ATTR,
  SUPPORTED_FORMATS_HINT,
} from "../file-type-policy";

const WORKER_POLICY = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "..",
  "worker-engine",
  "src",
  "imports",
  "file-type-policy.ts",
);

describe("file-type-policy — UI smoke", () => {
  test("accepts known good types", () => {
    expect(classifyFileForUpload("brief.pdf")).toEqual({ ok: true, family: "document", ext: ".pdf" });
    expect(classifyFileForUpload("App.tsx")).toEqual({ ok: true, family: "code", ext: ".tsx" });
    expect(classifyFileForUpload("logo.svg")).toEqual({ ok: true, family: "image", ext: ".svg" });
  });

  test("rejects executables and archives", () => {
    const exe = classifyFileForUpload("setup.exe");
    expect(exe.ok).toBe(false);
    if (!exe.ok) expect(exe.reason).toBe("dangerous");

    const zip = classifyFileForUpload("payload.zip");
    expect(zip.ok).toBe(false);
    if (!zip.ok) expect(zip.reason).toBe("archive");
  });

  test("describeRejectReason produces a non-empty user-facing string", () => {
    expect(describeRejectReason("dangerous", ".exe")).toMatch(/can't be processed/i);
  });

  test("FILE_INPUT_ACCEPT_ATTR + SUPPORTED_FORMATS_HINT exposed", () => {
    expect(FILE_INPUT_ACCEPT_ATTR.split(",").length).toBeGreaterThan(20);
    expect(SUPPORTED_FORMATS_HINT).toContain("PDF");
  });
});

describe("file-type-policy — parity with worker", () => {
  // Extract the two Map literals from each policy file via a regex on the
  // raw source. Crude but stable — the maps are a compact, fixed-shape
  // block (key-string → string) and parsing handwritten TS would be
  // overkill for a sync check.
  function extractMaps(source: string): { allowed: Set<string>; rejects: Set<string> } {
    const allowedBlock = source.match(/const ALLOWED:[\s\S]*?\]\);/)?.[0] ?? "";
    const rejectsBlock = source.match(/const EXPLICIT_REJECTS:[\s\S]*?\]\);/)?.[0] ?? "";
    const extract = (block: string) => {
      const set = new Set<string>();
      for (const m of block.matchAll(/\["([^"]+)",\s*"([^"]+)"\]/g)) {
        set.add(`${m[1]}=${m[2]}`);
      }
      return set;
    };
    return { allowed: extract(allowedBlock), rejects: extract(rejectsBlock) };
  }

  test("UI allowlist and reject map match the worker's", async () => {
    const workerSrc = await readFile(WORKER_POLICY, "utf-8");
    const uiPath = join(import.meta.dir, "..", "file-type-policy.ts");
    const uiSrc = await readFile(uiPath, "utf-8");

    const worker = extractMaps(workerSrc);
    const ui = extractMaps(uiSrc);

    expect(worker.allowed.size).toBeGreaterThan(0);
    expect(worker.rejects.size).toBeGreaterThan(0);
    // Both directions: any drift in either file fails this test loud.
    expect([...ui.allowed].sort()).toEqual([...worker.allowed].sort());
    expect([...ui.rejects].sort()).toEqual([...worker.rejects].sort());
  });
});
