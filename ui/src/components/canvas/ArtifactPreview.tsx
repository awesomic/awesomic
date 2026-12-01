import { type ReactElement, type RefObject, Suspense, useEffect } from "react";
import type { WriteFileResponse } from "@/api/cwd-files";
import type { PreviewVersionSource } from "@/api/file-versions";
import { lazyPage } from "@/lib/lazy-page";
import type { PreparedPreviewDocumentCache } from "@/lib/prepared-preview-document-cache";
import type { ProjectLinkRef } from "@/lib/project-html-asset-ref";
import type { TaskConversationAccessLossHandler } from "@/lib/task-conversation-access-loss";
import { useArtifactDiscovery } from "../../hooks/useArtifactDiscovery";
import { previewTypeForPath } from "../../lib/preview-type";
import type { PreviewCommentConfig } from "../comments/MarkdownCommentLayer";
import { CodePreview } from "./preview-renderers/CodePreview";
import { EmptyPreview } from "./preview-renderers/EmptyPreview";
import { HtmlPreview } from "./preview-renderers/HtmlPreview";
import { ImagePreview } from "./preview-renderers/ImagePreview";
import { JsonPreview } from "./preview-renderers/JsonPreview";
import { LegacyArtifactPreview } from "./preview-renderers/LegacyArtifactPreview";

const MarkdownPreview = lazyPage(() =>
  import("./preview-renderers/MarkdownPreview").then((m) => ({ default: m.MarkdownPreview })),
);

import { PdfPreview } from "./preview-renderers/PdfPreview";
import { VideoPreview } from "./preview-renderers/VideoPreview";

export interface ArtifactPreviewProps {
  sessionId: string | null;
  /**
   * Fallback for pre-v2 tasks that have completed runs on disk but no
   * `agent_session` to anchor the chat-driven preview pipeline on.
   */
  legacyArtifact?: { runId: string; phase: string } | null;
  accessToken?: string | null;
  selectedPath?: string | null;
  fallbackPath?: string | null;
  iframeRef?: RefObject<HTMLIFrameElement | null>;
  onPreviewPathChange?: (path: string) => void;
  relayArrowKeys?: boolean;
  versionSource?: PreviewVersionSource | null;
  preparedDocumentCache?: PreparedPreviewDocumentCache;
  onRenderedDocumentIdentityChange?: (identity: string | null) => void;
  markdownCanEdit?: boolean;
  onMarkdownSaved?: (result: WriteFileResponse) => void;
  markdownAccessScopeKey?: string | null;
  onMarkdownAccessLoss?: TaskConversationAccessLossHandler;
  /** Opens a project file or folder a previewed Markdown or HTML document links to. */
  onOpenLink?: (target: ProjectLinkRef) => void;
  /** Comments on passages of a previewed Markdown document. */
  markdownComment?: PreviewCommentConfig | null;
  className?: string;
}

export function ArtifactPreview({
  sessionId,
  legacyArtifact,
  selectedPath,
  fallbackPath,
  iframeRef,
  onPreviewPathChange,
  relayArrowKeys = false,
  versionSource = null,
  preparedDocumentCache,
  onRenderedDocumentIdentityChange,
  markdownCanEdit = false,
  onMarkdownSaved,
  markdownAccessScopeKey = null,
  onMarkdownAccessLoss,
  onOpenLink,
  markdownComment = null,
  className,
}: ArtifactPreviewProps): ReactElement {
  const { preferredPath } = useArtifactDiscovery(sessionId);
  const resolvedFallbackPath = fallbackPath === undefined ? preferredPath : fallbackPath;
  const previewPath = selectedPath ?? resolvedFallbackPath ?? null;
  const type = previewTypeForPath(previewPath);

  useEffect(() => {
    if (previewPath && onPreviewPathChange) {
      onPreviewPathChange(previewPath);
    }
  }, [onPreviewPathChange, previewPath]);

  if (!sessionId) {
    if (legacyArtifact) {
      return (
        <LegacyArtifactPreview
          runId={legacyArtifact.runId}
          phase={legacyArtifact.phase}
          {...(className !== undefined && { className })}
        />
      );
    }
    return <EmptyPreview reason="no-session" {...(className !== undefined && { className })} />;
  }

  if (!previewPath || type === "none") {
    const reason = !previewPath ? "no-artifact" : "unknown-type";
    return (
      <EmptyPreview
        reason={reason}
        {...(previewPath !== null && { path: previewPath })}
        {...(className !== undefined && { className })}
      />
    );
  }

  const wrapClass = ["h-full w-full", className ?? ""].join(" ").trim();

  switch (type) {
    case "html":
      return (
        <HtmlPreview
          sessionId={sessionId}
          path={previewPath}
          relayArrowKeys={relayArrowKeys}
          versionSource={versionSource}
          {...(preparedDocumentCache !== undefined && { preparedDocumentCache })}
          {...(onRenderedDocumentIdentityChange !== undefined && { onRenderedDocumentIdentityChange })}
          {...(iframeRef !== undefined && { iframeRef })}
          {...(onOpenLink ? { onOpenLink } : {})}
        />
      );
    case "image":
      return <ImagePreview sessionId={sessionId} path={previewPath} />;
    case "video":
      return <VideoPreview sessionId={sessionId} path={previewPath} />;
    case "pdf":
      return <PdfPreview sessionId={sessionId} path={previewPath} />;
    case "markdown":
      return (
        <Suspense fallback={null}>
          <MarkdownPreview
            key={`${sessionId}:${previewPath}`}
            sessionId={sessionId}
            path={previewPath}
            canEdit={markdownCanEdit}
            accessScopeKey={markdownAccessScopeKey}
            {...(onMarkdownSaved ? { onSaved: onMarkdownSaved } : {})}
            {...(onMarkdownAccessLoss ? { onAccessLoss: onMarkdownAccessLoss } : {})}
            {...(onOpenLink ? { onOpenLink } : {})}
            comments={markdownComment}
          />
        </Suspense>
      );
    case "json":
      return <JsonPreview sessionId={sessionId} path={previewPath} />;
    case "code":
      return <CodePreview sessionId={sessionId} path={previewPath} />;
  }

  // Exhaustive check — TypeScript ensures all PreviewType values are handled above.
  return <EmptyPreview reason="unknown-type" className={wrapClass} />;
}
