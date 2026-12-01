import { describe, expect, test } from "bun:test";
import {
  buildTrendFileTree,
  folderStartsOpen,
  formatTrendFileSize,
  summarizeTrendFiles,
  TREND_FOLDER_COLLAPSE_THRESHOLD,
  trendFilesCountLabel,
  trendFileTypeLabel,
} from "../trend-file-tree";

describe("buildTrendFileTree", () => {
  test("nests paths into sorted folders and files", () => {
    const tree = buildTrendFileTree([
      { path: "src/b.ts", size: 2 },
      { path: "index.html", size: 1, kind: "html" },
      { path: "src/lib/x.ts", size: 3, kind: "script" },
      { path: "assets/a.png", size: 4, kind: "image" },
    ]);

    expect(tree.files.map((f) => f.name)).toEqual(["index.html"]);
    expect(tree.folders.map((f) => f.name)).toEqual(["assets", "src"]);
    const src = tree.folders[1];
    expect(src?.files.map((f) => f.name)).toEqual(["b.ts"]);
    expect(src?.files[0]?.kind).toBe("other");
    expect(src?.folders[0]?.files[0]).toEqual({ name: "x.ts", path: "src/lib/x.ts", size: 3, kind: "script" });
    expect(src?.folders[0]?.path).toBe("src/lib");
  });

  test("adds up file counts and bytes for every folder, the root included", () => {
    const tree = buildTrendFileTree([
      { path: "index.html", size: 100 },
      { path: "css/main.css", size: 40 },
      { path: "css/vendor/reset.css", size: 10 },
      { path: "assets/a.png", size: 5 },
    ]);
    expect(tree.fileCount).toBe(4);
    expect(tree.totalBytes).toBe(155);
    const css = tree.folders.find((folder) => folder.name === "css");
    expect(css?.fileCount).toBe(2);
    expect(css?.totalBytes).toBe(50);
    expect(css?.folders[0]?.fileCount).toBe(1);
  });

  test("ignores empty paths and counts a bad size as zero", () => {
    expect(buildTrendFileTree([{ path: "", size: 0 }]).files).toEqual([]);
    expect(buildTrendFileTree([{ path: "a.txt", size: -5 }]).totalBytes).toBe(0);
    expect(buildTrendFileTree([{ path: "a.txt", size: Number.NaN }]).files[0]?.size).toBe(0);
  });

  test("a folder holding more than the threshold starts collapsed", () => {
    const small = buildTrendFileTree(
      Array.from({ length: TREND_FOLDER_COLLAPSE_THRESHOLD }, (_, i) => ({ path: `css/${i}.css`, size: 1 })),
    );
    const big = buildTrendFileTree(
      Array.from({ length: TREND_FOLDER_COLLAPSE_THRESHOLD + 1 }, (_, i) => ({ path: `assets/${i}.png`, size: 1 })),
    );
    expect(folderStartsOpen(small.folders[0] as NonNullable<(typeof small.folders)[0]>)).toBe(true);
    expect(folderStartsOpen(big.folders[0] as NonNullable<(typeof big.folders)[0]>)).toBe(false);
  });
});

describe("trend file labels", () => {
  test("formats sizes the way a file manager does", () => {
    expect(formatTrendFileSize(0)).toBe("0 B");
    expect(formatTrendFileSize(512)).toBe("512 B");
    expect(formatTrendFileSize(4300)).toBe("4.2 KB");
    expect(formatTrendFileSize(38 * 1024)).toBe("38 KB");
    expect(formatTrendFileSize(1.25 * 1024 * 1024)).toBe("1.3 MB");
    expect(formatTrendFileSize(1023.8 * 1024)).toBe("1 MB");
    expect(formatTrendFileSize(-1)).toBe("0 B");
  });

  test("shows a short extension when it reads well, else the kind", () => {
    expect(trendFileTypeLabel({ name: "main.css", kind: "style" })).toBe("CSS");
    expect(trendFileTypeLabel({ name: "font.woff2", kind: "font" })).toBe("WOFF2");
    expect(trendFileTypeLabel({ name: "page.htm", kind: "html" })).toBe("HTML");
    expect(trendFileTypeLabel({ name: "README", kind: "other" })).toBe("File");
    expect(trendFileTypeLabel({ name: ".env", kind: "data" })).toBe("Data");
    expect(trendFileTypeLabel({ name: "clip.verylongext", kind: "video" })).toBe("Video");
  });

  test("summarizes a list, preferring the server's byte total and marking a capped list", () => {
    const files = [
      { path: "a", size: 10 },
      { path: "b", size: 20 },
    ];
    expect(summarizeTrendFiles(files, { truncated: false, totalBytes: null })).toEqual({
      count: 2,
      bytes: 30,
      truncated: false,
    });
    expect(summarizeTrendFiles(files, { truncated: true, totalBytes: 999 }).bytes).toBe(999);
    expect(trendFilesCountLabel({ count: 1, truncated: false })).toBe("1 file");
    expect(trendFilesCountLabel({ count: 24, truncated: false })).toBe("24 files");
    expect(trendFilesCountLabel({ count: 500, truncated: true })).toBe("500+ files");
  });
});
