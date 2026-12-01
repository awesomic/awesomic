import type { ReactElement } from "react";
import type { NextStep, TurnResult } from "../../../api/turn-result";
import { useComposerPrefillStore } from "../../../stores/composer-prefill-store";
import { useIsFirstResult, useIsLatestResult, useMessageResult } from "../../../stores/message-result-store";
import { ResultCard } from "./ResultCard";
import { drawsResultCard, nextStepPrompt, replyAlreadyShowsResult } from "./result-copy";

const NO_GENERATED_PATHS: ReadonlySet<string> = new Set();

interface MessageResultSlotProps {
  messageId: string;
  /** The result stored on the reply; a live one arrives through the store. */
  stored: TurnResult | undefined;
  sessionId: string;
  replyText: string;
  /** Workspace paths of the images the reply's generated-image cards already show. */
  generatedImagePaths?: ReadonlySet<string> | undefined;
  taskId: string | undefined;
  /** Whether the person can edit the chat: viewers get the card, not the thumbs or next steps. */
  canEdit: boolean;
  onOpenPath: (path: string) => void;
}

/** The result card slot under one assistant reply: stored result, else the live one, else nothing. */
export function MessageResultSlot({
  messageId,
  stored,
  sessionId,
  replyText,
  generatedImagePaths = NO_GENERATED_PATHS,
  taskId,
  canEdit,
  onOpenPath,
}: MessageResultSlotProps): ReactElement | null {
  const result = useMessageResult(messageId, stored);
  const isLatest = useIsLatestResult(taskId, messageId);
  const isFirst = useIsFirstResult(taskId, messageId);
  if (!result || !drawsResultCard(result)) return null;
  // The reply already draws these pictures: keep the thumbs, Download and next steps, drop the second copy.
  const mediaShown = replyAlreadyShowsResult(result, replyText, generatedImagePaths);
  const onPickNext = (step: NextStep) => {
    if (taskId) useComposerPrefillStore.getState().requestPrefill(taskId, nextStepPrompt(step));
  };
  return (
    <ResultCard
      sessionId={sessionId}
      result={result}
      messageId={messageId}
      taskId={taskId}
      onOpenPath={onOpenPath}
      showMedia={!mediaShown}
      showFeedback={canEdit}
      celebrate={isFirst}
      nextSteps={canEdit && isLatest ? result.next : undefined}
      onPickNext={onPickNext}
    />
  );
}
