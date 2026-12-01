import { memo, type ReactElement, useEffect, useRef, useState } from "react";
import { buildFileDownloadUrl } from "../../api/cwd-files";
import type { ImagegenSingleImage } from "../../lib/imagegen-tool-result";
import {
  type WorkspaceFailureKind,
  workspaceFailureAllowsRetry,
  workspaceFailurePhrase,
} from "../../lib/workspace-failure";
import { useImageGallery } from "../shared/image-gallery";
import { Button } from "../ui/button";
import { chatImageFrameVariants, chatImagePlaceholderVariants, chatImageVariants } from "./chat-image";
import {
  resolveImageResultDirectory,
  resolveImageResultLink,
  UNSUPPORTED_IMAGE_RESULT_LABEL,
} from "./image-result-link";
import { WorkspaceImageErrorTile } from "./WorkspaceImageErrorTile";
import { WorkspacePublicationImage } from "./WorkspacePublicationImage";
import { lightboxStatusFor } from "./workspace-image-lightbox-status";

/**
 * Featured card for a single generated/edited image (n=1 generate_image or
 * any edit_image). Shows the image full-width with a caption underneath
 * naming the model used — the model indicator was removed from the prompt
 * composer, so the only place it surfaces is here, attached to the image it
 * actually produced.
 *
 * Relative workspace paths must be routed through the auth-bearing file endpoint
 * or the browser 401s on the bytes. Only safe HTTPS tool-result URLs are links;
 * rendering untrusted results in `<img>` would allow a forged result to beacon.
 */

export interface GeneratedImageCardProps {
  /** Session id for the chat run — required to build authenticated file URLs. */
  sessionId: string;
  payload: ImagegenSingleImage;
  elapsedLabel?: string | undefined;
  durationLabel?: string | undefined;
  altText?: string | undefined;
}

function formatCost(cost: number | undefined): string {
  if (cost === undefined || cost === 0) return "";
  return `$${cost.toFixed(3)}`;
}

export const GeneratedImageCard = memo(function GeneratedImageCard({
  sessionId,
  payload,
  elapsedLabel,
  durationLabel,
  altText,
}: GeneratedImageCardProps): ReactElement {
  const cardRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const publicationKey = `${sessionId}\0${payload.url}`;
  const [publicationState, setPublicationState] = useState<{
    key: string;
    phase: "loading" | "loaded" | "exhausted";
    failure: WorkspaceFailureKind | null;
  }>({ key: publicationKey, phase: "loading", failure: null });
  const [retryToken, setRetryToken] = useState(0);
  const imageResultLink = resolveImageResultLink(sessionId, payload.url);
  const workspaceUrl = imageResultLink.kind === "workspace" ? imageResultLink.url : null;
  const workspacePath = imageResultLink.kind === "workspace" ? imageResultLink.path : null;
  const imageName = workspacePath?.split("/").pop() ?? "Generated image";
  const externalUrl = imageResultLink.kind === "external" ? imageResultLink.url : null;
  const [lightboxUrl, setLightboxUrl] = useState(workspaceUrl);
  const publicationPhase = publicationState.key === publicationKey ? publicationState.phase : "loading";
  const publicationFailure = publicationState.key === publicationKey ? publicationState.failure : null;
  const imageFailed = publicationPhase === "exhausted";
  const caption = [
    payload.model ?? null,
    formatCost(payload.cost_usd) || null,
    durationLabel ?? null,
    elapsedLabel ?? null,
    resolveImageResultDirectory(payload.url),
  ]
    .filter(Boolean)
    .join(" · ");

  useEffect(() => {
    setLightboxUrl(workspaceUrl);
  }, [workspaceUrl]);

  const itemId = `generated:${sessionId}:${payload.url}`;
  const gallery = useImageGallery(
    lightboxUrl && workspacePath
      ? [
          {
            id: itemId,
            url: lightboxUrl,
            name: imageName,
            alt: altText ?? imageName,
            downloadUrl: buildFileDownloadUrl(sessionId, workspacePath),
            // The action opens the file route, never the viewer's `blob:`
            // source: the route keeps its sandbox headers in a new tab.
            openInNewTabUrl: workspaceUrl ?? undefined,
            status: lightboxStatusFor(publicationPhase),
            trigger: () => triggerRef.current,
          },
        ]
      : [],
    cardRef,
  );

  return (
    <div ref={cardRef} className="space-y-2">
      {workspaceUrl ? (
        <>
          <Button
            ref={triggerRef}
            type="button"
            variant="media"
            size="media"
            onClick={() => gallery.open(itemId)}
            className={imageFailed ? "hidden" : chatImageFrameVariants()}
            aria-label={`Open ${imageName} preview`}
            aria-haspopup="dialog"
          >
            <WorkspacePublicationImage
              sessionId={sessionId}
              path={workspacePath ?? payload.url}
              src={workspaceUrl}
              alt={altText ?? imageName}
              className={chatImageVariants()}
              placeholderClassName={chatImagePlaceholderVariants()}
              retryToken={retryToken}
              onPublicationStateChange={(phase, failure) =>
                setPublicationState({ key: publicationKey, phase, failure: failure ?? null })
              }
              onPublicationSourceChange={(nextUrl) =>
                setLightboxUrl((current) => (current === nextUrl ? current : nextUrl))
              }
            />
          </Button>
          {imageFailed ? (
            <WorkspaceImageErrorTile
              cause={publicationFailure ? workspaceFailurePhrase(publicationFailure) : "This file isn't available."}
              canRetry={publicationFailure ? workspaceFailureAllowsRetry(publicationFailure) : true}
              onRetry={() => setRetryToken((token) => token + 1)}
              href={workspaceUrl}
              openLabel="Open generated image file"
            />
          ) : null}
        </>
      ) : externalUrl ? (
        <a
          href={externalUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-studio-chat-meta text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          Open generated image file
        </a>
      ) : (
        <span className="text-studio-chat-meta text-muted-foreground">{UNSUPPORTED_IMAGE_RESULT_LABEL}</span>
      )}
      {caption ? (
        <p
          className="truncate text-studio-chat-meta text-muted-foreground"
          title={payload.model ? `Image model ${payload.model}` : undefined}
        >
          {caption}
        </p>
      ) : null}
      {gallery.viewer}
    </div>
  );
});
