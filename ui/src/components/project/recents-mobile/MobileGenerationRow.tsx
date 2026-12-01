import { Archive, BellOff, Mail, MailOpen, PencilLine, Star } from "lucide-react";
import type { CSSProperties, ReactNode, TransitionEvent } from "react";
import { useRef, useState } from "react";
import type { AgentProvider } from "@/api/agent-session";
import { type ExternalOrigin, ExternalOriginBadge } from "@/components/connect/ExternalOriginBadge";
import {
  Archive02Icon,
  Mail01Icon,
  MailOpen01Icon,
  NotificationOff01Icon,
  PencilEdit02Icon,
  StarIcon,
} from "@/components/maia/hugeicons";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import { displayPaths } from "@/lib/display-paths";
import { formatRelativeDate } from "@/lib/relative-date";
import {
  ChatLeadAvatar,
  type ChatLeadPerson,
  ChatStateMarker,
  chatLeadPerson,
  chatTitleVariants,
} from "../chat-status-marker";
import { ClientTaskLabel } from "../client-task-label";
import { useLongPress } from "./use-long-press";
import { useMobileRowSwipe } from "./use-mobile-row-swipe";

const LEADING_WIDTH = 76;
/** Read plus Star, for a list that offers stars. */
const LEADING_WIDTH_WITH_STAR = 148;
const TRAILING_WIDTH = 148;

export interface MobileGenerationRowProps {
  title: string;
  updatedAt: string;
  subtitle?: string | null | undefined;
  provider?: AgentProvider | null | undefined;
  running?: boolean | undefined;
  unread?: boolean | undefined;
  statusSlot?: ReactNode;
  highlighted?: boolean | undefined;
  className?: string | undefined;
  style?: CSSProperties | undefined;
  onClick?: (() => void) | undefined;
  swipeEnabled?: boolean | undefined;
  onRename?: (() => void) | undefined;
  onArchive?: (() => void) | undefined;
  onToggleRead?: (() => void) | undefined;
  /** For a chat that cannot be archived here (a DM or group): the trailing swipe mutes it instead. */
  onMute?: (() => void) | undefined;
  /** Whether the signed-in person starred this chat; shows a star by the date. */
  pinned?: boolean | undefined;
  /** Offers Star / Unstar beside Read in the leading swipe. */
  onTogglePinned?: (() => void) | undefined;
  onLongPress?: (() => void) | undefined;
  lastMessage?: string | null | undefined;
  lastMessageRole?: string | null | undefined;
  lastMessageAuthorName?: string | null | undefined;
  lastMessageAuthorAvatarUrl?: string | null | undefined;
  /** On a task a person assigned, the other person leads the row instead of whoever wrote last. */
  assignedLead?: ChatLeadPerson | null | undefined;
  externalOrigin?: ExternalOrigin | null | undefined;
  /** The client's name on a Marketplace talent's chat in a client project ("Client task · Acme"). */
  clientName?: string | null | undefined;
}

