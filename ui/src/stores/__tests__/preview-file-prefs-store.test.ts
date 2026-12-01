import { beforeEach, describe, expect, it } from "bun:test";
import { previewFileKey, usePreviewFilePrefsStore, withCappedEntry } from "@/stores/preview-file-prefs-store";

describe("withCappedEntry", () => {
  it("re-inserts an updated key last and drops the oldest past the limit", () => {
    const next = withCappedEntry({ a: 1, b: 2, c: 3 }, "a", 4, 3);
    expect(Object.keys(next)).toEqual(["b", "c", "a"]);
    expect(withCappedEntry(next, "d", 5, 3)).toEqual({ c: 3, a: 4, d: 5 });
  });

  it("removes a key when the value is undefined", () => {
    expect(withCappedEntry({ a: 1, b: 2 }, "a", undefined)).toEqual({ b: 2 });
  });
});

describe("usePreviewFilePrefsStore", () => {
  const key = previewFileKey("session-1", "ad/screens/rates.html");

  beforeEach(() => {
    usePreviewFilePrefsStore.setState({ viewportByFile: {}, dismissedPhoneHintByFile: {} });
  });

  it("remembers a non-desktop mode per file and forgets it when the user goes back to Desktop", () => {
    usePreviewFilePrefsStore.getState().rememberViewport(key, "mobile");
    expect(usePreviewFilePrefsStore.getState().viewportByFile).toEqual({ [key]: "mobile" });
    expect(
      usePreviewFilePrefsStore.getState().viewportByFile[previewFileKey("session-1", "index.html")],
    ).toBeUndefined();
    usePreviewFilePrefsStore.getState().rememberViewport(key, "desktop");
    expect(usePreviewFilePrefsStore.getState().viewportByFile).toEqual({});
  });

  it("keeps a dismissed phone hint per file", () => {
    usePreviewFilePrefsStore.getState().dismissPhoneHint(key);
    expect(usePreviewFilePrefsStore.getState().dismissedPhoneHintByFile).toEqual({ [key]: true });
  });
});
