import { type ReactElement, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { buildFileVersionContentUrl, type PreviewVersionSource } from "@/api/file-versions";
import { Button } from "@/components/ui/button";
import { usePreviewLinkRelay } from "@/hooks/use-preview-link-relay";
import { usePreviewRefreshKey } from "@/hooks/use-preview-refresh-key";
import { ARTIFACT_IFRAME_SANDBOX } from "@/lib/artifact-iframe-sandbox";
import {
  buildPreparedPreviewDocumentCacheKey,
  buildPreparedPreviewDocumentIdentity,
  PREPARED_PREVIEW_LOAD_TIMEOUT_MS,
  type PreparedPreviewDocumentCache,
  PreparedPreviewDocumentLoadTimeoutError,
} from "@/lib/prepared-preview-document-cache";
import { withPreviewRuntime } from "@/lib/preview-arrow-relay";
import { shouldSuppressPreviewRefresh } from "@/lib/preview-edit-protocol";
import type { ProjectLinkRef } from "@/lib/project-html-asset-ref";
import { useEditStore } from "@/stores/edit-store";
import { usePreviewStore } from "@/stores/preview-store";
import { useRenderedPreviewSourceStore } from "@/stores/rendered-preview-source-store";
import { uuid } from "@/utils/uuid";
import { AgentPreviewAssetUnavailableError, previewUnavailableMessage } from "../../../lib/agent-preview-assets";
import {
  attachLazyPreviewAssetBridge,
  type PreparedAgentPreviewDocument,
} from "../../../lib/agent-preview-lazy-assets";
import { buildPreviewFetchInit, loadPreparedPreviewDocument, resolvePreviewUrls } from "./inlined-preview-html";
import type { PreviewRendererProps } from "./renderer-utils";

/** A prepared document as one frame shows it, with the token its runtime reports. */
interface ShownPreviewDocument extends PreparedAgentPreviewDocument {
  frameNonce: string;
  relayArrowKeys: boolean;
}

function showPreparedDocument(document: PreparedAgentPreviewDocument, relayArrowKeys: boolean): ShownPreviewDocument {
  const frameNonce = uuid();
  return {
    ...document,
    html: withPreviewRuntime(document.html, relayArrowKeys, frameNonce),
    frameNonce,
    relayArrowKeys,
  };
}

export interface HtmlPreviewProps extends PreviewRendererProps {
  iframeRef?: RefObject<HTMLIFrameElement | null>;
  relayArrowKeys?: boolean;
  /** When set, load HTML bytes from this historical version instead of the live session file. */
  versionSource?: PreviewVersionSource | null;
  preparedDocumentCache?: PreparedPreviewDocumentCache;
  onRenderedDocumentIdentityChange?: (identity: string | null) => void;
  /** Opens a project file or folder the page links to; without it those links do nothing. */
  onOpenLink?: (target: ProjectLinkRef) => void;
}

export function HtmlPreview({
  sessionId,
  path,
  iframeRef,
  relayArrowKeys = false,
  versionSource = null,
  preparedDocumentCache,
  onRenderedDocumentIdentityChange,
  onOpenLink,
}: HtmlPreviewProps): ReactElement {
  const localRef = useRef<HTMLIFrameElement | null>(null);
  const resolvedRef = iframeRef ?? localRef;
  const autoRefreshKey = usePreviewRefreshKey(path);
  const [manualRefreshKey, setManualRefreshKey] = useState(0);
  // Echo-suppression (§52 spike Q5): while this file is open in edit-mode, our own
  // source writes would bump the refresh key and reload the iframe — flashing and
  // dropping the live edit. Freeze the key during edit-mode so the live iframe
  // copy stays put; on exit the key jumps to its latest value for one clean reload.
  const editActive = useEditStore((s) => s.editModeTaskId !== null);
  const editedPath = useEditStore((s) => s.editedPath);
  // Persisted edit-mode writes don't emit a `file_write` SSE (the FS watcher is
  // run-scoped), so fold their count into the key — frozen while editing, it
  // thaws on exit to drive the one clean reload of the persisted source.
  const persistWriteSeq = useEditStore((s) => s.persistWriteSeq);
  // Manual reload from the fullscreen "Reload preview" button — a bump here folds
  // into the refresh key like an auto-refresh, driving the same refetch → remount
  // → start-animation replay path. Dormant since usePreviewRefreshKey took over
  // run-settle refresh; this is its sole live consumer.
  const globalRefreshKey = usePreviewStore((s) => s.refreshKey);
  const [preparedDocument, setPreparedDocument] = useState<ShownPreviewDocument | null>(null);
  // A frame whose edit session ended still shows that session's live edits, so
  // the editor forgot its source until the frame reloads.
  const frameSourceKnown = useRenderedPreviewSourceStore(
    (s) => preparedDocument === null || s.sources[preparedDocument.frameNonce] !== undefined,
  );
  const suppressRefresh = shouldSuppressPreviewRefresh(editedPath, path, editActive, frameSourceKnown);
  const liveRefreshKey = autoRefreshKey + manualRefreshKey + persistWriteSeq + globalRefreshKey;
  const frozenRefreshKeyRef = useRef(liveRefreshKey);
  useEffect(() => {
    if (!suppressRefresh) frozenRefreshKeyRef.current = liveRefreshKey;
  }, [suppressRefresh, liveRefreshKey]);
  const refreshKey = suppressRefresh ? frozenRefreshKeyRef.current : liveRefreshKey;
  // The page on screen: while the next page loads the previous one stays visible, and its links
  // must resolve against its own folder, not the next page's.
  const [renderedPath, setRenderedPath] = useState<string | null>(null);
  usePreviewLinkRelay(resolvedRef, renderedPath, onOpenLink);
  const [error, setError] = useState<string | null>(null);

  const { previewUrl, assetPreviewUrl } = useMemo(
    () => resolvePreviewUrls(sessionId, path, refreshKey),
    [sessionId, path, refreshKey],
  );

  // A pinned historical version loads its bytes from the version endpoint; the
  // live file otherwise. Assets + <base href> still resolve against previewUrl.
  const htmlSourceUrl = useMemo(
    () => (versionSource ? buildFileVersionContentUrl(versionSource.fileId, versionSource.versionNumber) : previewUrl),
    [versionSource, previewUrl],
  );
  const documentIdentity = useMemo(
    () => buildPreparedPreviewDocumentIdentity(sessionId, path, versionSource),
    [sessionId, path, versionSource],
  );
  const cacheKey = useMemo(
    () => buildPreparedPreviewDocumentCacheKey(previewUrl, htmlSourceUrl),
    [htmlSourceUrl, previewUrl],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: cacheKey is the content revision trigger for pre-paint interaction gating
  useLayoutEffect(() => {
    onRenderedDocumentIdentityChange?.(null);
  }, [cacheKey, onRenderedDocumentIdentityChange]);

  useEffect(() => {
    const controller = preparedDocumentCache ? null : new AbortController();
    let cancelled = false;
    let didTimeout = false;
    setError(null);
    const timeoutId = controller
      ? setTimeout(() => {
          didTimeout = true;
          controller.abort();
        }, PREPARED_PREVIEW_LOAD_TIMEOUT_MS)
      : null;
    const sharedLoad = preparedDocumentCache
      ? preparedDocumentCache.acquireLazy(cacheKey, (signal) =>
          loadPreparedPreviewDocument(previewUrl, assetPreviewUrl, {
            fetchInit: buildPreviewFetchInit(signal),
            sourceUrl: htmlSourceUrl,
          }),
        )
      : null;
    const load =
      sharedLoad?.promise ??
      loadPreparedPreviewDocument(previewUrl, assetPreviewUrl, {
        fetchInit: buildPreviewFetchInit(controller?.signal),
        sourceUrl: htmlSourceUrl,
      });

    void load
      .then((preparedDocument) => {
        if (cancelled) return;
        if (timeoutId !== null) clearTimeout(timeoutId);
        setRenderedPath(path);
        // A token of its own for each frame shown, even of a cached document,
        // so the editor can tell this frame from another copy of the page. The
        // same document coming back (a hidden tab shown again re-runs this
        // load) keeps the frame it has, so nothing reloads.
        setPreparedDocument((shown) =>
          shown?.documentNonce === preparedDocument.documentNonce && shown.relayArrowKeys === relayArrowKeys
            ? shown
            : showPreparedDocument(preparedDocument, relayArrowKeys),
        );
        onRenderedDocumentIdentityChange?.(documentIdentity);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (timeoutId !== null) clearTimeout(timeoutId);
        onRenderedDocumentIdentityChange?.(null);
        setError(
          didTimeout || err instanceof PreparedPreviewDocumentLoadTimeoutError
            ? "Preview took too long to load."
            : err instanceof AgentPreviewAssetUnavailableError
              ? previewUnavailableMessage(err.reason)
              : "Preview content could not be prepared safely. Retry the preview.",
        );
      });

    return () => {
      cancelled = true;
      if (timeoutId !== null) clearTimeout(timeoutId);
      sharedLoad?.release();
      controller?.abort();
    };
  }, [
    htmlSourceUrl,
    previewUrl,
    assetPreviewUrl,
    relayArrowKeys,
    preparedDocumentCache,
    cacheKey,
    documentIdentity,
    onRenderedDocumentIdentityChange,
    path,
  ]);

  // The visual editor saves edits made in this frame against its source: held
  // while the frame shows the document, before paint so the frame's first
  // render already counts as known, and released when it stops.
  useLayoutEffect(() => {
    if (!preparedDocument) return;
    const { frameNonce, source } = preparedDocument;
    useRenderedPreviewSourceStore.getState().hold(frameNonce, source, path);
    return () => useRenderedPreviewSourceStore.getState().release(frameNonce);
  }, [preparedDocument, path]);

  useLayoutEffect(() => {
    const iframe = resolvedRef.current;
    if (!iframe || !preparedDocument) return;
    return attachLazyPreviewAssetBridge({
      iframe,
      documentNonce: preparedDocument.documentNonce,
      assets: preparedDocument.lazyAssets,
      fetchInit: buildPreviewFetchInit(),
      documentUrl: preparedDocument.documentUrl,
    });
  }, [preparedDocument, resolvedRef]);

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-xs text-muted-foreground">
        <span>{error}</span>
        <Button variant="outline" size="sm" onClick={() => setManualRefreshKey((k) => k + 1)}>
          Retry
        </Button>
      </div>
    );
  }

  if (!preparedDocument) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">Loading preview…</div>
    );
  }

  return (
    <iframe
      ref={resolvedRef}
      title="Agent preview"
      srcDoc={preparedDocument.html}
      // Same token the document's width report carries, so the preview can tell
      // this document's reports from the previous one's in the same frame.
      data-preview-document={preparedDocument.frameNonce}
      className="h-full w-full border-0 bg-background"
      referrerPolicy="no-referrer"
      sandbox={ARTIFACT_IFRAME_SANDBOX}
    />
  );
}
