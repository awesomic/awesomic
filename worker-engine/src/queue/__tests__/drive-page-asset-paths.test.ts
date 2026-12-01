import { describe, expect, test } from "bun:test";
import type { ProjectDriveScanInput } from "@/sandbox/project-drive-access.ts";
import { drivePageAssetPaths, isExactDrivePath } from "../drive-page-asset-paths.ts";

const enc = (text: string) => new TextEncoder().encode(text);

/** A Drive where every path in `files` is a regular file; scans answer in one batch. */
function fakeDrive(files: Record<string, string>) {
  const scans: ProjectDriveScanInput[] = [];
  const reads: string[][] = [];
  const lease = {
    readFiles: async (wanted: readonly { path: string }[]) => {
      reads.push(wanted.map((file) => file.path));
      return new Map(wanted.map((file) => [file.path, file.path in files ? enc(files[file.path] ?? "") : null]));
    },
    scan: async (input: ProjectDriveScanInput) => {
      scans.push(input);
      return {
        entries: (input.paths ?? []).filter((path) => path in files).map((path) => ({ path, kind: "file" as const })),
        complete: true,
      };
    },
  } as unknown as Parameters<typeof drivePageAssetPaths>[0];
  return { lease, scans, reads };
}

describe("page-relative refs", () => {
  test("join to the page's folder and stay inside the project", async () => {
    const refs = ["img/x.png", "./img/y.png", "../up.png", "c/../d.png", "../../../out.png", "/root.png", ".."];
    const drive = fakeDrive({
      "a/b/index.html": refs.map((ref) => `<img src="${ref}">`).join(""),
      "a/b/img/x.png": "",
      "a/b/img/y.png": "",
      "a/up.png": "",
      "a/b/d.png": "",
      "out.png": "",
      "root.png": "",
    });
    const { assets } = await drivePageAssetPaths(drive.lease, ["a/b/index.html"]);
    expect(assets.sort()).toEqual(["a/b/d.png", "a/b/img/x.png", "a/b/img/y.png", "a/up.png"]);
  });

  test("the first candidates win the page limit, and the pages read are named", async () => {
    const files: Record<string, string> = { "report/index.html": '<img src="shot.png">', "report/shot.png": "" };
    const drafts = Array.from({ length: 25 }, (_, i) => `drafts/d${i}.html`);
    for (const draft of drafts) files[draft] = "<p>draft</p>";
    const drive = fakeDrive(files);
    const { assets, readPages } = await drivePageAssetPaths(drive.lease, ["report/index.html", ...drafts]);
    expect(assets).toEqual(["report/shot.png"]);
    expect(readPages).toHaveLength(20);
    expect(readPages[0]).toBe("report/index.html");
  });
});

describe("isExactDrivePath", () => {
  test("refuses paths the Drive would rewrite or reject", () => {
    expect(isExactDrivePath("a/index.html")).toBe(true);
    expect(isExactDrivePath("a//index.html")).toBe(false);
    expect(isExactDrivePath(".studio/x.html")).toBe(false);
  });
});

describe("drivePageAssetPaths", () => {
  test("checks every asset in one batched scan, whatever the page names", async () => {
    const drive = new Map<string, Uint8Array>([
      ["p/index.html", enc(Array.from({ length: 40 }, (_, i) => `<img src="s/${i}.png?v=1">`).join(""))],
      ...Array.from({ length: 40 }, (_, i) => [`p/s/${i}.png`, enc("png")] as [string, Uint8Array]),
    ]);
    const scans: ProjectDriveScanInput[] = [];
    const lease = {
      readFiles: async (files: readonly { path: string }[]) =>
        new Map(files.map((file) => [file.path, drive.get(file.path) ?? null])),
      scan: async (input: ProjectDriveScanInput) => {
        scans.push(input);
        return {
          entries: (input.paths ?? [])
            .filter((path) => drive.has(path))
            .map((path) => ({ path, kind: "file" as const })),
          complete: true,
        };
      },
    } as unknown as Parameters<typeof drivePageAssetPaths>[0];
    const { assets } = await drivePageAssetPaths(lease, ["p/index.html", "notes.md"]);
    expect(assets).toHaveLength(40);
    expect(assets).toContain("p/s/0.png");
    expect(scans).toHaveLength(1);
  });
});

test("a ref naming a folder cannot hide the page's other images", async () => {
  const drive = new Set(["p/s/a.png", "p/s/b.png", "p/folder.png/inner.txt"]);
  const lease = {
    readFiles: async (files: readonly { path: string }[]) =>
      new Map(
        files.map((file) => [
          file.path,
          file.path === "p/index.html" ? enc('<img src="folder.png"><img src="s/a.png"><img src="s/b.png">') : null,
        ]),
      ),
    // A folder spends the whole batch's budget before the files are listed.
    scan: async (input: ProjectDriveScanInput) => {
      const paths = input.paths ?? [];
      if (paths.length > 1)
        return { entries: [{ path: "p/folder.png/inner.txt", kind: "file" as const }], complete: false };
      return {
        entries: paths.filter((path) => drive.has(path)).map((path) => ({ path, kind: "file" as const })),
        complete: true,
      };
    },
  } as unknown as Parameters<typeof drivePageAssetPaths>[0];
  expect((await drivePageAssetPaths(lease, ["p/index.html"])).assets).toEqual(["p/s/a.png", "p/s/b.png"]);
});

test("a failed stylesheet read keeps the page's own images", async () => {
  let readCalls = 0;
  const lease = {
    readFiles: async (files: readonly { path: string }[]) => {
      readCalls++;
      if (readCalls > 1) throw new Error("VM unreachable");
      return new Map(files.map((file) => [file.path, enc('<link rel="stylesheet" href="s.css"><img src="a.png">')]));
    },
    scan: async (input: ProjectDriveScanInput) => ({
      entries: (input.paths ?? []).map((path) => ({ path, kind: "file" as const })),
      complete: true,
    }),
  } as unknown as Parameters<typeof drivePageAssetPaths>[0];
  expect((await drivePageAssetPaths(lease, ["p/index.html"])).assets.sort()).toEqual(["p/a.png", "p/s.css"]);
});
