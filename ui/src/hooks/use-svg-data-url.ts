import { useEffect, useState } from "react";
import { blobToDataUrl } from "../lib/blob-to-data-url";

const SVG_MIME = "image/svg+xml";

/**
 * True when an attachment is an SVG (by MIME or `.svg` extension). SVG is
 * served as `application/octet-stream` (the "never serve SVG inline" XSS
 * guarantee), so a direct `<img src={serveUrl}>` can't render it — callers
 * must fetch the bytes and render a non-executing `data:`-URL instead.
 */
export function isSvgAttachment(mimeType: string | null | undefined, name?: string | null): boolean {
  const mime = (mimeType ?? "").toLowerCase().split(";")[0]?.trim();
  if (mime === SVG_MIME) return true;
  return /\.svg$/i.test(name ?? "");
}

export interface SvgDataUrlState {
  /** `data:image/svg+xml;base64,…` once fetched, else null (loading or failed). */
  src: string | null;
  failed: boolean;
}

/**
 * Fetch an SVG from an auth-bearing serve URL and expose it as a non-executing
 * `data:`-URL for `<img>`. Pass `null` to stay idle (e.g. for non-SVG images
 * that render directly from their URL). Mirrors the safe render path used by
 * the file previews — never injects SVG markup into the DOM.
 */
export function useSvgDataUrl(url: string | null): SvgDataUrlState {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!url) {
      setSrc(null);
      setFailed(false);
      return;
    }
    let cancelled = false;
    setSrc(null);
    setFailed(false);
    fetch(url, { credentials: "include" })
      .then(async (res) => (res.ok ? blobToDataUrl(await res.blob(), SVG_MIME) : null))
      .then((dataUrl) => {
        if (cancelled) return;
        if (dataUrl) setSrc(dataUrl);
        else setFailed(true);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [url]);

  return { src, failed };
}
