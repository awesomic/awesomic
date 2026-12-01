import { BellOff, MailOpen } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import type { InboxRow } from "@/api/chat-v1-types";
import { archiveTask } from "@/api/tasks";
import { GenerationRow } from "@/components/project/GenerationRow";
import { MobileChatPeek } from "@/components/project/recents-mobile/MobileChatPeek";
import { MobileGenerationRow } from "@/components/project/recents-mobile/MobileGenerationRow";
import { MobileRenameChatSheet } from "@/components/project/recents-mobile/MobileRenameChatSheet";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { Button, Table, TableBody } from "@/components/ui";
import { renameTaskTitle } from "@/lib/task-rename";
import { useInboxReadStore } from "@/stores/inbox-read-store";

import { muteChatWithUndo } from "./chat-row-actions";
import {
  needsYouHref,
  needsYouLine,
  needsYouProvider,
  needsYouReadsOnOpen,
  needsYouRowsFor,
  needsYouTitle,
} from "./needs-you-model";
import { useNeedsYou } from "./use-needs-you";

/**
 * Every chat of one sidebar zone that needs the reader, drawn as the same chat rows as the Recents list
 * below it. The inbox pages across both zones, so a page whose rows all belong to the other zone still
 * offers "More that needs you" instead of hiding the older rows behind it.
 */
export function NeedsYouSection({ zone }: { zone: "tasks" | "messages" }) {
  const state = useNeedsYou();
  const mobile = useMobileViewport();
  const rows = needsYouRowsFor(state.rows, zone);
  if (!state.enabled) return null;
  const more = state.nextCursor ? (
    <Button variant="ghost" onClick={() => void state.loadMore()}>
      More that needs you
    </Button>
  ) : null;
  if (!rows.length) return more ? <section aria-label="Needs you">{more}</section> : null;
  return (
    <NeedsYouList rows={rows} mobile={mobile} refresh={state.refresh}>
      {more}
    </NeedsYouList>
  );
}

export function NeedsYouList({
  rows,
  mobile,
  refresh,
  children,
}: {
  rows: InboxRow[];
  mobile: boolean;
  refresh: () => Promise<void>;
  children?: ReactNode;
}) {
  return (
    <section aria-label="Needs you" className="mb-6 space-y-2">
      <h2 className="text-sm font-semibold">Needs you</h2>
      <div className="overflow-hidden bg-background not-phone:rounded-lg not-phone:border">
        {mobile ? (
          <ul className="flex flex-col">
            {rows.map((row) => (
              <NeedsYouRow key={row.chat.id} row={row} refresh={refresh} mobile />
            ))}
          </ul>
        ) : (
          <Table className="table-fixed">
            <TableBody>
              {rows.map((row) => (
                <NeedsYouRow key={row.chat.id} row={row} refresh={refresh} mobile={false} />
              ))}
            </TableBody>
          </Table>
        )}
      </div>
      {children}
    </section>
  );
}

function NeedsYouRow({ row, refresh, mobile }: { row: InboxRow; refresh: () => Promise<void>; mobile: boolean }) {
  const navigate = useNavigate(),
    [peek, setPeek] = useState(false),
    [renameOpen, setRenameOpen] = useState(false);
  const read = () => {
    void useInboxReadStore
      .getState()
      .markReadEverywhere(row.chat.id, row.lastActivityAt)
      .then(refresh)
      .catch(() => toast.error("Couldn't mark this chat read."));
  };
  const open = () => {
    if (needsYouReadsOnOpen(row)) read();
    navigate(needsYouHref(row));
  };
  const rename = (title: string) => {
    void renameTaskTitle(row.chat.id, title)
      .then(refresh)
      .catch(() => toast.error("Couldn't rename this chat."));
  };
  const archive = () =>
    void archiveTask(row.chat.id)
      .then(refresh)
      .catch(() => toast.error("Couldn't archive this chat."));
  const mute = () => void muteChatWithUndo(row.chat.id, () => void refresh());
  const question = row.type === "question",
    agent = row.chat.kind === "agent";
  const shared = {
    title: needsYouTitle(row),
    updatedAt: row.createdAt,
    lastMessage: needsYouLine(row),
    provider: needsYouProvider(row),
    assignedLead: row.actor.kind === "person" ? { name: row.actor.name, avatarUrl: row.actor.avatarUrl } : null,
    unread: true,
    onClick: open,
  };
  return (
    <>
      {mobile ? (
        <MobileGenerationRow
          {...shared}
          swipeEnabled
          onToggleRead={read}
          // A question is answered by opening it, as on desktop: with no archive or mute to offer, the
          // row has no swipe at all, and the long-press peek still opens it.
          onArchive={agent && !question ? archive : undefined}
          onRename={agent ? () => setRenameOpen(true) : undefined}
          onMute={agent || question ? undefined : mute}
          onLongPress={() => setPeek(true)}
        />
      ) : (
        <GenerationRow
          {...shared}
          id={row.chat.id}
          actions={
            question ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={(e) => {
                  e.stopPropagation();
                  open();
                }}
              >
                Open
              </Button>
            ) : (
              <span className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Mark read"
                  onClick={(e) => {
                    e.stopPropagation();
                    read();
                  }}
                >
                  <MailOpen />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Mute"
                  onClick={(e) => {
                    e.stopPropagation();
                    mute();
                  }}
                >
                  <BellOff />
                </Button>
              </span>
            )
          }
        />
      )}
      {peek && (
        <MobileChatPeek
          preview={null}
          chat={{ id: row.chat.id, title: row.chat.title, kind: row.chat.kind }}
          unread
          onClose={() => setPeek(false)}
          onOpenChat={open}
          onToggleRead={read}
          onMute={!question ? mute : undefined}
          onRename={agent ? () => setRenameOpen(true) : undefined}
          onArchive={agent ? archive : undefined}
        />
      )}
      {agent && (
        <MobileRenameChatSheet
          open={renameOpen}
          currentTitle={row.chat.title}
          onOpenChange={setRenameOpen}
          onSubmit={rename}
        />
      )}
    </>
  );
}
