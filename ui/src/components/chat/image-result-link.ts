import { buildFileUrl } from "../../api/cwd-files";
import { resolveWorkspaceFileLink } from "../../lib/workspace-link";

export const UNSUPPORTED_IMAGE_RESULT_LABEL = "Generated image unavailable";

type ImageResultLink =
  | { readonly kind: "workspace"; readonly path: string; readonly url: string }
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "unsupported" };

export function resolveImageResultDirectory(rawUrl: string): string | null {
  const workspacePath = resolveWorkspaceFileLink(rawUrl);
  if (!workspacePath) return null;
  const separatorIndex = workspacePath.lastIndexOf("/");
  return separatorIndex >= 0 ? workspacePath.slice(0, separatorIndex + 1) : "./";
}

/**
 * Classify an image tool-result target before rendering it. Workspace files
 * receive the authenticated session URL; only valid HTTPS targets can become
 * external links. Every other scheme stays inert.
 */
export function resolveImageResultLink(sessionId: string, rawUrl: string): ImageResultLink {
  const workspacePath = resolveWorkspaceFileLink(rawUrl);
  if (workspacePath) return { kind: "workspace", path: workspacePath, url: buildFileUrl(sessionId, workspacePath) };

  try {
    const url = new URL(rawUrl.trim());
    if (url.protocol === "https:" && url.hostname) return { kind: "external", url: url.href };
  } catch {
    // A malformed tool result is not safe to expose as a link.
  }

  return { kind: "unsupported" };
}
