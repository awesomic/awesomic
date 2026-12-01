import { MoreHorizontal } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import type { Row } from "@/api/chat-v1-types";
import { MobileChatPeek } from "@/components/project/recents-mobile/MobileChatPeek";
import { useLongPress } from "@/components/project/recents-mobile/use-long-press";
import { useMobileRowSwipe } from "@/components/project/recents-mobile/use-mobile-row-swipe";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { markPeopleRowRead, peopleRowHref, peopleRowNavigateOptions } from "@/components/recents/chat-row-actions";
import { Button } from "@/components/ui";
import { useInboxReadStore } from "@/stores/inbox-read-store";
import { muteChatWithUndo } from "./chat-row-actions";
export function PeopleChatMobileActions({
  row,
  refresh,
  children,
  onRename,
  onLeave,
}: {
  row: Row;
  refresh: () => void;
  children: ReactNode;
  onRename?: (() => void) | undefined;
  onLeave?: (() => void) | undefined;
}) {
  const ref = useRef<HTMLDivElement>(null),
    mobile = useMobileViewport(),
    [peek, setPeek] = useState(false),
    navigate = useNavigate();
  const read = () => {
    void markPeopleRowRead(row)
      .then(refresh)
      .catch(() => toast.error("Couldn't mark this chat read."));
  };
  const unread = () =>
    void useInboxReadStore
      .getState()
      .markUnread(row.id)
      .then(refresh)
      .catch(() => toast.error("Couldn't mark this chat unread."));
  const mute = () => void muteChatWithUndo(row.id, refresh);
  const swipe = useMobileRowSwipe(ref, {
    enabled: mobile,
    leadingWidth: 88,
    trailingWidth: 88,
    onLeadingCommit: read,
    onTrailingCommit: mute,
  });
  const press = useLongPress(
    ref,
    () => {
      swipe.cancelGesture();
      setPeek(true);
    },
    mobile,
  );
  const href = peopleRowHref(row);
  return (
    <div ref={ref} className="relative overflow-hidden rounded-md">
      {mobile && (
        <div aria-hidden={!swipe.offset} className="absolute inset-0 flex justify-between bg-muted">
          <Button variant="ghost" tabIndex={swipe.offset ? 0 : -1} onClick={read}>
            Mark read
          </Button>
          <Button variant="ghost" tabIndex={swipe.offset ? 0 : -1} onClick={mute}>
            Mute
          </Button>
        </div>
      )}
      <div
        className="relative flex items-center bg-background"
        style={mobile ? { transform: `translateX(${swipe.offset}px)` } : undefined}
        onClickCapture={(event) => {
          if (swipe.consumeClick() || press.consumeClick()) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        <div className="min-w-0 flex-1">{children}</div>
        {mobile && (
          <Button
            variant="ghost"
            size="icon"
            className="min-h-11 min-w-11"
            aria-label={`More actions for ${row.title}`}
            onClick={() => setPeek(true)}
          >
            <MoreHorizontal />
          </Button>
        )}
      </div>
      {peek && (
        <MobileChatPeek
          preview={null}
          chat={{ id: row.id, title: row.title, kind: row.kind }}
          unread={row.unread}
          onClose={() => setPeek(false)}
          onOpenChat={() => navigate(href, peopleRowNavigateOptions(row))}
          onToggleRead={row.unread ? read : unread}
          onMute={mute}
          onRename={onRename}
          onLeave={onLeave}
        />
      )}
    </div>
  );
}
