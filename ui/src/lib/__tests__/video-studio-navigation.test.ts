import { describe, expect, it, mock } from "bun:test";
import {
  findVideoStudioRunTrigger,
  flushVideoCanvasBeforeExit,
  flushVideoCanvasBeforeNavigation,
  shouldGuardVideoCanvasExit,
  VIDEO_STUDIO_RUN_TRIGGER_ATTRIBUTE,
} from "../video-studio-navigation";

describe("shouldGuardVideoCanvasExit", () => {
  it("guards dirty or failed saves without blocking a clean canvas", () => {
    expect(shouldGuardVideoCanvasExit({ graphDirty: true, saveError: false })).toBe(true);
    expect(shouldGuardVideoCanvasExit({ graphDirty: false, saveError: true })).toBe(true);
    expect(shouldGuardVideoCanvasExit({ graphDirty: false, saveError: false })).toBe(false);
  });
});

describe("flushVideoCanvasBeforeNavigation", () => {
  it("navigates only after a dirty canvas saves", async () => {
    const flush = mock(async () => {});

    expect(await flushVideoCanvasBeforeNavigation({ graphDirty: true, saveError: false, flush })).toBe(true);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("keeps the canvas open when its save fails", async () => {
    const flush = mock(async () => {
      throw new Error("conflict");
    });

    expect(await flushVideoCanvasBeforeNavigation({ graphDirty: true, saveError: false, flush })).toBe(false);
    expect(flush).toHaveBeenCalledTimes(1);
  });
});

describe("flushVideoCanvasBeforeExit", () => {
  it("refuses canonical navigation until its current draft is saved", async () => {
    let pending = true;
    const flush = mock(async () => {});
    const exit = () =>
      flushVideoCanvasBeforeExit({
        currentMode: "video",
        targetVideoProjectId: null,
        activeVideoProjectId: null,
        canLeaveCanonical: () => !pending,
        flush,
      });
    expect(await exit()).toBe(false);
    pending = false;
    expect(await exit()).toBe(true);
    expect(flush).not.toHaveBeenCalled();
  });

  it("flushes the exact open canvas before leaving video mode", async () => {
    const flush = mock(async () => {});
    expect(
      await flushVideoCanvasBeforeExit({
        currentMode: "video",
        targetVideoProjectId: "video-1",
        activeVideoProjectId: "video-1",
        flush,
      }),
    ).toBe(true);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("blocks the transition when the exact canvas cannot flush", async () => {
    const flush = mock(async () => {
      throw new Error("conflict");
    });
    expect(
      await flushVideoCanvasBeforeExit({
        currentMode: "video",
        targetVideoProjectId: "video-1",
        activeVideoProjectId: "video-1",
        flush,
      }),
    ).toBe(false);
  });

  it("does not flush an unrelated or inactive canvas", async () => {
    const flush = mock(async () => {});
    expect(
      await flushVideoCanvasBeforeExit({
        currentMode: "chat",
        targetVideoProjectId: "video-1",
        activeVideoProjectId: "video-1",
        flush,
      }),
    ).toBe(true);
    expect(
      await flushVideoCanvasBeforeExit({
        currentMode: "video",
        targetVideoProjectId: "video-1",
        activeVideoProjectId: "video-2",
        flush,
      }),
    ).toBe(true);
    expect(flush).not.toHaveBeenCalled();
  });
});

describe("findVideoStudioRunTrigger", () => {
  it("finds the trigger by attribute value without CSS escaping assumptions", () => {
    const other = {
      getAttribute: (name: string) => (name === VIDEO_STUDIO_RUN_TRIGGER_ATTRIBUTE ? "node-2" : null),
    } as HTMLButtonElement;
    const target = {
      getAttribute: (name: string) => (name === VIDEO_STUDIO_RUN_TRIGGER_ATTRIBUTE ? "node-1" : null),
    } as HTMLButtonElement;
    const boundary = {
      querySelectorAll: mock(() => [other, target]),
    } as unknown as ParentNode;

    expect(findVideoStudioRunTrigger(boundary, "node-1")).toBe(target);
  });
});
