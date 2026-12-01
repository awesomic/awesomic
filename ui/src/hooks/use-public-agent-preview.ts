import { useEffect, useState } from "react";
import {
  AgentPreviewAssetUnavailableError,
  type AgentPreviewAssetUnavailableReason,
  buildViewerPreviewFetchInit,
  previewUnavailableMessage,
} from "../lib/agent-preview-assets";
import { withPreviewRuntime } from "../lib/preview-arrow-relay";
import { loadPublicAgentPreviewContent, type PublicAgentPreviewContent } from "../lib/public-agent-preview-content";
import { STORAGE_KEYS } from "../lib/storage-keys";

export function usePublicAgentPreview(previewUrl: string | null, filePath: string | null) {
  const [content, setContent] = useState<PublicAgentPreviewContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorReason, setErrorReason] = useState<AgentPreviewAssetUnavailableReason | null>(null);
  const [retryEpoch, setRetryEpoch] = useState(0);

  useEffect(() => {
    void retryEpoch;
    if (!previewUrl || !filePath) {
      setContent(null);
      setErrorReason(null);
      setError(filePath ? "Preview link is invalid." : "No shared file selected.");
      return;
    }
    const controller = new AbortController();
    setContent(null);
    setError(null);
    setErrorReason(null);
    void loadPublicAgentPreviewContent(previewUrl, filePath, {
      fetchInit: buildCurrentViewerPreviewFetchInit(controller.signal),
    })
      .then((prepared) => {
        if (!controller.signal.aborted) {
          setContent(
            prepared.kind === "html" ? { ...prepared, html: withPreviewRuntime(prepared.html, true) } : prepared,
          );
        }
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setErrorReason(cause instanceof AgentPreviewAssetUnavailableError ? cause.reason : null);
          setError(
            cause instanceof AgentPreviewAssetUnavailableError
              ? previewUnavailableMessage(cause.reason)
              : "Preview content could not be prepared safely. Retry the preview.",
          );
        }
      });
    return () => controller.abort();
  }, [filePath, previewUrl, retryEpoch]);

  return { content, error, errorReason, retry: () => setRetryEpoch((value) => value + 1) };
}

export function buildCurrentViewerPreviewFetchInit(signal: AbortSignal): RequestInit {
  let token: string | null = null;
  try {
    token = localStorage.getItem(STORAGE_KEYS.authToken);
  } catch {
    // Cookie auth remains available when local storage is inaccessible.
  }
  return buildViewerPreviewFetchInit(token, signal);
}
