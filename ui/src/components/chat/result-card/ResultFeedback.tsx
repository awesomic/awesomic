import { ThumbsDown, ThumbsUp } from "lucide-react";
import type { ReactElement } from "react";
import { Button } from "../../ui";
import { useResultFeedback } from "./use-result-feedback";

interface ResultFeedbackProps {
  taskId: string | undefined;
  messageId: string;
}

/** Thumbs up / down on a result: kept for the team to see what people like, nothing changes for the user. */
export function ResultFeedback({ taskId, messageId }: ResultFeedbackProps): ReactElement {
  const { vote, choose, ready } = useResultFeedback(taskId, messageId, true);
  return (
    <fieldset className="m-0 flex min-w-0 items-center gap-2 border-0 p-0">
      <legend className="sr-only">How is this result?</legend>
      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        className="aria-pressed:bg-muted"
        aria-label="Good result"
        aria-pressed={vote === "up"}
        disabled={!ready}
        onClick={() => choose("up")}
      >
        <ThumbsUp className={vote === "up" ? "fill-current" : undefined} />
      </Button>
      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        className="aria-pressed:bg-muted"
        aria-label="Not what I wanted"
        aria-pressed={vote === "down"}
        disabled={!ready}
        onClick={() => choose("down")}
      >
        <ThumbsDown className={vote === "down" ? "fill-current" : undefined} />
      </Button>
    </fieldset>
  );
}
