import { type RefObject, useEffect, useState } from "react";
import { isPreviewEditReadyMessage, PREVIEW_EDIT_PING_MESSAGE } from "@/lib/preview-edit-protocol";
import { useEditStore } from "@/stores/edit-store";
import { useRenderedPreviewSourceStore } from "@/stores/rendered-preview-source-store";

export interface PreviewEditDocument {
  /**
   * Bumped on every `edit-ready` from the frame's current document: when it
   * loads, answers a ping, crosses the breakpoint or reloads. A reloaded
   * document starts with no live edits, no tracked element and no styles
   * request, and a crossing can change the element's styles, so effects keyed
   * on it re-send all three.
   */
  readySeq: number;
  /**
   * Picking is on only once the document's exact source is known, so every
   * edit is made on a document the save can rebase from (a frame still showing
   * an ended session's live edits waits for its reload).
   */
  canPick: boolean;
}

/**
 * The page document the visual editor edits in this frame. Its `edit-ready`
 * (accepted only from the frame's own window, for the document nonce the frame
 * carries) sets the edit scope and document in the store; the frame is asked
 * once on mount, because the page announces itself on install, which can come
 * before this hook runs.
 */
export function usePreviewEditDocument(
  iframeRef: RefObject<HTMLIFrameElement | null> | undefined,
  interactive: boolean,
): PreviewEditDocument {
  const setEditScope = useEditStore((s) => s.setEditScope);
  const setEditDocument = useEditStore((s) => s.setEditDocument);
  const [readySeq, setReadySeq] = useState(0);
  const documentNonce = useEditStore((s) => s.editDocumentNonce);
  const sourceKnown = useRenderedPreviewSourceStore(
    (s) => documentNonce !== null && s.sources[documentNonce] !== undefined,
  );

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const frame = iframeRef?.current;
      if (!frame?.contentWindow || e.source !== frame.contentWindow) return;
      if (!isPreviewEditReadyMessage(e.data, frame.dataset.previewDocument)) return;
      setEditScope(e.data.scope);
      setEditDocument(e.data.nonce);
      setReadySeq((n) => n + 1);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [iframeRef, setEditScope, setEditDocument]);

  useEffect(() => {
    // nosemgrep
    iframeRef?.current?.contentWindow?.postMessage({ type: PREVIEW_EDIT_PING_MESSAGE }, "*");
  }, [iframeRef]);

  return { readySeq, canPick: interactive && sourceKnown };
}
