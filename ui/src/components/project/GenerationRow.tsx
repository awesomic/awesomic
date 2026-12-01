import type { CSSProperties, KeyboardEvent, ReactNode } from "react";
import type { AgentProvider } from "@/api/agent-session";
import { type ExternalOrigin, ExternalOriginBadge } from "@/components/connect/ExternalOriginBadge";
import { TableCell, TableRow } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { displayPaths } from "@/lib/display-paths";
import { formatRelativeDate } from "@/lib/relative-date";
import {
  ChatLeadAvatar,
  type ChatLeadPerson,
  ChatStateMarker,
  chatLeadPerson,
  chatTitleVariants,
} from "./chat-status-marker";
import { ClientTaskLabel } from "./client-task-label";
import { ArtifactPreviewFrame, useResolvedArtifactPreviewUrl } from "./GenerationCard";
import { ChatPersonAvatar } from "./generation-byline";
import { BrandedPreviewPlaceholder } from "./preview-placeholder";

export interface GenerationRowProps {
  id: string;
  title: string;
  updatedAt: string;
  previewVersion?: string | null;
  previewUrl?: string | null;
  agentSessionId?: string | null;
  thumbnailUrl?: string | null;
  lastGoodThumbnailUrl?: string | null;
  previewContentKinds?: string[];
  shouldUseLivePreview?: boolean;
  subtitle?: string | null;
  /** The chat's latest message: what the agent is doing or last said. */
  lastMessage?: string | null | undefined;
  /** Who wrote `lastMessage`; a person's reply puts their avatar in the leading slot. */
  lastMessageRole?: string | null | undefined;
  lastMessageAuthorName?: string | null | undefined;
  lastMessageAuthorAvatarUrl?: string | null | undefined;
  /** On a task a person assigned, the other person leads the row instead of whoever wrote last. */
  assignedLead?: ChatLeadPerson | null | undefined;
  avatarUrl?: string | null;
  externalOrigin?: ExternalOrigin | null | undefined;
  /** The client's name on a Marketplace talent's chat in a client project ("Client task · Acme"). */
  clientName?: string | null | undefined;
  /** The chat's agent. Passing it (even `null`) swaps the thumbnail for whoever spoke last. */
  provider?: AgentProvider | null | undefined;
  /** Puts the state marker (spinner or unread dot) after the date, at the row's right edge, instead of before it. */
  stateMarkerAfterDate?: boolean | undefined;
  running?: boolean;
  unread?: boolean;
  highlighted?: boolean;
  className?: string;
  style?: CSSProperties | undefined;
  onClick?: () => void;
  /** Replaces the title text (e.g. an inline-rename input). Navigation is the
   *  caller's responsibility while this is set — usually paired with `onClick={undefined}`. */
  titleSlot?: ReactNode;
  /** Row-trailing actions (e.g. a kebab menu), always visible. */
  actions?: ReactNode;
  /** A control just before the date (e.g. the project list's star). */
  dateAdornment?: ReactNode;
}

