import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PromptAttachmentDraft } from "../../components/prompt/ImageAttachmentControl";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();
const {
  EMPTY_COMPOSER_ATTACHMENTS,
  EPHEMERAL_COMPOSER_KEY_PREFIX,
  MAX_EPHEMERAL_COMPOSER_ENTRIES,
  composerAttachmentKey,
  useComposerAttachmentDraftsStore,
} = await import("../composer-attachment-drafts-store");
const { resetLiveAuthenticatedState } = await import("../authenticated-state-registry");

const store = () => useComposerAttachmentDraftsStore.getState();
const draft = (id: string, previewUrl: string | null = null): PromptAttachmentDraft => ({
  id,
  file: new File([id], `${id}.png`, { type: "image/png" }),
  previewUrl,
});
const uploadOf = (item: PromptAttachmentDraft, fileId = `server-${item.id}`) => ({
  projectId: "project-1",
  file: item.file as File,
  maskFile: null,
  attachment: { type: "image" as const, fileId, name: `${item.id}.png`, mimeType: "image/png" },
});

const originalRevoke = URL.revokeObjectURL;
let revoked: string[] = [];

beforeEach(() => {
  useComposerAttachmentDraftsStore.setState({ entries: {} });
  revoked = [];
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
  };
});
afterEach(() => {
  URL.revokeObjectURL = originalRevoke;
});

describe("composer attachment drafts store", () => {
  it("keys a chat's attachments by its task, apart from every other chat", () => {
    const a = draft("a");
    store().setDrafts(composerAttachmentKey("task-1"), [a]);
    store().setDrafts(composerAttachmentKey("task-2"), [draft("b")]);
    expect(store().entries[composerAttachmentKey("task-1")]?.drafts).toEqual([a]);
    expect(store().entries[composerAttachmentKey("task-2")]?.drafts.map((item) => item.id)).toEqual(["b"]);
  });

  it("keeps a chat's attachments, atoms and finished uploads while no composer is mounted", () => {
    const key = composerAttachmentKey("task-1");
    const a = draft("a");
    store().setDrafts(key, [a]);
    store().setAtoms(key, [{ id: "a", insertAt: 3 }]);
    store().recordUpload(key, "a", uploadOf(a));
    // A remount reads the same entry back: nothing lived in the component.
    const entry = store().entries[key];
    expect(entry?.drafts).toEqual([a]);
    expect(entry?.atoms).toEqual([{ id: "a", insertAt: 3 }]);
    expect(entry?.uploads.a?.attachment.fileId).toBe("server-a");
  });

  it("sending clears the entry and revokes the previews it owned", () => {
    const key = composerAttachmentKey("task-1");
    store().setDrafts(key, [draft("a", "blob:a"), draft("b", "blob:b")]);
    store().setAtoms(key, []);
    store().setDrafts(key, []);
    expect(store().entries[key]).toBeUndefined();
    expect(revoked.sort()).toEqual(["blob:a", "blob:b"]);
  });

  it("dropping a gone composer's entry frees its previews, atoms and all, and leaves the rest", () => {
    const gone = `${EPHEMERAL_COMPOSER_KEY_PREFIX}gone`;
    const kept = `${EPHEMERAL_COMPOSER_KEY_PREFIX}kept`;
    store().setDrafts(gone, [draft("a", "blob:a")]);
    store().setAtoms(gone, [{ id: "a", insertAt: 0 }]);
    store().setDrafts(kept, [draft("b", "blob:b")]);
    store().dropEntry(gone);
    expect(store().entries[gone]).toBeUndefined();
    expect(store().entries[kept]?.drafts.map((item) => item.id)).toEqual(["b"]);
    expect(revoked).toEqual(["blob:a"]);
    const before = store().entries;
    store().dropEntry(gone);
    expect(store().entries).toBe(before);
  });

  it("removing one draft revokes only its preview and forgets its upload", () => {
    const key = composerAttachmentKey("task-1");
    const a = draft("a", "blob:a");
    const b = draft("b", "blob:b");
    store().setDrafts(key, [a, b]);
    store().recordUpload(key, "a", uploadOf(a));
    store().setDrafts(key, [b]);
    expect(revoked).toEqual(["blob:a"]);
    expect(store().entries[key]?.uploads).toEqual({});
  });

  it("ignores an upload that lands after its draft was removed or replaced", () => {
    const key = composerAttachmentKey("task-1");
    const a = draft("a");
    store().recordUpload(key, "a", uploadOf(a));
    expect(store().entries[key]).toBeUndefined();
    store().setDrafts(key, [draft("a")]);
    // Same id, a different file: the late result belongs to the old one.
    store().recordUpload(key, "a", uploadOf(a));
    expect(store().entries[key]?.uploads).toEqual({});
  });

  it("moves a composer's attachments to the chat it now belongs to", () => {
    const from = `${EPHEMERAL_COMPOSER_KEY_PREFIX}x`;
    const a = draft("a", "blob:a");
    store().setDrafts(from, [a]);
    store().moveEntry(from, composerAttachmentKey("task-1"));
    expect(store().entries[from]).toBeUndefined();
    expect(store().entries[composerAttachmentKey("task-1")]?.drafts).toEqual([a]);
    expect(revoked).toEqual([]);
  });

  it("keeps only the newest composer-instance entries", () => {
    for (let index = 0; index <= MAX_EPHEMERAL_COMPOSER_ENTRIES; index += 1) {
      store().setDrafts(`${EPHEMERAL_COMPOSER_KEY_PREFIX}${index}`, [draft(`d${index}`, `blob:${index}`)]);
    }
    store().setDrafts(composerAttachmentKey("task-1"), [draft("t")]);
    const keys = Object.keys(store().entries);
    expect(keys).not.toContain(`${EPHEMERAL_COMPOSER_KEY_PREFIX}0`);
    expect(keys).toContain(`${EPHEMERAL_COMPOSER_KEY_PREFIX}${MAX_EPHEMERAL_COMPOSER_ENTRIES}`);
    expect(keys).toContain(composerAttachmentKey("task-1"));
    expect(revoked).toEqual(["blob:0"]);
  });

  it("logout drops every entry", () => {
    store().setDrafts(composerAttachmentKey("task-1"), [draft("a", "blob:a")]);
    resetLiveAuthenticatedState();
    expect(store().entries).toEqual({});
    expect(revoked).toEqual(["blob:a"]);
    expect(EMPTY_COMPOSER_ATTACHMENTS.drafts).toEqual([]);
  });
});
