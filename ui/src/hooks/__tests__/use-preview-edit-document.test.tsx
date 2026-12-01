import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PREVIEW_EDIT_PING_MESSAGE, PREVIEW_EDIT_READY_MESSAGE } from "@/lib/preview-edit-protocol";
import { useEditStore } from "@/stores/edit-store";
import { useRenderedPreviewSourceStore } from "@/stores/rendered-preview-source-store";
import { type PreviewEditDocument, usePreviewEditDocument } from "../use-preview-edit-document";

const originalGlobals = { window: globalThis.window, document: globalThis.document };

let root: Root;
let latest: PreviewEditDocument | null;
let posted: unknown[];
let frameWindow: { postMessage: (message: unknown) => void };
let frameRef: RefObject<HTMLIFrameElement | null>;

function Probe({ interactive }: { interactive: boolean }) {
  latest = usePreviewEditDocument(frameRef, interactive);
  return null;
}

async function mount(interactive = true): Promise<void> {
  root = createRoot(globalThis.document.getElementById("root") as HTMLElement);
  await act(async () => root.render(<Probe interactive={interactive} />));
}

/** A message from `source` (the frame's own window unless another is given). */
async function receive(data: unknown, source: unknown = frameWindow): Promise<void> {
  const event = new globalThis.window.Event("message");
  Object.assign(event, { data, source });
  await act(async () => {
    globalThis.window.dispatchEvent(event);
  });
}

const ready = (nonce: string, scope = "mobile") => ({ type: PREVIEW_EDIT_READY_MESSAGE, scope, nonce });

beforeEach(() => {
  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = document as unknown as Document;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  posted = [];
  latest = null;
  frameWindow = { postMessage: (message) => posted.push(message) };
  frameRef = {
    current: { contentWindow: frameWindow, dataset: { previewDocument: "doc-1" } } as unknown as HTMLIFrameElement,
  };
  useEditStore.setState({ editScope: null, editDocumentNonce: null });
  useRenderedPreviewSourceStore.setState({ sources: {}, ended: {}, pages: {}, saving: {} });
});

afterEach(async () => {
  await act(async () => root.unmount());
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  globalThis.window = originalGlobals.window;
  globalThis.document = originalGlobals.document;
});

describe("usePreviewEditDocument", () => {
  test("asks the frame once on mount, so an announcement made before it is never missed", async () => {
    await mount();
    expect(posted).toEqual([{ type: PREVIEW_EDIT_PING_MESSAGE }]);
  });

  test("each ready from the frame's document sets the scope and document and replays the fresh document", async () => {
    await mount();
    expect(latest?.readySeq).toBe(0);
    await receive(ready("doc-1", "mobile"));
    expect(useEditStore.getState()).toMatchObject({ editScope: "mobile", editDocumentNonce: "doc-1" });
    expect(latest?.readySeq).toBe(1);
    // Crossing the breakpoint or reloading: the document announces again.
    await receive(ready("doc-1", "desktop"));
    expect(useEditStore.getState().editScope).toBe("desktop");
    expect(latest?.readySeq).toBe(2);
  });

  test("ignores a ready for another document or from another window", async () => {
    await mount();
    await receive(ready("doc-stale"));
    await receive(ready("doc-1"), { postMessage: () => {} });
    expect(useEditStore.getState()).toMatchObject({ editScope: null, editDocumentNonce: null });
    expect(latest?.readySeq).toBe(0);
  });

  test("picking turns on only once the document's source is known, and only while interactive", async () => {
    await mount();
    await receive(ready("doc-1"));
    expect(latest?.canPick).toBe(false);
    await act(async () => useRenderedPreviewSourceStore.getState().hold("doc-1", "<p>page</p>", "page.html"));
    expect(latest?.canPick).toBe(true);
    await act(async () => root.render(<Probe interactive={false} />));
    expect(latest?.canPick).toBe(false);
  });
});
