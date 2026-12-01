import {
  AgentPreviewAssetUnavailableError,
  type InlineAgentPreviewImageAssetsOptions,
  loadBoundedAgentPreviewText,
  loadPreparedAgentPreviewDocument,
} from "./agent-preview-assets";
import type { PreparedAgentPreviewDocument } from "./agent-preview-lazy-assets";
import { buildAssetInlineConfig, probePreviewResource } from "./agent-preview-resource-policy";
import { previewTypeForPath } from "./preview-type";

export type PublicAgentPreviewMediaType = "image" | "video" | "pdf";

export type PublicAgentPreviewContent =
  | ({ kind: "html" } & PreparedAgentPreviewDocument)
  | { kind: "markdown"; source: string }
  | { kind: "media"; mediaType: PublicAgentPreviewMediaType };

export async function loadPublicAgentPreviewContent(
  previewUrl: string,
  filePath: string,
  options: InlineAgentPreviewImageAssetsOptions & { sourceUrl?: string } = {},
): Promise<PublicAgentPreviewContent> {
  const previewType = previewTypeForPath(filePath);
  switch (previewType) {
    case "html":
      return { kind: "html", ...(await loadPreparedAgentPreviewDocument(previewUrl, options)) };
    case "markdown":
      return { kind: "markdown", source: await loadBoundedAgentPreviewText(previewUrl, options) };
    case "image":
    case "video":
    case "pdf":
      await assertPublicPreviewFileReadable(previewUrl, options);
      return { kind: "media", mediaType: previewType };
    default:
      throw new AgentPreviewAssetUnavailableError("unsupported_dependency");
  }
}

/**
 * The browser streams media straight from the file URL, so its bytes never pass
 * through here. One bounded read still runs first, so a private or deleted file
 * shows the same sign-in or not-found state as a shared page, not a dead player.
 * The `<img>`, `<video>` and `<object>` that load the file carry cookies only, so
 * the check drops the bearer header and asks exactly as the player will.
 */
async function assertPublicPreviewFileReadable(
  previewUrl: string,
  options: InlineAgentPreviewImageAssetsOptions,
): Promise<void> {
  const headers = new Headers(options.fetchInit?.headers);
  headers.delete("Authorization");
  const cfg = buildAssetInlineConfig({ ...options, fetchInit: { ...options.fetchInit, cache: "no-store", headers } });
  try {
    await probePreviewResource(previewUrl, cfg);
  } finally {
    cfg.budget.dispose();
  }
}
