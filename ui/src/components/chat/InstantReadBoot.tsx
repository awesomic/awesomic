import type { ReactElement, ReactNode } from "react";
import { useSecondClock } from "../../hooks/use-second-clock";
import { CHAT_SEARCH_BODY_DATA_ATTRIBUTE } from "../../lib/chat-search";
import { displayPaths } from "../../lib/display-paths";
import {
  INSTANT_READ_COLD_START_COPY,
  INSTANT_READ_COLD_START_MS,
  type InstantReadBootView,
} from "../../lib/instant-read-boot";
import { liveActivityLabel } from "../../lib/live-agent-activity-label";
import { formatLocalClock } from "../../lib/local-time";
import { selectLiveActivity, useChatSessionStore } from "../../stores/chat-session-store";
import { Avatar } from "../ui";
import { formatPendingAssistantStatus, PENDING_ELAPSED_VISIBLE_MS } from "./RunningStatus";

export const INSTANT_READ_IDENTITY_LABEL = "Awesomic";

export function MessageActionSlot({
  children,
  align = "start",
}: {
  children?: ReactNode;
  align?: "start" | "end";
}): ReactElement {
  const interactive = children !== undefined && children !== null;
  return (
    <div
      data-testid="message-action-slot"
      aria-hidden={interactive ? undefined : true}
      className={[
        "-mt-1 flex min-h-6 gap-1 pointer-coarse:gap-3",
        align === "end" ? "justify-end" : "justify-start",
        // A touch screen never hovers, so its message actions stay on screen.
        interactive
          ? "opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100"
          : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {children}
    </div>
  );
}

function InstantReadBody({ text, live }: { text: string; live: boolean }): ReactElement {
  return (
    <p
      data-testid={live ? undefined : "instant-read-message"}
      data-beat={live ? "read" : undefined}
      aria-live={live ? undefined : "off"}
      // The chat's search counts and marks the read, settled or still the live note.
      {...{ [CHAT_SEARCH_BODY_DATA_ATTRIBUTE]: "" }}
      className={[
        "w-full min-w-0 max-w-prose text-sm leading-relaxed text-foreground phone:text-base",
        live ? "animate-in fade-in slide-in-from-bottom-1 duration-500 motion-reduce:animate-none" : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {displayPaths(text)}
    </p>
  );
}

export function InstantReadIdentity({ createdAt }: { createdAt: string }): ReactElement {
  return (
    <div className="flex items-center gap-2 text-studio-chat-meta text-text-muted">
      <Avatar
        size="sm"
        className="border border-border bg-background"
        aria-label={`${INSTANT_READ_IDENTITY_LABEL} assistant avatar`}
        title={INSTANT_READ_IDENTITY_LABEL}
      >
        <img src="/awesomic-symbol.svg" alt="" className="size-full p-1 object-contain" />
      </Avatar>
      <span className="font-medium text-muted-foreground">{INSTANT_READ_IDENTITY_LABEL}</span>
      <span>{formatLocalClock(createdAt)}</span>
    </div>
  );
}

export function InstantReadMessage({ text, createdAt }: { text: string; createdAt: string }): ReactElement {
  return (
    <div className="group flex min-w-0 flex-col items-start gap-1">
      <InstantReadIdentity createdAt={createdAt} />
      <InstantReadBody text={text} live={false} />
      <MessageActionSlot />
    </div>
  );
}

export function InstantReadBoot({
  view,
  pendingStartedAtMs = null,
}: {
  view: InstantReadBootView;
  pendingStartedAtMs?: number | null;
}): ReactElement {
  const nowMs = useSecondClock();
  const liveActivity = useChatSessionStore(selectLiveActivity);
  const activityLabel = liveActivity ? liveActivityLabel(liveActivity) : null;
  const startedAtMs =
    pendingStartedAtMs !== null && Number.isFinite(pendingStartedAtMs) ? pendingStartedAtMs : view.startedAtMs;
  const elapsedMs = Math.max(0, nowMs - startedAtMs);
  // A live phase is news at any age; without one, the elapsed line waits a minute.
  const pendingStatus =
    activityLabel || elapsedMs > PENDING_ELAPSED_VISIBLE_MS
      ? formatPendingAssistantStatus(elapsedMs, false, false, activityLabel)
      : null;
  const showColdStart = pendingStatus === null && (view.showColdStart || elapsedMs >= INSTANT_READ_COLD_START_MS);

  return (
    <section
      data-testid="instant-read-live"
      className="group flex w-full min-w-0 flex-col items-start gap-1 py-3 text-left"
      role="status"
      aria-label="Agent is starting"
      aria-live="polite"
    >
      <InstantReadIdentity createdAt={view.createdAt} />
      <InstantReadBody text={view.text} live />
      {view.contextLine ? (
        <p
          data-beat="context"
          className="animate-in fade-in slide-in-from-bottom-1 max-w-prose text-studio-chat-meta text-text-muted delay-150 duration-500 motion-reduce:animate-none"
        >
          {view.contextLine}
        </p>
      ) : null}
      {pendingStatus ? (
        <p
          data-beat="elapsed"
          aria-live="off"
          className="animate-in fade-in max-w-prose text-studio-chat-meta text-text-muted duration-500 motion-reduce:animate-none"
        >
          {pendingStatus}
        </p>
      ) : showColdStart ? (
        <p
          data-beat="cold-start"
          className="animate-in fade-in max-w-prose text-studio-chat-meta text-text-muted duration-500 motion-reduce:animate-none"
        >
          {INSTANT_READ_COLD_START_COPY}
        </p>
      ) : null}
      {view.tickerLine ? (
        <p className="animate-in fade-in max-w-prose text-studio-chat-meta text-text-muted duration-500 motion-reduce:animate-none">
          {view.tickerLine}
        </p>
      ) : null}
    </section>
  );
}
