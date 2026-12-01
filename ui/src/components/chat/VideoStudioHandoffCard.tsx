import type { MouseEvent, ReactElement } from "react";
import { Link, useParams } from "react-router-dom";
import { useVideoStudioEnabled } from "../../lib/video-studio-availability";
import {
  buildVideoStudioGeneratedPreviewHref,
  buildVideoStudioHandoffHref,
  type VideoStudioHandoff,
} from "../../lib/video-studio-handoff";
import { ChevronRightIcon, VideoGenerationIcon } from "../icons";
import { useChatViewLinkOpener } from "../task/chat-view-link";
import { VideoStudioEditTimelineLink } from "./VideoStudioEditTimelineLink";

export function VideoStudioHandoffCard({ handoff }: { handoff: VideoStudioHandoff }): ReactElement | null {
  const { taskId } = useParams<{ taskId?: string }>();
  const videoStudioEnabled = useVideoStudioEnabled();
  const openViewLink = useChatViewLinkOpener();
  // A plain click opens the view beside the chat; a modified click keeps the link's own behavior.
  const openBeside = (to: string) => (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (openViewLink?.(to)) event.preventDefault();
  };
  const isGraphHandoff = handoff.kind === "composition" || handoff.kind === "edit";
  const isGeneratedShot = handoff.kind === "generate";
  const shotCount = isGraphHandoff ? handoff.generationNodeIds.length : 0;
  const shotLabel = `${shotCount} ${shotCount === 1 ? "shot" : "shots"}`;
  // While the video views are hidden only a generated shot's "Watch video" link (a plain file preview) stays.
  if (!videoStudioEnabled && !(isGeneratedShot && taskId)) return null;
  const href = buildVideoStudioHandoffHref(handoff, taskId);
  const watchHref = isGeneratedShot && taskId ? buildVideoStudioGeneratedPreviewHref(handoff, taskId) : href;
  const title =
    handoff.kind === "edit"
      ? "Video Studio canvas updated"
      : handoff.kind === "composition"
        ? "Video Studio graph saved"
        : handoff.kind === "run"
          ? "Video generation queued"
          : handoff.kind === "generate"
            ? "Video shot ready"
            : "Video export queued";
  const description = isGraphHandoff
    ? `${handoff.kind === "edit" && handoff.appliedOperationCount !== null ? `${handoff.appliedOperationCount} edits applied. ` : ""}${handoff.nodeCount} nodes and ${handoff.edgeCount} connections are ready on the canvas.`
    : handoff.kind === "generate"
      ? "Your generated shot is ready to watch or edit."
      : handoff.kind === "run"
        ? "The selected shot is generating. The Viewer will focus the completed take when it arrives."
        : "The final sequence is exporting. The Viewer will open the completed video when it arrives.";

  return (
    <section className="rounded-md border border-border bg-app-bg px-3 py-3 text-studio-chat-ui shadow-sm">
      <div className="flex items-start gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-md bg-accent-muted text-accent">
          <VideoGenerationIcon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">{title}</span>
            {isGraphHandoff && shotCount > 0 ? (
              <span className="rounded-full bg-surface px-2 py-0.5 text-studio-chat-meta text-text-muted">
                {shotLabel}
              </span>
            ) : !isGraphHandoff && handoff.kind !== "generate" ? (
              <span className="rounded-full bg-surface px-2 py-0.5 text-studio-chat-meta capitalize text-text-muted">
                {handoff.kind === "run" || handoff.kind === "export" ? handoff.status : null}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-muted-foreground">{description}</p>
          {isGraphHandoff && handoff.note ? <p className="mt-1 text-text-muted">{handoff.note}</p> : null}
        </div>
        <Link
          to={isGeneratedShot ? watchHref : href}
          onClick={openBeside(isGeneratedShot ? watchHref : href)}
          className="inline-flex shrink-0 items-center gap-1 rounded-md bg-foreground px-3 py-1.5 text-xs font-medium text-app-bg transition-colors hover:bg-text-secondary"
        >
          {isGeneratedShot ? "Watch video" : taskId ? "Open canvas" : "Open Video Studio"}
          <ChevronRightIcon className="size-3" />
        </Link>
        {isGeneratedShot && videoStudioEnabled ? (
          <VideoStudioEditTimelineLink href={href} onClick={openBeside(href)} />
        ) : null}
      </div>
    </section>
  );
}
