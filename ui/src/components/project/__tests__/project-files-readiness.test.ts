import { describe, expect, test } from "bun:test";
import { areProjectFileMutationsReady, resolveProjectCanvasReadiness } from "../project-files-readiness";

describe("project files readiness", () => {
  test("shows a progressive page without treating it as empty or writable", () => {
    expect(
      resolveProjectCanvasReadiness({ catalogReady: false, fileCount: 200, folderCount: 0, canEdit: true }),
    ).toEqual({ showContent: true, showEmpty: false, canWrite: false });
  });

  test("only a complete file and folder catalog enables writes and authoritative empty state", () => {
    expect(resolveProjectCanvasReadiness({ catalogReady: true, fileCount: 0, folderCount: 0, canEdit: true })).toEqual({
      showContent: true,
      showEmpty: true,
      canWrite: true,
    });
    expect(resolveProjectCanvasReadiness({ catalogReady: false, fileCount: 0, folderCount: 1, canEdit: true })).toEqual(
      { showContent: true, showEmpty: false, canWrite: false },
    );
    expect(resolveProjectCanvasReadiness({ catalogReady: true, fileCount: 1, folderCount: 0, canEdit: false })).toEqual(
      { showContent: true, showEmpty: false, canWrite: false },
    );
  });

  test("keeps workspace writes locked while loading, unsettled, or failed", () => {
    const base = {
      projectId: "project-a",
      filesSettledProjectId: "project-a",
      filesLoading: false,
      filesError: null,
      foldersSettled: true,
      foldersLoading: false,
      foldersError: null,
    };
    expect(areProjectFileMutationsReady(base)).toBe(true);
    expect(areProjectFileMutationsReady({ ...base, filesLoading: true })).toBe(false);
    expect(areProjectFileMutationsReady({ ...base, filesSettledProjectId: null })).toBe(false);
    expect(areProjectFileMutationsReady({ ...base, filesError: "later page failed" })).toBe(false);
    expect(areProjectFileMutationsReady({ ...base, foldersSettled: false })).toBe(false);
    expect(areProjectFileMutationsReady({ ...base, foldersLoading: true })).toBe(false);
    expect(areProjectFileMutationsReady({ ...base, foldersError: "folders failed" })).toBe(false);
  });
});
