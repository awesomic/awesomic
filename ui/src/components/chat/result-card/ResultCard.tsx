import { cva } from "class-variance-authority";
import { Eye, Globe } from "lucide-react";
import type { ReactElement } from "react";
import { buildFileDownloadUrl } from "../../../api/cwd-files";
import type { NextStep, TurnResult } from "../../../api/turn-result";
import { DownloadIcon } from "../../icons";
import { UpdateCard } from "../../shared/update-card";
import { Button } from "../../ui";
import { ChatImageGrid, chatImageLayoutFor } from "../chat-image";
import { WorkspaceImagePreviewCard } from "../WorkspaceImagePreviewCard";
import { ResultConfetti } from "./ResultConfetti";
import { ResultFeedback } from "./ResultFeedback";
import { ResultNextChips } from "./ResultNextChips";
import { ResultPreview } from "./ResultPreview";
import { describeResult } from "./result-copy";
import { useOpenResultFullscreen, useOpenResultPublish } from "./result-publish";

/** A lone image sizes the row under it to its own width; a set of tiles spans the chat. */
const mediaColumnVariants = cva("flex flex-col gap-2", {
  variants: { fit: { image: "w-fit max-w-full min-w-44", set: "w-full" } },
});

interface ResultCardProps {
  sessionId: string;
  result: TurnResult;
  /** The reply the card sits under: the id a thumbs-up is saved against. */
  messageId: string;
  taskId: string | undefined;
  /** Opens a workspace file in Preview beside the chat. */
  onOpenPath: (path: string) => void;
  /** Thumbs show for people who can edit the chat; a viewer only looks. */
  showFeedback: boolean;
  /** The first card of the chat: a little confetti the first time it is seen. */
  celebrate?: boolean | undefined;
  /** Set only on the newest card of a chat the person can edit: what to offer next. */
  nextSteps?: readonly NextStep[] | undefined;
  onPickNext: (step: NextStep) => void;
  /** False when the reply already shows the pictures: the card then holds only its action row. */
  showMedia?: boolean;
}

/**
 * What a turn made, shown under the agent's reply: a big picture of it and one
 * quiet row of actions. A site or deck opens in Preview; images open in the
 * full-screen viewer the chat already has.
 */
export function ResultCard({
  sessionId,
  result,
  messageId,
  taskId,
  onOpenPath,
  showFeedback,
  celebrate = false,
  nextSteps,
  onPickNext,
  showMedia = true,
}: ResultCardProps): ReactElement | null {
  const copy = describeResult(result);
  const { kind } = result;
  const openPublish = useOpenResultPublish();
  const openFullscreen = useOpenResultFullscreen();
  const feedback = showFeedback ? <ResultFeedback taskId={taskId} messageId={messageId} /> : null;
  const confetti = celebrate ? <ResultConfetti messageId={messageId} /> : null;
  const next = nextSteps && nextSteps.length > 0 ? <ResultNextChips steps={nextSteps} onPick={onPickNext} /> : null;

  if (kind === "website" || kind === "slides") {
    // The preview opens full screen at once, not beside the chat.
    const open = () => (openFullscreen ? openFullscreen(result.main.path, sessionId) : onOpenPath(result.main.path));
    return (
      <UpdateCard
        label={copy.title}
        testId="result-card"
        className="relative mt-3"
        preview={
          <>
            {confetti}
            <ResultPreview sessionId={sessionId} kind={kind} path={result.main.path} label={copy.title} onOpen={open} />
          </>
        }
        feedback={feedback}
        actions={
          <>
            <Button size="sm" onClick={open}>
              <Eye />
              Open preview
            </Button>
            {openPublish ? (
              <Button size="sm" variant="outline" onClick={() => openPublish(result.main.path)}>
                <Globe />
                Publish
              </Button>
            ) : null}
          </>
        }
        footer={next}
      />
    );
  }

  if (kind === "image" || kind === "images") {
    const images = result.files;
    const layout = chatImageLayoutFor(images.length);
    // The reply shows the pictures itself and the person can only look: nothing is left to draw.
    if (!showMedia && !feedback && !next && kind !== "image") return null;
    return (
      <UpdateCard
        label={copy.title}
        testId="result-card"
        className="relative mt-3"
        preview={
          <>
            {confetti}
            {/* The row is as wide as the picture, so Download sits at the picture's right edge, not the chat's. */}
            <div className={mediaColumnVariants({ fit: kind === "image" ? "image" : "set" })}>
              {showMedia ? (
                <ChatImageGrid count={images.length}>
                  {images.map((path) => (
                    <WorkspaceImagePreviewCard key={path} sessionId={sessionId} path={path} layout={layout} />
                  ))}
                </ChatImageGrid>
              ) : null}
              {feedback || kind === "image" ? (
                <div className="flex items-center gap-2">
                  {feedback}
                  {kind === "image" ? (
                    <Button asChild size="sm" variant="outline" className="ml-auto">
                      <a href={buildFileDownloadUrl(sessionId, result.main.path)} download>
                        <DownloadIcon />
                        Download
                      </a>
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </>
        }
        footer={next}
      />
    );
  }

  return null;
}
