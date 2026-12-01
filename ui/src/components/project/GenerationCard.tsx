import { useEffect, useRef, useState } from "react";
import { loadPreparedAgentPreviewHtml } from "@/lib/agent-preview-assets";
import { cachedAgentPreviewUrl, loadAgentPreviewUrl } from "@/lib/agent-preview-url-cache";
import { appendPreviewVersion } from "@/lib/agent-session-file-url";
import { buildArtifactPreviewSrcDoc } from "@/lib/artifact-preview-html";
import { STORAGE_KEYS } from "@/lib/storage-keys";

export function useResolvedArtifactPreviewUrl(
  legacyUrl: string | null,
  agentSessionId: string | null,
  previewVersion?: string | null,
): string | null {
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(
    () =>
      (legacyUrl
        ? appendPreviewVersion(legacyUrl, previewVersion)
        : cachedAgentPreviewUrl(agentSessionId, previewVersion)) ?? null,
  );

  useEffect(() => {
    if (legacyUrl) {
      setResolvedUrl(appendPreviewVersion(legacyUrl, previewVersion));
      return;
    }
    if (!agentSessionId) {
      setResolvedUrl(null);
      return;
    }

    const cached = cachedAgentPreviewUrl(agentSessionId, previewVersion);
    if (cached !== undefined) {
      setResolvedUrl(cached);
      return;
    }

    let cancelled = false;
    setResolvedUrl(null);
    void loadAgentPreviewUrl(agentSessionId, previewVersion).then((nextUrl) => {
      if (!cancelled) setResolvedUrl(nextUrl);
    });
    return () => {
      cancelled = true;
    };
  }, [agentSessionId, legacyUrl, previewVersion]);

  return resolvedUrl;
}

export function ArtifactPreviewFrame({
  url,
  title,
  scale,
  width,
  height,
}: {
  url: string;
  title: string;
  scale: number;
  width: string;
  height: string;
}) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [srcDoc, setSrcDoc] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState(false);
  const [retryEpoch, setRetryEpoch] = useState(0);
  // Two distinct signals from the same observer:
  // - `hasNeared` is a one-way latch (false→true once the card first enters the
  //   viewport buffer) that TRIGGERS the single, lazy srcDoc fetch.
  // - `isVisible` is reciprocal (tracks whether the card is currently in the
  //   buffer) and gates whether the live <iframe> is MOUNTED. The iframe is torn
  //   down when the card scrolls away, so a long Recents/Projects grid never
  //   holds more than ~a screenful of live compositor layers — they used to
  //   accumulate monotonically, never released, until the tab pinned the GPU.
  // Keeping the fetch keyed on `hasNeared` (not `isVisible`) means scrolling
  // past a card mid-fetch still lets it finish and cache, instead of stranding
  // the card blank. Re-entry is then an instant remount from the retained,
  // non-interactive (script- and animation-free) srcDoc.
  const [hasNeared, setHasNeared] = useState(false);
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") {
      // SSR / test environments without IntersectionObserver: treat as visible.
      setHasNeared(true);
      setIsVisible(true);
      return;
    }
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        setIsVisible(entry.isIntersecting);
        if (entry.isIntersecting) setHasNeared(true);
      },
      { rootMargin: "200px" },
    );
    observer.observe(wrapper);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    void retryEpoch;
    // Fetch once the card first nears the viewport; re-run only when the URL
    // changes (new version). Not keyed on `isVisible`, so a scroll-away mid-
    // fetch does not abort the in-flight request — it completes and caches.
    if (!hasNeared) return;
    let cancelled = false;
    const controller = new AbortController();
    setSrcDoc(null);
    setPreviewError(false);
    const token = localStorage.getItem(STORAGE_KEYS.authToken);
    const init: RequestInit = token
      ? { credentials: "include", signal: controller.signal, headers: { Authorization: `Bearer ${token}` } }
      : { credentials: "include", signal: controller.signal };
    loadPreparedAgentPreviewHtml(url, { sourceUrl: url, fetchInit: init })
      .then((prepared) => {
        return buildArtifactPreviewSrcDoc(prepared, url, { interactive: false });
      })
      .then((nextSrcDoc) => {
        if (!cancelled) setSrcDoc(nextSrcDoc);
      })
      .catch(() => {
        if (!cancelled) setPreviewError(true);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [hasNeared, retryEpoch, url]);

  return (
    <div ref={wrapperRef} className="absolute inset-0">
      {isVisible && srcDoc ? (
        <iframe
          srcDoc={srcDoc}
          title={title}
          aria-hidden="true"
          tabIndex={-1}
          loading="lazy"
          sandbox="allow-scripts"
          className="pointer-events-none absolute left-0 top-0 border-0 bg-white"
          style={{
            width,
            height,
            transform: `scale(${scale})`,
            transformOrigin: "top left",
          }}
        />
      ) : isVisible && previewError ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-card/90 px-3 text-center text-xs text-muted-foreground">
          <span>Preview unavailable</span>
          <button
            type="button"
            className="underline"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setRetryEpoch((value) => value + 1);
            }}
          >
            Retry
          </button>
        </div>
      ) : null}
    </div>
  );
}

export { formatRelativeDate } from "@/lib/relative-date";
