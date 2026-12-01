import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToString } from "react-dom/server";
import { snakeToCamel } from "@/api/case";
import {
  FILES_BEHIND_MESSAGE,
  FILES_MIRROR_NOT_ON_DRIVE_MESSAGE,
  FILES_MIRROR_STALE_MESSAGE,
  IncompleteFilesMirrorBanner,
  isProjectFileMirrorStale,
  isProjectFileNotOnDrive,
  MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY,
  MIRROR_STALE_METADATA_KEY,
  StaleMirrorFileAlert,
} from "../files-mirror-notices";

const WORKER = new URL("../../../../../worker-engine/src/", import.meta.url);
const flat = (path: string) => readFileSync(new URL(path, WORKER), "utf8").replace(/\s+/g, " ");

describe("Files-mirror notices", () => {
  test("show the worker's own copy and metadata key", () => {
    const exportSource = flat("queue/turn-workspace-export.ts");
    expect(exportSource).toContain(`FILES_MIRROR_STALE_MESSAGE = ${JSON.stringify(FILES_MIRROR_STALE_MESSAGE)};`);
    const storeSource = flat("project-files/drive-mirror-files-store.ts");
    const key = /MIRROR_STALE_METADATA_KEY = "([a-z_]+)";/.exec(storeSource)?.[1];
    expect(Object.keys(snakeToCamel<Record<string, unknown>>({ [key ?? ""]: true }))).toEqual([
      MIRROR_STALE_METADATA_KEY,
    ]);
    expect(exportSource).toContain(
      `FILES_MIRROR_NOT_ON_DRIVE_MESSAGE = ${JSON.stringify(FILES_MIRROR_NOT_ON_DRIVE_MESSAGE)};`,
    );
    const notOnDriveKey = /MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY = "([a-z_]+)";/.exec(storeSource)?.[1];
    expect(Object.keys(snakeToCamel<Record<string, unknown>>({ [notOnDriveKey ?? ""]: "v1" }))).toEqual([
      MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY,
    ]);
  });

  test("a file the bootstrap could not copy shows the not-on-the-computer note only at that version", () => {
    const wire = snakeToCamel<{ metadata: Record<string, unknown> }>({
      metadata: { mirror_not_on_drive_version: "v1" },
    });
    expect(isProjectFileNotOnDrive({ ...wire, currentVersionId: "v1" })).toBe(true);
    expect(isProjectFileNotOnDrive({ ...wire, currentVersionId: "v2" })).toBe(false);
    expect(isProjectFileNotOnDrive({ metadata: {}, currentVersionId: null })).toBe(false);
    const note = renderToString(<StaleMirrorFileAlert file={{ ...wire, currentVersionId: "v1" }} />);
    expect(note).toContain("copied to the project computer");
    expect(renderToString(<StaleMirrorFileAlert file={{ ...wire, currentVersionId: "v2" }} />)).toBe("");
  });

  test("a stale row reads as stale after the API boundary; anything else does not", () => {
    const wire = snakeToCamel<{ metadata: Record<string, unknown> }>({ metadata: { mirror_stale: true } });
    expect(isProjectFileMirrorStale(wire)).toBe(true);
    expect(isProjectFileMirrorStale({ metadata: { mirrorStale: false } })).toBe(false);
    expect(isProjectFileMirrorStale({ metadata: { mirrorStale: "true" } })).toBe(false);
    expect(isProjectFileMirrorStale({ metadata: {} })).toBe(false);
  });

  test("the preview alert renders only for a stale file", () => {
    const stale = renderToString(
      <StaleMirrorFileAlert file={{ metadata: { mirrorStale: true }, currentVersionId: "v1" }} />,
    );
    expect(stale).toContain("too large to copy into Files");
    expect(stale).toContain('role="alert"');
    expect(renderToString(<StaleMirrorFileAlert file={{ metadata: {}, currentVersionId: "v1" }} />)).toBe("");
  });

  test("the Files banner renders only for an incomplete mirror", () => {
    const banner = renderToString(<IncompleteFilesMirrorBanner incomplete />);
    expect(banner).toContain("Files may be behind the project computer");
    // The banner shows for failed refreshes too, so it never prescribes an ignore entry.
    expect(FILES_BEHIND_MESSAGE).not.toContain("ignore");
    expect(renderToString(<IncompleteFilesMirrorBanner incomplete={false} />)).toBe("");
  });
});
