import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.document;
g.navigator = dom.window.navigator;
g.IS_REACT_ACT_ENVIRONMENT = true;

import { previewFileKey, usePreviewFilePrefsStore } from "../../stores/preview-file-prefs-store";
import { usePreviewStore } from "../../stores/preview-store";
import { usePreviewFileViewport } from "../use-preview-file-viewport";

const RATES = previewFileKey("session-1", "ad/screens/rates.html");
const SITE = previewFileKey("session-1", "index.html");

let root: Root | null = null;

function Probe({ fileKey }: { fileKey: string | null }) {
  usePreviewFileViewport(fileKey);
  return null;
}

async function show(fileKey: string | null): Promise<void> {
  await act(async () => {
    if (!root) root = createRoot(dom.document.getElementById("root") as unknown as Element);
    root.render(<Probe fileKey={fileKey} />);
  });
}

async function pick(viewport: "desktop" | "tablet" | "mobile"): Promise<void> {
  await act(async () => {
    usePreviewStore.getState().setViewport(viewport);
  });
}

describe("usePreviewFileViewport", () => {
  beforeEach(() => {
    usePreviewFilePrefsStore.setState({ viewportByFile: {}, dismissedPhoneHintByFile: {} });
    usePreviewStore.setState({ viewport: "desktop" });
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
  });

  test("each file keeps the mode picked for it, and a file never picked opens in Desktop", async () => {
    await show(RATES);
    await pick("mobile");
    expect(usePreviewFilePrefsStore.getState().viewportByFile[RATES]).toBe("mobile");

    await show(SITE);
    expect(usePreviewStore.getState().viewport).toBe("desktop");
    // Opening the next file must not record the previous file's mode for it.
    expect(usePreviewFilePrefsStore.getState().viewportByFile[SITE]).toBeUndefined();

    await show(RATES);
    expect(usePreviewStore.getState().viewport).toBe("mobile");
  });

  test("going back to Desktop forgets the file's stored mode", async () => {
    await show(RATES);
    await pick("tablet");
    await pick("desktop");
    expect(usePreviewFilePrefsStore.getState().viewportByFile).toEqual({});
  });

  test("returning to a file after a non-HTML preview restores its mode instead of overwriting it", async () => {
    await show(RATES);
    await pick("mobile");
    await show(null);
    await pick("desktop");
    await show(RATES);
    expect(usePreviewStore.getState().viewport).toBe("mobile");
    expect(usePreviewFilePrefsStore.getState().viewportByFile[RATES]).toBe("mobile");
  });

  test("a non-HTML preview (no file key) leaves the mode alone", async () => {
    usePreviewStore.setState({ viewport: "tablet" });
    await show(null);
    expect(usePreviewStore.getState().viewport).toBe("tablet");
  });
});