export function GenerationRow({
  id,
  title,
  updatedAt,
  previewVersion,
  previewUrl,
  agentSessionId,
  thumbnailUrl,
  lastGoodThumbnailUrl,
  previewContentKinds,
  shouldUseLivePreview = false,
  subtitle,
  lastMessage,
  lastMessageRole,
  lastMessageAuthorName,
  lastMessageAuthorAvatarUrl,
  assignedLead,
  avatarUrl,
  externalOrigin,
  clientName,
  provider,
  stateMarkerAfterDate = false,
  running = false,
  unread = false,
  highlighted,
  className,
  style,
  onClick,
  titleSlot,
  actions,
  dateAdornment,
}: GenerationRowProps) {
  // A chat row leads with who spoke last, not its artifact, so it never loads a preview.
  const chatIdentity = provider !== undefined;
  const livePreview = shouldUseLivePreview && !chatIdentity;
  const resolvedPreviewUrl = useResolvedArtifactPreviewUrl(
    livePreview ? (previewUrl ?? null) : null,
    livePreview ? (agentSessionId ?? null) : null,
    previewVersion,
  );
  const leadPerson =
    assignedLead ??
    chatLeadPerson({
      lastMessageRole,
      lastMessageAuthorName,
      lastMessageAuthorAvatarUrl,
      fallbackName: subtitle,
    });
  // A person in the leading slot leaves the agent unnamed there, so the state slot names the work.
  const markerProvider = leadPerson ? null : provider;
  const imageUrl = thumbnailUrl || lastGoodThumbnailUrl;

  function handleKeyDown(event: KeyboardEvent<HTMLTableRowElement>): void {
    if (!onClick) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onClick();
  }

  return (
    <TableRow
      onClick={onClick}
      onKeyDown={handleKeyDown}
      tabIndex={onClick ? 0 : undefined}
      role={onClick ? "button" : undefined}
      style={style}
      className={cn(
        onClick && "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        highlighted && "bg-muted/50",
        className,
      )}
      data-state={highlighted ? "selected" : undefined}
    >
      <TableCell className="w-auto max-md:pl-0!">
        <div className="flex min-w-0 items-center gap-3">
          {chatIdentity ? (
            <ChatLeadAvatar provider={provider} person={leadPerson} running={running} unread={unread} />
          ) : (
            <span className="relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted">
              {imageUrl ? (
                <img src={imageUrl} alt="" className="size-full object-cover" />
              ) : resolvedPreviewUrl ? (
                <ArtifactPreviewFrame
                  url={resolvedPreviewUrl}
                  title={displayPaths(title)}
                  scale={0.1}
                  width="1000%"
                  height="1000%"
                />
              ) : (
                <BrandedPreviewPlaceholder seed={id} contentKinds={previewContentKinds} compact />
              )}
            </span>
          )}
          <div className="flex min-w-0 flex-col gap-0.5">
            {titleSlot ?? (
              <span className="flex min-w-0 items-center gap-2">
                <span className={cn("min-w-0 truncate text-foreground", chatTitleVariants({ unread }))}>
                  {displayPaths(title)}
                </span>
                <ExternalOriginBadge origin={externalOrigin} />
                <ClientTaskLabel clientName={clientName} className="text-xs" />
              </span>
            )}
            {lastMessage && !titleSlot && (
              <span className="line-clamp-1 text-xs text-muted-foreground">{displayPaths(lastMessage)}</span>
            )}
            {subtitle && !titleSlot && (
              <span className="truncate text-xs text-muted-foreground sm:hidden">{subtitle}</span>
            )}
          </div>
        </div>
      </TableCell>
      <TableCell className="hidden w-40 pl-4! text-muted-foreground sm:table-cell">
        {subtitle ? (
          <div className="flex items-center gap-2">
            <ChatPersonAvatar name={subtitle} avatarUrl={avatarUrl} className="!size-6" />
            <span className="truncate">{subtitle}</span>
          </div>
        ) : null}
      </TableCell>
      <TableCell
        className={cn(
          "w-20 pr-2! text-right text-muted-foreground sm:pr-4!",
          // On a tablet the star and "…" grow to 40px; the wide desktop gap gives way so the title keeps its room.
          actions ? (dateAdornment ? "sm:w-56 not-phone:pointer-coarse:w-48!" : "sm:w-48") : "sm:w-32",
        )}
      >
        <div className="flex items-center justify-end gap-2 sm:gap-12 not-phone:pointer-coarse:gap-1!">
          <span className="flex min-w-0 items-center justify-end gap-2">
            {chatIdentity && !stateMarkerAfterDate && (
              <ChatStateMarker provider={markerProvider} running={running} unread={unread} />
            )}
            {dateAdornment}
            {/* Fixed width keeps the state markers in one straight column. */}
            <span className="w-16 shrink-0 truncate text-right tabular-nums">{formatRelativeDate(updatedAt)}</span>
            {chatIdentity && stateMarkerAfterDate && (
              <ChatStateMarker provider={markerProvider} running={running} unread={unread} />
            )}
          </span>
          {actions ? <span className="shrink-0">{actions}</span> : null}
        </div>
      </TableCell>
    </TableRow>
  );
}
