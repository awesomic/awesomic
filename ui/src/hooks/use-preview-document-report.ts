import { type RefObject, useEffect, useState } from "react";
import {
  acceptPreviewDocumentReport,
  isSamePreviewDocumentReport,
  type PreviewDocumentReport,
} from "@/lib/preview-document-width";

/**
 * The previewed page's own report of its size (declared viewport width, where
 * its body ends), or `null` until one arrives. Only reports from the document
 * this preview's iframe holds now count (its token matches the iframe's
 * `data-preview-document`), and the last report is dropped when the file
 * changes, so a new file is never shown with the previous one's size.
 */
export function usePreviewDocumentReport({
  iframeRef,
  enabled,
  documentIdentity,
}: {
  iframeRef: RefObject<HTMLIFrameElement | null>;
  enabled: boolean;
  documentIdentity: string | null;
}): PreviewDocumentReport | null {
  const [report, setReport] = useState<PreviewDocumentReport | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new document must not inherit the previous report.
  useEffect(() => {
    setReport(null);
  }, [documentIdentity]);

  useEffect(() => {
    if (!enabled) return;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      const next = acceptPreviewDocumentReport(
        event.data,
        event.source,
        frame?.contentWindow,
        frame?.dataset.previewDocument,
      );
      if (next) setReport((prev) => (isSamePreviewDocumentReport(prev, next) ? prev : next));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [enabled, iframeRef]);

  return enabled ? report : null;
}