export function MobileGenerationRow({
  title,
  updatedAt,
  subtitle,
  provider,
  running = false,
  unread = false,
  statusSlot,
  highlighted,
  className,
  style,
  onClick,
  swipeEnabled = false,
  onRename,
  onArchive,
  onToggleRead,
  onMute,
  pinned = false,
  onTogglePinned,
  onLongPress,
  lastMessage,
  lastMessageRole,
  lastMessageAuthorName,
  lastMessageAuthorAvatarUrl,
  assignedLead,
  externalOrigin,
  clientName,
}: MobileGenerationRowProps) {
  const rowRef = useRef<HTMLLIElement>(null);
  const leadingWidth = onTogglePinned ? LEADING_WIDTH_WITH_STAR : LEADING_WIDTH;
  const swipe = useMobileRowSwipe(rowRef, {
    enabled: swipeEnabled && Boolean((onArchive || onMute) && onToggleRead),
    leadingWidth,
    trailingWidth: onArchive ? TRAILING_WIDTH : LEADING_WIDTH,
    onLeadingCommit: () => onToggleRead?.(),
    onTrailingCommit: () => (onArchive ?? onMute)?.(),
  });

  // A resting row carries no transform: one GPU layer per row is what left iOS
  // WebKit painting blank bands into the list. The layer lives only while the
  // row is dragged or open, and through the spring back to 0, which still
  // needs the transform to animate — it is dropped when that transition ends.
  // `settling` means the transform last painted is off 0, so dropping it now
  // would jump; a finger that drags the row back to 0 leaves nothing to animate.
  const [settling, setSettling] = useState(false);
  if (swipe.offset !== 0) {
    if (!settling) setSettling(true);
  } else if (swipe.dragging && settling) {
    setSettling(false);
  }
  const layered = swipe.dragging || swipe.offset !== 0 || settling;
  const settled = (event: TransitionEvent<HTMLButtonElement>) => {
    if (event.target !== event.currentTarget || event.propertyName !== "transform") return;
    if (swipe.offset === 0 && !swipe.dragging) setSettling(false);
  };

  // The peek takes the finger: whatever the swipe had started is abandoned, so
  // the rest of the same drag cannot commit an action behind the overlay.
  const longPress = useLongPress(
    rowRef,
    onLongPress
      ? () => {
          swipe.cancelGesture();
          onLongPress();
        }
      : undefined,
    swipeEnabled && Boolean(onLongPress),
  );

  // The press is armed on the whole row, revealed action buttons included, so
  // every control under it has to swallow the synthetic click a press leaves
  // behind — otherwise holding a visible Archive both opens the peek and
  // archives the chat behind it.
  function runSwipeAction(action: (() => void) | undefined): () => void {
    return () => {
      if (longPress.consumeClick()) return;
      swipe.close();
      action?.();
    };
  }

  function handleClick(): void {
    if (longPress.consumeClick()) return;
    // A gesture that sprang back still delivers a click; it must not open the
    // chat the user was only half-swiping.
    if (swipe.consumeClick()) return;
    if (swipe.offset !== 0) {
      swipe.close();
      return;
    }
    onClick?.();
  }

  // One image per row: the leading avatar is whoever spoke last, so a human
  // reply takes the place the agent logo would otherwise have.
  const leadPerson =
    assignedLead ??
    chatLeadPerson({
      lastMessageRole,
      lastMessageAuthorName,
      lastMessageAuthorAvatarUrl,
      fallbackName: subtitle,
    });
  // Which slot carries the name is decided by the shared rule, not here: a chat
  // can run before its provider is known, and then the spinner has to speak —
  // and an avatar in the leading slot leaves the provider unnamed just the same.
  const leadingProvider = leadPerson ? null : provider;
  const readLabel = unread ? "Read" : "Unread";
  const paneVars = { "--swipe-pane": `${leadingWidth}px` } as CSSProperties;
  // Reserved whatever the state, so the preview line keeps one width when a chat
  // starts or stops working. One line tall, not 20px: a wrapped preview would
  // otherwise float the dot into the gap between its lines.
  const statusNode = statusSlot ?? (
    <ChatStateMarker
      provider={leadingProvider}
      running={running}
      unread={unread}
      className="h-4 w-5"
      spinnerClassName="!size-4"
    />
  );
  // Mira draws lucide glyphs, Maia (Recents) its Hugeicons; this row also renders on Mira pages.
  const [readLucide, readHuge] = unread ? [MailOpen, MailOpen01Icon] : [Mail, Mail01Icon];

  return (
    <li
      ref={rowRef}
      style={style}
      data-state={highlighted ? "selected" : undefined}
      className={cn(
        "relative overflow-hidden border-b border-border last:border-b-0 [-webkit-touch-callout:none]",
        className,
      )}
    >
      {swipe.side === "leading" && (
        <div
          className="absolute inset-y-1.5 left-0 flex w-[var(--swipe-pane)] items-stretch gap-2 pl-2"
          style={paneVars}
        >
          <SwipeAction
            label={readLabel}
            icon={<ScopedIcon lucide={readLucide} hugeicons={readHuge} className="size-4.5" />}
            tone="accent"
            armed={swipe.armed}
            onSelect={runSwipeAction(onToggleRead)}
          />
          {onTogglePinned && (
            <SwipeAction
              label={pinned ? "Unstar" : "Star"}
              icon={
                <ScopedIcon lucide={Star} hugeicons={StarIcon} className={cn("size-4.5", pinned && "fill-current")} />
              }
              tone="neutral"
              dimmed={swipe.armed}
              onSelect={runSwipeAction(onTogglePinned)}
            />
          )}
        </div>
      )}
      {swipe.side === "trailing" && !onArchive && onMute && (
        <div className="absolute inset-y-1.5 right-0 flex items-stretch gap-2 pr-2">
          <SwipeAction
            label="Mute"
            icon={<ScopedIcon lucide={BellOff} hugeicons={NotificationOff01Icon} className="size-4.5" />}
            tone="neutral"
            armed={swipe.armed}
            onSelect={runSwipeAction(onMute)}
          />
        </div>
      )}
      {swipe.side === "trailing" && onArchive && (
        <div className="absolute inset-y-1.5 right-0 flex items-stretch gap-2 pr-2">
          <SwipeAction
            label="Rename"
            icon={<ScopedIcon lucide={PencilLine} hugeicons={PencilEdit02Icon} className="size-4.5" />}
            tone="neutral"
            dimmed={swipe.armed}
            onSelect={runSwipeAction(onRename)}
          />
          <SwipeAction
            label="Archive"
            icon={<ScopedIcon lucide={Archive} hugeicons={Archive02Icon} className="size-4.5" />}
            tone="destructive"
            armed={swipe.armed}
            onSelect={runSwipeAction(onArchive)}
          />
        </div>
      )}
      <button
        type="button"
        onClick={handleClick}
        style={layered ? { transform: `translateX(${swipe.offset}px)` } : undefined}
        onTransitionEnd={settled}
        onTransitionCancel={settled}
        className={cn(
          // The highlight lives on the sliding surface, not the row: this
          // element is opaque and covers the row, so a background there would
          // never be seen. It stays opaque while highlighted too — the row
          // just returned to from its chat is highlighted, and a see-through
          // tint showed the Unread action parked beneath, as if swiped open.
          "relative flex w-full cursor-pointer items-start gap-3 py-4 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          highlighted ? "bg-[color-mix(in_oklab,var(--color-muted)_50%,var(--color-background))]" : "bg-background",
          layered && !swipe.dragging && "transition-transform duration-200 ease-[var(--ease-spring-nav)]",
        )}
      >
        <ChatLeadAvatar provider={provider} person={leadPerson} running={running} unread={unread} />
        <span className="flex min-w-0 flex-1 flex-col gap-1.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                "min-w-0 flex-auto truncate text-[15px] leading-5 text-foreground",
                chatTitleVariants({ unread }),
              )}
            >
              {displayPaths(title)}
            </span>
            <ExternalOriginBadge origin={externalOrigin} />
            <ClientTaskLabel clientName={clientName} variant="icon" />
            {pinned && (
              <span role="img" aria-label="Starred" className="inline-flex shrink-0 text-muted-foreground">
                <ScopedIcon lucide={Star} hugeicons={StarIcon} className="size-3.5 fill-current" />
              </span>
            )}
            <span className="shrink-0 text-[13px] leading-4 text-muted-foreground">
              {formatRelativeDate(updatedAt)}
            </span>
          </span>
          {/* min-h-5 holds the height a one-line row had while the status slot was 20px. */}
          <span className="flex min-h-5 min-w-0 items-start gap-1.5">
            {/* No `truncate` here: its nowrap survives `line-clamp-2` and kills the second line. */}
            <span className="min-w-0 flex-1 line-clamp-2 text-[13px] leading-4 text-muted-foreground">
              {lastMessage != null ? displayPaths(lastMessage) : (subtitle ?? "")}
            </span>
            {statusNode}
          </span>
        </span>
      </button>
    </li>
  );
}

function SwipeAction({
  label,
  icon,
  tone,
  armed = false,
  dimmed = false,
  onSelect,
}: {
  label: string;
  icon: React.ReactNode;
  tone: "accent" | "neutral" | "destructive";
  armed?: boolean;
  dimmed?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        // The row's height now depends on whether its preview wrapped.
        "flex h-full w-16 shrink-0 flex-col items-center justify-center gap-0.5 overflow-hidden rounded-2xl text-[10px] font-medium transition-[width,opacity,transform] duration-200 ease-[var(--ease-out)]",
        tone === "accent" && "bg-primary text-primary-foreground",
        tone === "neutral" && "bg-muted text-foreground",
        tone === "destructive" && "bg-destructive text-white",
        armed && "w-32",
        dimmed && "w-0 opacity-0",
      )}
    >
      {icon}
      {label}
    </button>
  );
}
