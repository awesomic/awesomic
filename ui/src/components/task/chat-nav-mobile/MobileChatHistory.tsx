import type { ReactElement, ReactNode } from "react";
import { useState } from "react";
import { Button, ToggleGroup, ToggleGroupItem } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import type { ChatMessageCheckpoint } from "@/lib/chat-message-checkpoints";
import { formatLocalClock } from "@/lib/local-time";

interface MobileChatHistoryProps {
  checkpoints: readonly ChatMessageCheckpoint[];
  activeCheckpointId: string | null;
  onSelect: (checkpointId: string) => void;
  loadedCount: number;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadEarlier: () => void;
  /** Project activity feed, when the chat belongs to a project. */
  activity?: ReactNode;
}

/**
 * The chat's history as a phone sheet: the same rows the list pages use for
 * pickable things — one tap target per turn, the time on the trailing edge — in
 * place of the desktop popover's dense two-line list and inner scroller.
 */
export function MobileChatHistory({
  checkpoints,
  activeCheckpointId,
  onSelect,
  loadedCount,
  hasMore,
  loadingMore,
  onLoadEarlier,
  activity,
}: MobileChatHistoryProps): ReactElement {
  const [view, setView] = useState<"messages" | "activity">("messages");

  return (
    <div className="flex flex-col gap-2">
      {activity ? (
        <div className="px-1 pb-1">
          <ToggleGroup
            type="single"
            value={view}
            onValueChange={(next) => next && setView(next as typeof view)}
            variant="outline"
            spacing={0}
            aria-label="History view"
            className="w-full"
          >
            <ToggleGroupItem value="messages" className="h-11! flex-1 font-normal!">
              Messages
            </ToggleGroupItem>
            <ToggleGroupItem value="activity" className="h-11! flex-1 border-l-0! font-normal!">
              Activity
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
      ) : null}

      {view === "activity" && activity ? (
        <div className="px-3 pb-2">{activity}</div>
      ) : (
        <>
          {checkpoints.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">
              No messages yet. Send a prompt to start the history.
            </p>
          ) : (
            <nav aria-label="Chat message history" className="flex flex-col gap-0.5">
              {checkpoints.map((checkpoint) => {
                const active = checkpoint.id === activeCheckpointId;
                const time = formatLocalClock(checkpoint.createdAt);
                return (
                  <button
                    key={checkpoint.id}
                    type="button"
                    aria-current={active ? "true" : undefined}
                    onClick={() => onSelect(checkpoint.id)}
                    className={cn(
                      "flex min-h-12 w-full items-center gap-3 rounded-md px-3 py-2 text-left transition-colors hover:bg-muted",
                      active && "bg-muted",
                    )}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-foreground">{checkpoint.label}</span>
                      <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                        {checkpoint.authorName || "You"}
                      </span>
                    </span>
                    {time ? <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{time}</span> : null}
                  </button>
                );
              })}
            </nav>
          )}

          {hasMore ? (
            <Button
              type="button"
              variant="outline"
              onClick={onLoadEarlier}
              disabled={loadingMore}
              className="mx-1 h-11! justify-center font-normal!"
            >
              {loadingMore ? "Loading…" : "Load earlier messages"}
            </Button>
          ) : null}
          <p className="px-3 pt-1 text-xs text-muted-foreground">
            {loadedCount} loaded{hasMore ? " · earlier messages available" : " · start reached"}
          </p>
        </>
      )}
    </div>
  );
}
