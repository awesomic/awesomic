import { type ReactElement, useEffect, useState } from "react";
import type { Msg } from "@/api/chat-v1-types";
import { PushPinIcon, PushPinOffIcon } from "@/components/icons";
import { ChatPersonAvatar } from "@/components/project/generation-byline";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import {
  Badge,
  Button,
  Drawer,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Separator,
} from "@/components/ui";
import { formatLocalClock } from "@/lib/local-time";
import { pinCountLabel, pinOf } from "./pin-state";

/** "5m ago", "3h ago", "2d ago" for when a message was pinned. */
export function pinnedAgo(iso: string, now = Date.now()): string {
  const minutes = Math.max(1, Math.round((now - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/** A person's message keeps the person's name; one whose author deleted their account reads "Former member". */
const authorName = (message: Msg) => {
  if (message.author?.kind === "person") return message.author.name;
  return message.source === "person" ? "Former member" : "Agent";
};
const authorAvatar = (message: Msg) => (message.author?.kind === "person" ? message.author.avatarUrl : null);
const excerpt = (message: Msg) => message.body.replace(/\s+/g, " ").trim() || "Files";

/** One pinned message: author, time, two lines of text and who pinned it; unpin sits at the corner. */
function PinnedRow({
  message,
  onOpen,
  onUnpin,
}: {
  message: Msg;
  onOpen: (id: string) => void;
  onUnpin: (message: Msg) => void;
}): ReactElement {
  const pin = pinOf(message);
  return (
    <div className="group/pin relative">
      <Button
        variant="ghost"
        className="h-auto! w-full items-start! justify-start! gap-3 rounded-lg! px-2.5! py-2.5! text-start font-normal! whitespace-normal!"
        onClick={() => onOpen(message.id)}
      >
        <ChatPersonAvatar name={authorName(message)} avatarUrl={authorAvatar(message)} className="mt-0.5 size-8!" />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex items-baseline gap-2 pe-7">
            <span className="truncate text-sm font-semibold text-foreground">{authorName(message)}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{formatLocalClock(message.createdAt)}</span>
          </span>
          <span className="line-clamp-2 text-sm text-foreground/80">{excerpt(message)}</span>
          {pin ? (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <PushPinIcon className="size-3" />
              Pinned by {pin.byName} · {pinnedAgo(pin.at)}
            </span>
          ) : null}
        </span>
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={`Unpin ${authorName(message)}'s message`}
        className="absolute end-2.5 top-2.5 opacity-0 group-hover/pin:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
        onClick={() => onUnpin(message)}
      >
        <PushPinOffIcon className="size-3" />
      </Button>
    </div>
  );
}

function PinnedList({
  pins,
  onOpen,
  onUnpin,
  count,
  onRetry,
}: {
  pins: readonly Msg[];
  onOpen: (id: string) => void;
  onUnpin: (message: Msg) => void;
  count: string | null;
  /** Set when the list could not be read: the body offers to read it again. */
  onRetry: (() => void) | null;
}): ReactElement {
  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-2 px-3.5 pt-3 pb-2.5">
        <span className="flex size-6 items-center justify-center rounded-full bg-muted">
          <PushPinIcon className="size-3.5" />
        </span>
        <span className="text-sm font-semibold text-foreground">Pinned messages</span>
        {count ? (
          <Badge variant="secondary" className="ms-auto">
            {count}
          </Badge>
        ) : null}
      </div>
      <Separator />
      <div className="max-h-[min(28rem,70vh)] overflow-y-auto">
        <div className="flex flex-col p-1">
          {pins.map((message) => (
            <PinnedRow key={message.id} message={message} onOpen={onOpen} onUnpin={onUnpin} />
          ))}
          {onRetry ? (
            <div className="flex items-center gap-2 px-2.5 py-2.5">
              <span className="text-sm text-muted-foreground">Couldn't load pinned messages.</span>
              <Button variant="ghost" size="sm" className="ms-auto" onClick={onRetry}>
                Try again
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * The chat header's pin button: the pin icon and how many messages are pinned. It opens the
 * pinned list — a popover on desktop, a bottom sheet on a phone — and hides while nothing is pinned.
 * While the list could not be read (`failed`), it stays with no count and reads the list again when
 * opened, so a failed read never hides existing pins. Picking a message closes the list and
 * brings that message into view.
 */
export function PinnedHeaderButton({
  pins,
  complete,
  failed,
  onOpen,
  onUnpin,
  onRetry,
}: {
  pins: readonly Msg[];
  /** False when more messages are pinned than the list holds: the count then reads "N+". */
  complete: boolean;
  /** True while the list could not be read: an empty `pins` is then unknown, not empty. */
  failed: boolean;
  onOpen: (id: string) => void;
  onUnpin: (message: Msg) => void;
  onRetry: () => void;
}): ReactElement | null {
  const mobile = useMobileViewport();
  const [open, setOpen] = useState(false);
  const hidden = pins.length === 0 && !failed;
  // Unpinning the last message from the open list closes it, so the next first pin does not reopen it.
  useEffect(() => {
    if (hidden) setOpen(false);
  }, [hidden]);
  if (hidden) return null;
  const openMessage = (id: string) => {
    setOpen(false);
    onOpen(id);
  };
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (next && failed) onRetry();
  };
  const count = failed ? null : pinCountLabel(pins.length, complete);
  const trigger = (
    <Button
      variant="ghost"
      className="min-h-11 shrink-0 gap-1 px-2 text-muted-foreground"
      aria-label={count ? `Pinned messages, ${count}` : "Pinned messages"}
    >
      <PushPinIcon className="size-3" />
      {count ? <span className="text-xs">{count}</span> : null}
    </Button>
  );
  const list = (
    <PinnedList pins={pins} count={count} onOpen={openMessage} onUnpin={onUnpin} onRetry={failed ? onRetry : null} />
  );
  if (mobile)
    return (
      <Drawer open={open} onOpenChange={changeOpen}>
        <DrawerTrigger asChild>{trigger}</DrawerTrigger>
        <DrawerContent>
          <DrawerTitle className="sr-only">Pinned messages</DrawerTitle>
          {list}
        </DrawerContent>
      </Drawer>
    );
  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="end" className="w-96 gap-0 p-0!">
        {list}
      </PopoverContent>
    </Popover>
  );
}
