import { type ReactElement, useEffect, useRef } from "react";
import { CHAT_CHECKPOINT_RAIL_LIMIT, type ChatMessageCheckpoint } from "../../lib/chat-message-checkpoints";
import { formatLocalClock } from "../../lib/local-time";
import { Button, Tooltip, TooltipContent, TooltipTrigger } from "../ui";

interface ChatCheckpointNavigatorProps {
  checkpoints: readonly ChatMessageCheckpoint[];
  activeCheckpointId: string | null;
  onSelect: (messageId: string) => void;
}

export function ChatCheckpointRail({
  checkpoints,
  activeCheckpointId,
  onSelect,
}: ChatCheckpointNavigatorProps): ReactElement | null {
  if (checkpoints.length < 2) return null;
  const visible = checkpoints.slice(-CHAT_CHECKPOINT_RAIL_LIMIT);

  return (
    <nav
      aria-label="Message checkpoints"
      className="pointer-events-auto ml-auto flex w-8 flex-col items-center gap-1.5 py-2"
    >
      {visible.map((checkpoint) => {
        const active = checkpoint.id === activeCheckpointId;
        const time = formatLocalClock(checkpoint.createdAt);
        return (
          <Tooltip key={checkpoint.id}>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="group size-6 rounded-sm p-0 hover:bg-transparent focus-visible:border-transparent focus-visible:ring-0"
                aria-label={`Jump to checkpoint: ${checkpoint.label}`}
                aria-current={active ? "true" : undefined}
                data-testid="chat-checkpoint-marker"
                onClick={() => onSelect(checkpoint.id)}
              >
                <span
                  aria-hidden="true"
                  className={[
                    "h-0.5 rounded-full transition-all duration-200 ease-out",
                    active
                      ? "w-5 bg-foreground/55 group-focus-visible:w-6 group-focus-visible:bg-foreground"
                      : "w-3 bg-border group-hover:w-4 group-hover:bg-muted-foreground/60 group-focus-visible:w-4 group-focus-visible:bg-foreground/55",
                  ].join(" ")}
                />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="left" sideOffset={8} className="w-72 max-w-xs text-left whitespace-normal">
              <p className="line-clamp-4 leading-relaxed">{checkpoint.label}</p>
              <p className="mt-1 text-background/70">
                {checkpoint.authorName || "User"}
                {time ? ` · ${time}` : ""}
              </p>
            </TooltipContent>
          </Tooltip>
        );
      })}
    </nav>
  );
}

export function ChatCheckpointList({
  checkpoints,
  activeCheckpointId,
  onSelect,
}: ChatCheckpointNavigatorProps): ReactElement {
  const activeRowRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!activeCheckpointId) return;
    activeRowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [activeCheckpointId]);

  if (checkpoints.length === 0) {
    return (
      <div className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
        No message checkpoints yet. Send a prompt to create the first one.
      </div>
    );
  }

  return (
    <nav aria-label="Chat message history" className="flex max-h-80 flex-col gap-1 overflow-y-auto pr-1">
      {checkpoints.map((checkpoint) => {
        const active = checkpoint.id === activeCheckpointId;
        const time = formatLocalClock(checkpoint.createdAt);
        return (
          <button
            key={checkpoint.id}
            ref={active ? activeRowRef : undefined}
            type="button"
            data-checkpoint-id={checkpoint.id}
            aria-current={active ? "true" : undefined}
            className={[
              "group flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left outline-none transition-colors",
              "hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
              active ? "bg-muted text-foreground" : "text-muted-foreground",
            ].join(" ")}
            onClick={() => onSelect(checkpoint.id)}
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-foreground">{checkpoint.label}</span>
              <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                {checkpoint.authorName || "User"}
              </span>
            </span>
            {time ? <span className="shrink-0 text-xs tabular-nums text-text-muted">{time}</span> : null}
          </button>
        );
      })}
    </nav>
  );
}
