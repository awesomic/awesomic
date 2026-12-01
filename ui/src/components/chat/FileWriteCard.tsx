import { Download, Eye, Pencil } from "lucide-react";
import { type ReactElement, useState } from "react";
import { buildFileDownloadUrl, buildFileUrl } from "../../api/cwd-files";
import { previewTypeForPath } from "../../lib/preview-type";
import { isVideoFileName, isVideoMimeType } from "../../lib/video-preview";
import { VideoFilePreview } from "../files/VideoFilePreview";
import { FileImageIcon, FileVideoIcon } from "../icons";
import { Button, DeferredTooltip } from "../ui";
import { ChatFileCard, ChatFileCardInfo, FileKindIcon, fileMetaLabel } from "./chat-file-card";
import { ImageAnnotationDialog } from "./ImageAnnotationDialog";

/**
 * Compact "agent updated <path>" card for file_write envelopes.
 *
 * Used in the chat scroller. This card only shows path + size + optional
 * deletion badge; clicks route the selected file into preview when available.
 */

interface FileWriteCardProps {
  sessionId?: string;
  path: string;
  size: number;
  mimeType: string;
  deleted: boolean;
  /** Click handler — usually opens the file in preview. */
  onClick?: () => void;
  /**
   * Fired after the user finishes the annotation dialog on a generated
   * image. `sourceFile` is the chat image fetched from disk, `maskFile`
   * is the optional alpha mask the user drew (null if they cancelled
   * without drawing).
   */
  onImageAnnotated?: (result: { sourceFile: File; maskFile: File | null }) => void;
  elapsedLabel?: string | undefined;
}

export function shouldShowFileDownloadAction(path: string, mimeType: string, deleted: boolean): boolean {
  if (deleted) return false;
  const lowerPath = path.toLowerCase();
  if (/\.(?:zip|pdf|pptx|docx|xlsx|csv)$/i.test(lowerPath)) return true;
  if (previewTypeForPath(path) === "none") return true;
  if (mimeType === "application/octet-stream" || mimeType === "application/zip" || mimeType === "application/pdf") {
    return true;
  }
  return mimeType.startsWith("application/") && mimeType !== "application/json";
}

