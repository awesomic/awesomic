import { MessageSquare } from "lucide-react";
import { Button } from "@/components/ui";
import { queueExploreAttachment } from "@/lib/explore-cards";
import { fillAndFocusNewTaskPrompt } from "@/lib/new-task-prompt-events";
import type { ComposerExploreAttachment } from "@/stores/composer-attachment-store";
import { useCloseExploreDetail } from "./ExploreDetailDialog";

interface TryAskingListProps {
  useCases: readonly string[];
  /** The app chip a tapped request brings along; null when the app can't be attached yet. */
  attachment: ComposerExploreAttachment | null;
}

/**
 * "Try asking" requests for an app. Explore's composer stays mounted under every detail popup, so a
 * tap adds the app, fills that composer with the request and closes the popup back onto it.
 */
export function TryAskingList({ useCases, attachment }: TryAskingListProps) {
  const close = useCloseExploreDetail();
  if (useCases.length === 0) return null;
  return (
    <section aria-labelledby="explore-try-asking" className="grid gap-2">
      <h2 id="explore-try-asking" className="text-sm font-semibold text-foreground">
        Try asking
      </h2>
      <ul className="grid gap-2">
        {useCases.map((useCase) => (
          <li key={useCase}>
            <Button
              type="button"
              variant="outline"
              className="h-auto w-full justify-start gap-2 text-left whitespace-normal"
              onClick={() => {
                if (attachment) queueExploreAttachment(attachment);
                // Fills now and focuses on the next tick, after the popup has closed.
                fillAndFocusNewTaskPrompt(useCase);
                close();
              }}
            >
              <MessageSquare className="size-4 shrink-0" />
              <span className="min-w-0">{useCase}</span>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
