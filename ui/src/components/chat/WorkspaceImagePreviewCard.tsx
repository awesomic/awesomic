import { memo, type ReactElement, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui";
import { buildFileDownloadUrl, buildFileUrl } from "../../api/cwd-files";
import {
  type WorkspaceFailureKind,
  workspaceFailureAllowsRetry,
  workspaceFailurePhrase,
} from "../../lib/workspace-failure";
import { useImageGallery } from "../shared/image-gallery";
import {
  type ChatImageLayout,
  chatImageFrameVariants,
  chatImagePlaceholderVariants,
  chatImageVariants,
} from "./chat-image";
import { WorkspaceImageErrorTile } from "./WorkspaceImageErrorTile";
import { WorkspacePublicationImage } from "./WorkspacePublicationImage";
import { lightboxStatusFor } from "./workspace-image-lightbox-status";

export interface WorkspaceImagePreviewCardProps {
  sessionId: string;
  path: string;
  /** What the image shows, as the agent described it; empty for a bare path reference. */
  alt?: string | undefined;
  /** `single` on its own; `tile` inside a `ChatImageGrid` of several. */
  layout?: ChatImageLayout | undefined;
}

/**
 * An image an assistant reply shows: embedded with `![alt](path)`, or a path-only
 * fallback for an image the reply names. Tapping it opens the full-screen viewer.
 * This is intentionally separate from GeneratedImageCard: a workspace file
 * reference has no honest imagegen id, model, cost, or timing metadata.
 */
export const WorkspaceImagePreviewCard = memo(function WorkspaceImagePreviewCard({
  sessionId,
  path,
  alt = "",
  layout = "single",
}: WorkspaceImagePreviewCardProps): ReactElement {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const publicationKey = `${sessionId}\0${path}`;
  const [publicationState, setPublicationState] = useState<{
    key: string;
    phase: "loading" | "loaded" | "exhausted";
    failure: WorkspaceFailureKind | null;
  }>({ key: publicationKey, phase: "loading", failure: null });
  const [retryToken, setRetryToken] = useState(0);
  const url = buildFileUrl(sessionId, path);
  const [openUrl, setOpenUrl] = useState(url);
  const fileName = path.split("/").pop() || path;
  const label = alt || fileName;
  const publicationPhase = publicationState.key === publicationKey ? publicationState.phase : "loading";
  const publicationFailure = publicationState.key === publicationKey ? publicationState.failure : null;
  const imageFailed = publicationPhase === "exhausted";
  // The raw file URL 404s until publication lands, so the viewer waits for decoded bytes.
  const imageReady = publicationPhase === "loaded";

  useEffect(() => {
    setOpenUrl(url);
  }, [url]);

  const itemId = `workspace:${publicationKey}`;
  const gallery = useImageGallery(
    [
      {
        id: itemId,
        url: openUrl,
        name: fileName,
        alt: label,
        downloadUrl: buildFileDownloadUrl(sessionId, path),
        // The file route, never the viewer's `blob:` source: the route keeps
        // its sandbox headers in a new tab.
        openInNewTabUrl: url,
        status: lightboxStatusFor(publicationPhase),
        trigger: () => triggerRef.current,
      },
    ],
    triggerRef,
  );

  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="media"
        size="media"
        className={imageFailed ? "hidden" : chatImageFrameVariants({ layout })}
        aria-label={`Open ${label} full screen`}
        aria-haspopup="dialog"
        aria-disabled={!imageReady}
        tabIndex={imageReady ? undefined : -1}
        onClick={() => {
          if (imageReady) gallery.open(itemId);
        }}
      >
        <WorkspacePublicationImage
          sessionId={sessionId}
          path={path}
          src={url}
          alt={alt}
          loading="lazy"
          decoding="async"
          className={chatImageVariants({ layout })}
          placeholderClassName={chatImagePlaceholderVariants({ layout })}
          wrapperClassName={layout === "tile" ? "size-full" : undefined}
          retryToken={retryToken}
          onPublicationStateChange={(phase, failure) =>
            setPublicationState({ key: publicationKey, phase, failure: failure ?? null })
          }
          onPublicationSourceChange={(nextUrl) => setOpenUrl((current) => (current === nextUrl ? current : nextUrl))}
        />
      </Button>
      {imageFailed ? (
        <WorkspaceImageErrorTile
          cause={publicationFailure ? workspaceFailurePhrase(publicationFailure) : "This file isn't available."}
          canRetry={publicationFailure ? workspaceFailureAllowsRetry(publicationFailure) : true}
          onRetry={() => setRetryToken((token) => token + 1)}
          href={url}
          openLabel={`Open ${fileName}`}
        />
      ) : null}
      {gallery.viewer}
    </>
  );
});
