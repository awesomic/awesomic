import { beforeEach, describe, expect, it } from "bun:test";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();
const { useComposerAttachmentStore } = await import("../composer-attachment-store");

const skill = {
  kind: "skill" as const,
  ref: "skill-1",
  title: "Launch brief",
  preview: { kind: "none" as const, url: null, poster: null },
  meta: { connected: true, versionId: "version-1" },
};

describe("composer-attachment-store explore entries", () => {
  beforeEach(() => {
    sessionStorage.clear();
    useComposerAttachmentStore.setState({ pending: [], explore: [] });
  });

  it("deduplicates typed entries and persists them for an OAuth round trip", () => {
    expect(useComposerAttachmentStore.getState().queue(skill)).toBe("added");
    expect(useComposerAttachmentStore.getState().queue(skill)).toBe("duplicate");
    expect(useComposerAttachmentStore.getState().explore).toEqual([skill]);
    expect(JSON.parse(sessionStorage.getItem(STORAGE_KEYS.pendingExploreAttachments) ?? "[]")).toEqual([skill]);
  });

  it("keeps the existing project-file queue contract", () => {
    expect(
      useComposerAttachmentStore.getState().queue({
        projectId: "project-1",
        fileId: "file-1",
        name: "brief.pdf",
        mimeType: "application/pdf",
        isImage: false,
      }),
    ).toBe("added");
    expect(useComposerAttachmentStore.getState().pending).toHaveLength(1);
  });
});

describe("composer-attachment-store reload", () => {
  it("restores well-formed entries and drops malformed ones", async () => {
    sessionStorage.setItem(
      STORAGE_KEYS.pendingExploreAttachments,
      JSON.stringify([
        { ...skill, meta: { ...skill.meta, text: "x".repeat(9000), extra: "dropped" } },
        { ...skill, ref: "" },
        { ...skill, kind: "template" },
        { ...skill, meta: { appKind: "zapier" } },
      ]),
    );
    const reloaded = await import(`../composer-attachment-store.ts?reload=${Date.now()}`);
    const [restored, ...rest] = reloaded.useComposerAttachmentStore.getState().explore;
    expect(rest).toEqual([]);
    expect(restored.meta.text).toHaveLength(8192);
    expect(restored.meta).not.toHaveProperty("extra");
  });
});
