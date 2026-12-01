import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { landGalleryImportOnDrive } from "../gallery-workspace-import.ts";

const PROJECT = "56565656-5656-4565-8565-565656565656";
const text = (bytes: Uint8Array | null) => (bytes ? new TextDecoder().decode(bytes) : null);
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gallery-drive-"));
  mkdirSync(join(root, "trend-1/assets"), { recursive: true });
  writeFileSync(join(root, "trend-1/index.html"), "<h1>remix</h1>");
  writeFileSync(join(root, "trend-1/assets/app.css"), "body{}");
  writeFileSync(join(root, "trend-1/.gallery-clone-owner.json"), "{}");
  symlinkSync("/etc/passwd", join(root, "trend-1/escape"));
});

afterEach(() => {
  configureDriveWriteThrough(null);
  rmSync(root, { recursive: true, force: true });
});

function configure(onDrive: boolean) {
  const fake = createFakeProjectDriveAccess({ bootstrapped: true });
  const refreshed: string[][] = [];
  configureDriveWriteThrough({
    access: fake.access,
    isProjectOnDrive: async () => onDrive,
    holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
    refreshMirror: async ({ paths }) => void refreshed.push([...paths]),
    proxyOrigin: "https://worker.somic.test",
  });
  return { fake, refreshed };
}

describe("a gallery remix on a project whose Drive is the source of truth", () => {
  test("lands every remixed file on the Drive and mirrors the folder, without the marker or links", async () => {
    const { fake, refreshed } = configure(true);
    await landGalleryImportOnDrive(PROJECT, root, "trend-1");
    expect(text(fake.fileBytes(PROJECT, "trend-1/index.html"))).toBe("<h1>remix</h1>");
    expect(text(fake.fileBytes(PROJECT, "trend-1/assets/app.css"))).toBe("body{}");
    expect(fake.paths(PROJECT)).not.toContain("trend-1/.gallery-clone-owner.json");
    expect(fake.paths(PROJECT)).not.toContain("trend-1/escape");
    expect(refreshed).toEqual([["trend-1"]]);
  });

  test("a replayed clone never replaces a file already on the Drive", async () => {
    const { fake } = configure(true);
    const lease = await fake.access.open({ projectId: PROJECT, reason: "files_write" });
    await lease.writeFile("trend-1/index.html", new TextEncoder().encode("edited since"));
    await landGalleryImportOnDrive(PROJECT, root, "trend-1");
    expect(text(fake.fileBytes(PROJECT, "trend-1/index.html"))).toBe("edited since");
  });

  test("a project not on its Drive keeps the host import alone", async () => {
    const { fake } = configure(false);
    await landGalleryImportOnDrive(PROJECT, root, "trend-1");
    expect(fake.paths(PROJECT)).toEqual([]);
  });
});