export function FileWriteCard({
  sessionId,
  path,
  size,
  mimeType,
  deleted,
  onClick,
  onImageAnnotated,
  elapsedLabel,
}: FileWriteCardProps): ReactElement {
  const [annotating, setAnnotating] = useState(false);
  const interactive = Boolean(onClick);
  const pathPreviewType = previewTypeForPath(path);
  const isImage = !deleted && mimeType.startsWith("image/");
  const isVideo = !deleted && (isVideoMimeType(mimeType) || isVideoFileName(path));
  const imageUrl = isImage && sessionId ? buildFileUrl(sessionId, path) : null;
  const videoUrl = isVideo && sessionId ? buildFileUrl(sessionId, path) : null;
  const videoDownloadUrl = isVideo && sessionId ? buildFileDownloadUrl(sessionId, path) : null;
  const canOpenPreview = interactive && !deleted && pathPreviewType !== "none";
  // Page/site/app/deck generations render as html → surface an explicit Preview
  // affordance (opens the split-view Preview tab), not just a clickable filename.
  const isPagePreview = canOpenPreview && pathPreviewType === "html";
  const downloadUrl =
    sessionId && shouldShowFileDownloadAction(path, mimeType, deleted) ? buildFileDownloadUrl(sessionId, path) : null;

  if (isImage) {
    const info = (
      <>
        <span className="block truncate font-mono text-foreground">{path}</span>
        <span className="mt-0.5 block text-studio-chat-meta text-text-muted">
          {fileMetaLabel(mimeType, deleted, size)}
        </span>
      </>
    );

    return (
      <div className="rounded-md border border-border bg-app-bg p-2 text-studio-chat-ui phone:text-sm">
        <div className="flex items-center gap-3">
          {imageUrl ? (
            <img
              src={imageUrl}
              alt={path}
              className="h-16 w-24 shrink-0 rounded-md border border-border object-cover"
            />
          ) : (
            <span
              aria-hidden="true"
              className="flex h-16 w-24 shrink-0 items-center justify-center rounded-md bg-muted text-text-muted"
            >
              <FileImageIcon className="h-5 w-5" />
            </span>
          )}
          {interactive ? (
            <button
              type="button"
              onClick={onClick}
              className="min-w-0 flex-1 text-left hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {info}
            </button>
          ) : (
            <span className="min-w-0 flex-1 text-left">{info}</span>
          )}
          <div className="flex shrink-0 items-center gap-2">
            {elapsedLabel ? <span className="text-studio-chat-meta text-text-muted">{elapsedLabel}</span> : null}
            {imageUrl && onImageAnnotated ? (
              <DeferredTooltip content="Annotate and edit">
                <Button
                  type="button"
                  variant="secondary"
                  size="icon-sm"
                  onClick={() => setAnnotating(true)}
                  aria-label="Annotate generated image"
                >
                  <Pencil className="size-3.5" />
                </Button>
              </DeferredTooltip>
            ) : null}
          </div>
        </div>
        <ImageAnnotationDialog
          open={annotating}
          imageUrl={imageUrl}
          sourceName={path.split("/").pop() ?? path}
          onOpenChange={setAnnotating}
          onSave={async ({ maskFile }) => {
            if (!onImageAnnotated || !imageUrl) return;
            // Fetch the chat-side image so it travels through the same
            // upload pipe as a manually attached image. Failure here is
            // rare (same-origin, auth cookie present) — log + drop.
            try {
              const res = await fetch(imageUrl);
              if (!res.ok) {
                console.warn("FileWriteCard: failed to fetch source", res.status);
                return;
              }
              const sourceName = path.split("/").pop() ?? "image.png";
              const sourceFile = new File([await res.blob()], sourceName, {
                type: res.headers.get("content-type") ?? mimeType,
              });
              onImageAnnotated({ sourceFile, maskFile });
            } catch (err) {
              console.warn("FileWriteCard: source fetch threw", err);
            }
          }}
        />
      </div>
    );
  }

  if (isVideo) {
    const info = <FileWriteInfo path={path} mimeType={mimeType} deleted={deleted} size={size} />;

    return (
      <div className="rounded-md border border-border bg-app-bg p-2 text-studio-chat-ui phone:text-sm">
        {videoUrl ? (
          <VideoFilePreview
            src={videoUrl}
            title={path}
            mimeType={mimeType}
            showChrome={false}
            className="h-52 min-h-0 border-border"
          />
        ) : (
          <span
            aria-hidden="true"
            className="flex h-52 w-full items-center justify-center rounded-md bg-muted text-text-muted"
          >
            <FileVideoIcon className="h-6 w-6" />
          </span>
        )}
        <div className="mt-2 flex items-center gap-3">
          {interactive ? (
            <button
              type="button"
              onClick={onClick}
              className="min-w-0 flex-1 text-left hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {info}
            </button>
          ) : (
            <span className="min-w-0 flex-1 text-left">{info}</span>
          )}
          <span className="flex shrink-0 items-center gap-2">
            {elapsedLabel ? <span className="text-studio-chat-meta text-text-muted">{elapsedLabel}</span> : null}
            {canOpenPreview ? (
              <Button type="button" variant="secondary" size="sm" onClick={onClick} aria-label={`Preview ${path}`}>
                <Eye className="mr-2 size-3.5" />
                Preview
              </Button>
            ) : null}
            {videoDownloadUrl ? (
              <Button asChild variant="secondary" size="sm">
                <a href={videoDownloadUrl} download={path.split("/").pop() ?? path} aria-label={`Download ${path}`}>
                  <Download className="mr-2 size-3.5" />
                  Download
                </a>
              </Button>
            ) : null}
          </span>
        </div>
      </div>
    );
  }

  const info = <ChatFileCardInfo name={path} meta={fileMetaLabel(mimeType, deleted, size)} mono />;
  return (
    <ChatFileCard
      icon={<FileKindIcon mimeType={mimeType} deleted={deleted} />}
      deleted={deleted}
      hoverable={canOpenPreview}
      trailing={
        <>
          {elapsedLabel ? <span className="text-xs text-muted-foreground">{elapsedLabel}</span> : null}
          {isPagePreview ? (
            <Button type="button" variant="secondary" size="sm" onClick={onClick} aria-label={`Preview ${path}`}>
              <Eye className="mr-2 size-3.5" />
              Preview
            </Button>
          ) : null}
          {downloadUrl ? (
            <Button asChild variant="secondary" size="sm">
              <a href={downloadUrl} download={path.split("/").pop() ?? path} aria-label={`Download ${path}`}>
                <Download className="mr-2 size-3.5" />
                Download
              </a>
            </Button>
          ) : null}
        </>
      }
    >
      {canOpenPreview ? (
        <button
          type="button"
          onClick={onClick}
          className="min-w-0 flex-1 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {info}
        </button>
      ) : (
        <span className="min-w-0 flex-1 text-left">{info}</span>
      )}
    </ChatFileCard>
  );
}

function FileWriteInfo({
  path,
  mimeType,
  deleted,
  size,
}: {
  path: string;
  mimeType: string;
  deleted: boolean;
  size: number;
}): ReactElement {
  return (
    <>
      <span className="block truncate font-mono text-foreground">{path}</span>
      <span className="mt-0.5 block text-studio-chat-meta text-text-muted">
        {fileMetaLabel(mimeType, deleted, size)}
      </span>
    </>
  );
}
