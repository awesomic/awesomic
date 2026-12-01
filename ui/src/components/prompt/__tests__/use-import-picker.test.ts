/**
 * useImportPicker — pure-helper tests.
 *
 * Pins the code-folder import payload contract, FS-access probe, and folder eligibility logic
 * (policy filter + byte-cap trim). The picker's DOM/gesture flow is
 * verified manually via /verify — matches the logic-only test style here.
 */

import { describe, expect, it } from "bun:test";
import {
  buildCodeFolderImport,
  CAP_BYTES,
  isFsAccessSupported,
  normalizeInputFiles,
  type PickedFile,
  selectEligibleFiles,
} from "../use-import-picker";

function fakeFile(name: string, size: number, webkitRelativePath?: string): File {
  return { name, size, ...(webkitRelativePath ? { webkitRelativePath } : {}) } as unknown as File;
}

function picked(path: string, size: number): PickedFile {
  return { path, size, file: fakeFile(path.split("/").pop() ?? path, size) };
}

describe("buildCodeFolderImport", () => {
  it("emits a manifest payload with paths + sizes for the picked files", () => {
    const result = buildCodeFolderImport(
      "11111111-2222-3333-4444-555555555555",
      [picked("src/a.ts", 100), picked("src/c.ts", 50)],
      "my-project",
    );
    expect(result.input).toEqual({
      taskId: "11111111-2222-3333-4444-555555555555",
      type: "file_folder",
      label: "my-project",
      payload: {
        files: [
          { path: "src/a.ts", size: 100 },
          { path: "src/c.ts", size: 50 },
        ],
      },
      sizeBytes: 150,
    });
    expect(result.reason).toBeNull();
  });

  it("accepts draft keys (store stages locally; commit happens at task creation)", () => {
    const result = buildCodeFolderImport("draft:current", [picked("a.ts", 10)], "label");
    expect(result.input?.taskId).toBe("draft:current");
    expect(result.reason).toBeNull();
  });

  it("returns reason `empty` for an empty picked list", () => {
    const result = buildCodeFolderImport("task", [], "label");
    expect(result.input).toBeNull();
    expect(result.reason).toBe("empty");
  });

  it("returns reason `over_cap` when the total exceeds 20 MB", () => {
    const result = buildCodeFolderImport(
      "task",
      [picked("big.bin", 10 * 1024 * 1024), picked("big2.bin", 10 * 1024 * 1024 + 1)],
      "label",
    );
    expect(result.input).toBeNull();
    expect(result.reason).toBe("over_cap");
  });
});

describe("normalizeInputFiles", () => {
  it("strips the picked-root prefix from webkitRelativePath", () => {
    const files = [fakeFile("a.ts", 10, "my-app/src/a.ts"), fakeFile("b.ts", 20, "my-app/b.ts")] as unknown as FileList;
    const rows = normalizeInputFiles(files);
    expect(rows.map((r) => r.path)).toEqual(["src/a.ts", "b.ts"]);
    expect(rows.map((r) => r.size)).toEqual([10, 20]);
  });

  it("falls back to the bare name when webkitRelativePath is absent", () => {
    const files = [fakeFile("loose.ts", 5)] as unknown as FileList;
    expect(normalizeInputFiles(files)[0]?.path).toBe("loose.ts");
  });
});

describe("selectEligibleFiles", () => {
  it("drops unsupported / dangerous types and keeps the rest", () => {
    const { picked: kept, dropped } = selectEligibleFiles([
      picked("src/a.ts", 10),
      picked("malware.exe", 10),
      picked("readme.md", 20),
    ]);
    expect(kept.map((p) => p.path)).toEqual(["src/a.ts", "readme.md"]);
    expect(dropped).toBe(1);
  });

  it("trims to the byte cap and flags truncation", () => {
    const { picked: kept, truncated } = selectEligibleFiles([picked("a.ts", CAP_BYTES - 5), picked("b.ts", 100)]);
    expect(kept.map((p) => p.path)).toEqual(["a.ts"]);
    expect(truncated).toBe(true);
  });
});

describe("isFsAccessSupported", () => {
  it("returns false when window.showDirectoryPicker is undefined", () => {
    const original = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {};
    try {
      expect(isFsAccessSupported()).toBe(false);
    } finally {
      (globalThis as { window?: unknown }).window = original;
    }
  });

  it("returns true when window.showDirectoryPicker exists (Chromium-style)", () => {
    const original = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { showDirectoryPicker: async () => ({}) as unknown };
    try {
      expect(isFsAccessSupported()).toBe(true);
    } finally {
      (globalThis as { window?: unknown }).window = original;
    }
  });
});
