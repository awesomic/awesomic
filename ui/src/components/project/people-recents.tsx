import { BellOff, Hash, MoreHorizontal } from "lucide-react";
import { Fragment, type ReactNode, useCallback, useState, useSyncExternalStore } from "react";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import {
  markPeopleRowRead,
  muteChatWithUndo,
  peopleRowHref,
  peopleRowNavigateOptions,
} from "@/components/recents/chat-row-actions";
import { PeopleChatMobileActions } from "@/components/recents/PeopleChatMobileActions";
import { TABLET_TOUCH_ICON_BUTTON } from "@/lib/tablet-touch";
import { useInboxReadStore } from "@/stores/inbox-read-store";
import type { AgentProvider } from "../../api/agent-session";
import type { Row } from "../../api/chat-v1-types";
import { removeChatMember } from "../../api/chats";
import { isChatV1Enabled } from "../../lib/chat-v1";
import { formatRelativeDate } from "../../lib/relative-date";
import { useAuthStore } from "../../stores/auth-store";
import { GroupFaces } from "../chats/GroupFaces";
import { getPeopleRecentsSnapshot, refreshPeopleRecents, subscribePeopleRecents } from "../chats/people-recents-store";
import { RenameGroupDialog } from "../chats/RenameGroupDialog";
import { mergeRecents } from "../chats/recents-model";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui";
import { cn } from "../ui/cn";
import { ChatAgentMark, ChatUnreadDot, chatTitleVariants } from "./chat-status-marker";
import { GenerationRow } from "./GenerationRow";
import { ChatPersonAvatar } from "./generation-byline";

/** The rail badge and any other count of what waits for the reader refresh when a chat is marked read or unread. */
const announceReadChange = () => window.dispatchEvent(new Event("studio:chat-notifications-changed"));
export function usePeopleRecents() {
  const user = useAuthStore((s) => s.user),
    enabled = isChatV1Enabled(user);
  const access = useAuthStore((s) => s.accessGeneration);
  const key = `${user?.id ?? ""}:${access}`;
  const token = useAuthStore((s) => s.token);
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? subscribePeopleRecents(key, token, listener) : () => {}),
    [enabled, key, token],
  );
  const snapshot = useSyncExternalStore(subscribe, getPeopleRecentsSnapshot, getPeopleRecentsSnapshot);
  return {
    rows: enabled && snapshot.key === key ? snapshot.rows : [],
    /** False until the first read of the list has answered, so "nothing yet" is not drawn while loading. */
    loaded: enabled && snapshot.key === key,
    /** When the request behind `rows` started: a toggle settled after it is newer than the list. */
    requestedAt: enabled && snapshot.key === key ? snapshot.requestedAt : 0,
    enabled,
    error: enabled && snapshot.key === key && snapshot.error,
    refresh: refreshPeopleRecents,
  };
}
export function MixedRecents<T extends { id: string; lastActivityAt?: string | null | undefined; createdAt: string }>({
  items,
  renderLegacy,
  shape = "rail",
  search = "",
  unreadOnly = false,
  empty,
  excludeIds,
  renderRow,
  people = true,
}: {
  items: readonly T[];
  renderLegacy: (item: T, index: number, row: Row | undefined) => ReactNode;
  shape?: "rail" | "mobile" | "table";
  search?: string;
  unreadOnly?: boolean;
  empty?: ReactNode;
  excludeIds?: ReadonlySet<string>;
  /** The sidebar draws its own compact rows; lists use the shared people row. */
  renderRow?: (row: Row) => ReactNode;
  /** False lists only the agent chats in `items` (the Tasks side of the sidebar); "with-agent" adds the groups an agent works in. */
  people?: boolean | "with-agent";
}) {
  const { rows, refresh, enabled } = usePeopleRecents();
  if (!enabled)
    return (
      <>
        {items.length
          ? items.map((item, index) => <Fragment key={item.id}>{renderLegacy(item, index, undefined)}</Fragment>)
          : empty}
      </>
    );
  const merged = mergeRecents(items, rows, search, unreadOnly, people).filter((entry) => !excludeIds?.has(entry.id));
  if (!merged.length) return <>{empty}</>;

  return (
    <>
      {merged.map((entry, index) =>
        entry.item ? (
          <Fragment key={entry.id}>{renderLegacy(entry.item, index, entry.row)}</Fragment>
        ) : entry.row ? (
          renderRow ? (
            <Fragment key={entry.id}>{renderRow(entry.row)}</Fragment>
          ) : shape === "table" ? (
            <PeopleRecentRow key={entry.id} row={entry.row} refresh={refresh} shape="table" />
          ) : (
            <li key={entry.id}>
              <PeopleRecentRow row={entry.row} refresh={refresh} shape={shape} />
            </li>
          )
        ) : null,
      )}
    </>
  );
}
/** A DM reads as the other person; a group or thread by its own name. */
export function peopleRowTitle(row: Row): string {
  return row.kind === "dm" ? row.peer?.name || row.title : row.title;
}

/** The second line of a row: who said what last, or what kind of chat it is when it is still empty. */
export function peopleRowPreview(row: Row): string {
  const text = row.preview.text.trim();
  if (!text) return row.kind === "dm" ? "Direct message" : row.kind === "thread" ? "Agent thread" : "Group chat";
  return row.preview.authorName && row.kind !== "dm" ? `${row.preview.authorName}: ${text}` : text;
}

/**
 * The actions every people row offers, wherever it is listed (sidebar, Recents, Peek): open, read
 * state, mute, rename (groups) and leave (groups), with the dialogs they need.
 */
export function usePeopleChatActions(row: Row, refresh: () => void) {
  const user = useAuthStore((s) => s.user);
  const [leaving, setLeaving] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [saving, setSaving] = useState(false);
  const group = row.kind === "group_chat";
  const markRead = () =>
    void markPeopleRowRead(row)
      .then(() => {
        refresh();
        announceReadChange();
      })
      .catch(() => toast.error("Couldn’t mark as read. Try again."));
  const markUnread = () =>
    void useInboxReadStore
      .getState()
      .markUnread(row.id)
      .then(() => {
        refresh();
        announceReadChange();
      })
      .catch(() => toast.error("Couldn’t mark as unread. Try again."));
  const dialogs = (
    <>
      <RenameGroupDialog
        chatId={row.id}
        title={row.title}
        open={renaming}
        onOpenChange={setRenaming}
        onRenamed={refresh}
      />
      <AlertDialog open={leaving} onOpenChange={setLeaving}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave {row.title}?</AlertDialogTitle>
            <AlertDialogDescription>You will need an invitation to rejoin this group.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={saving}
              onClick={(event) => {
                event.preventDefault();
                if (!user || saving) return;
                setSaving(true);
                void removeChatMember(row.id, user.id)
                  .then(() => {
                    setLeaving(false);
                    refresh();
                  })
                  .catch(() => toast.error("Couldn’t leave group. Try again."))
                  .finally(() => setSaving(false));
              }}
            >
              Leave group
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
  return {
    href: peopleRowHref(row),
    openInNewTab: () => window.open(peopleRowHref(row), "_blank", "noopener,noreferrer"),
    markRead,
    markUnread,
    mute: () => void muteChatWithUndo(row.id, refresh),
    rename: group ? () => setRenaming(true) : undefined,
    leave: group && user ? () => setLeaving(true) : undefined,
    dialogs,
  };
}

/** The leading mark of a people row: the DM peer's face, a group's #, a thread's agent. */
export function PeopleRowMark({
  row,
  className,
  groupFaces = false,
}: {
  row: Row;
  className?: string;
  /** Marks a group with the faces of its members instead of the # symbol (the sidebar rail does). */
  groupFaces?: boolean;
}) {
  if (groupFaces && row.kind === "group_chat" && row.faces && row.faces.length > 0)
    return (
      <GroupFaces faces={row.faces} memberCount={row.memberCount ?? row.faces.length + 1} agents={row.agents ?? []} />
    );
  if (row.kind === "dm")
    return (
      <ChatPersonAvatar
        name={row.peer?.name ?? row.title}
        avatarUrl={row.peer?.avatarUrl ?? null}
        {...(className ? { className } : {})}
      />
    );
  if (row.kind === "thread" || row.kind === "agent")
    return (
      <ChatAgentMark provider={(row.provider ?? null) as AgentProvider | null} {...(className ? { className } : {})} />
    );
  return <Hash aria-hidden className={cn("size-4 shrink-0 text-muted-foreground", className)} />;
}

export function PeopleRecentRow({
  row,
  refresh,
  shape,
}: {
  row: Row;
  refresh: () => void;
  shape: "rail" | "mobile" | "table";
}) {
  const navigate = useNavigate();
  const actions = usePeopleChatActions(row, refresh);
  const unread = row.unread && !row.muted;
  const title = peopleRowTitle(row);
  // An agent chat opens as a task page; the reader came from Chats and keeps that panel.
  const openOptions = peopleRowNavigateOptions(row);
  const markers = row.muted || row.state === "needs_input" ? <RecentsWireMarkers row={row} /> : null;
  if (shape === "table")
    return (
      <>
        <GenerationRow
          id={row.id}
          title={row.parent ? `${title} ↳ #${row.parent.title}` : title}
          updatedAt={row.lastActivityAt}
          subtitle={row.kind === "dm" ? null : (row.project?.short ?? null)}
          lastMessage={peopleRowPreview(row)}
          lastMessageRole={row.kind === "thread" ? "assistant" : "user"}
          lastMessageAuthorName={row.preview.authorName || null}
          assignedLead={row.kind === "dm" ? { name: title, avatarUrl: row.peer?.avatarUrl ?? null } : null}
          provider={(row.provider ?? null) as AgentProvider | null}
          unread={unread}
          stateMarkerAfterDate
          onClick={() => navigate(actions.href, openOptions)}
          actions={
            <span className="flex items-center gap-2">
              {markers}
              <PeopleRowMenu row={row} actions={actions} />
            </span>
          }
        />
        {actions.dialogs}
      </>
    );
  return (
    <PeopleChatMobileActions row={row} refresh={refresh} onRename={actions.rename} onLeave={actions.leave}>
      <Link
        to={actions.href}
        {...(openOptions ?? {})}
        className="flex min-w-0 items-start gap-3 border-b border-border py-4 pr-1 pl-0 text-left"
      >
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted">
          <PeopleRowMark row={row} className={row.kind === "dm" ? "size-10" : "size-5"} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className={cn("min-w-0 flex-1 truncate text-base leading-5", chatTitleVariants({ unread }))}>
              {title}
              {row.parent && <span className="text-xs text-muted-foreground"> ↳ #{row.parent.title}</span>}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {formatRelativeDate(row.lastActivityAt)}
            </span>
          </span>
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm leading-4 text-muted-foreground">
              {peopleRowPreview(row)}
            </span>
            {markers}
            {unread && <ChatUnreadDot />}
          </span>
        </span>
      </Link>
      {actions.dialogs}
    </PeopleChatMobileActions>
  );
}

/** One menu per row: everything the row can do, the same items as the Peek. */
export function PeopleRowMenu({ row, actions }: { row: Row; actions: ReturnType<typeof usePeopleChatActions> }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className={TABLET_TOUCH_ICON_BUTTON}
          aria-label={`Actions for ${peopleRowTitle(row)}`}
          onClick={(event) => event.stopPropagation()}
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
        <DropdownMenuItem onSelect={actions.openInNewTab}>Open in new tab</DropdownMenuItem>
        {actions.rename && <DropdownMenuItem onSelect={actions.rename}>Rename</DropdownMenuItem>}
        {row.unread ? (
          <DropdownMenuItem onSelect={actions.markRead}>Mark as read</DropdownMenuItem>
        ) : (
          <DropdownMenuItem onSelect={actions.markUnread}>Mark as unread</DropdownMenuItem>
        )}
        {!row.muted && <DropdownMenuItem onSelect={actions.mute}>Mute</DropdownMenuItem>}
        {actions.leave && <DropdownMenuItem onSelect={actions.leave}>Leave group</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function RecentsWireMarkers({ row }: { row: Row | undefined }) {
  return row ? (
    <span className="flex items-center gap-1">
      {row.state === "needs_input" && (
        <span role="img" aria-label="Needs input" className="size-2 rounded-full bg-chart-1" />
      )}
      {row.muted && <BellOff className="size-3 text-muted-foreground" role="img" aria-label="Muted" />}
    </span>
  ) : null;
}
