import { MessageCircle, Plus, X } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import type { Row } from "@/api/chat-v1-types";
import { listChats } from "@/api/chats";
import { type WorkItemDetail, workItemsApi } from "@/api/work-items";
import { Button, Popover, PopoverContent, PopoverTrigger } from "@/components/ui";
import { relativeTimeVerbose } from "@/lib/relative-time";
export function TaskLinks({
  detail,
  canEdit,
  reload,
  currentChatId,
}: {
  detail: WorkItemDetail;
  canEdit: boolean;
  reload: () => Promise<void>;
  /** The chat this list opens from; it reads "This chat" instead of its own title. */
  currentChatId?: string;
}) {
  const [choices, setChoices] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState(false);
  const mutate = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      await reload();
      setChoices(null);
    } catch {
      toast.error("Couldn't update linked chats.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="secondary" size="sm" className="h-6 gap-1 rounded-full px-2 text-xs">
          <MessageCircle className="size-3.5" />
          <span className="sr-only">Linked chats · </span>
          {detail.chats.length + detail.hiddenChats.count}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" collisionPadding={12} className="w-72 gap-0! rounded-xl p-1.5! text-sm">
        <p className="px-2 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">Linked chats</p>
        <div className="max-h-64 overflow-y-auto">
          {[...detail.chats]
            .sort((a, b) => Number(b.role === "primary") - Number(a.role === "primary"))
            .map((chat) => (
              <div key={chat.id} className="group/link flex items-center gap-1 rounded-md hover:bg-muted">
                <Link
                  className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5"
                  to={
                    chat.kind === "group_chat" || chat.kind === "dm" ? `/chats/${chat.chatId}` : `/tasks/${chat.chatId}`
                  }
                >
                  <ChatIcon />
                  <span className="sr-only">{CHAT_KIND_LABELS[chatKindOf(chat.kind)]}</span>
                  <span className="min-w-0 flex-1 truncate">{linkedChatLabel(chat, currentChatId)}</span>
                  <time className="shrink-0 text-xs text-muted-foreground" dateTime={chat.lastActivityAt}>
                    {relativeTimeVerbose(chat.lastActivityAt)}
                  </time>
                </Link>
                {canEdit && chat.role !== "primary" ? (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    className="mr-1 shrink-0 text-muted-foreground"
                    disabled={busy}
                    onClick={() => void mutate(() => workItemsApi.unlink(detail.workItem.id, chat.id))}
                  >
                    <X />
                    <span className="sr-only">Unlink</span>
                  </Button>
                ) : null}
              </div>
            ))}
          {detail.hiddenChats.count > 0 ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">
              +{detail.hiddenChats.count} chats you can't open
            </p>
          ) : null}
        </div>
        {canEdit ? (
          <div className="mt-1 border-t pt-1">
            {choices === null ? (
              <Button
                size="sm"
                variant="ghost"
                className="w-full justify-start gap-2 px-2 font-normal text-muted-foreground"
                onClick={() =>
                  void listChats()
                    .then((data) =>
                      setChoices(
                        [...data.agents, ...data.groups, ...data.direct].filter(
                          (c) => !detail.chats.some((l) => l.chatId === c.id),
                        ),
                      ),
                    )
                    .catch(() => toast.error("Couldn't load chats."))
                }
              >
                <Plus />
                Link a chat…
              </Button>
            ) : (
              <>
                <p className="px-2 pt-1 pb-1 text-xs font-medium text-muted-foreground">Link a chat</p>
                <div className="max-h-48 overflow-y-auto">
                  {choices.length === 0 ? (
                    <p className="px-2 py-1.5 text-xs text-muted-foreground">No other chats to link.</p>
                  ) : (
                    choices.map((chat) => (
                      <Button
                        key={chat.id}
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        className="w-full justify-start gap-2 px-2 font-normal"
                        onClick={() => void mutate(() => workItemsApi.link(detail.workItem.id, chat.id))}
                      >
                        <ChatIcon />
                        <span className="truncate">{chat.title}</span>
                      </Button>
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

/** "This chat (main)" for the chat you are in when it is the task's main chat, "This chat" when related. */
export function linkedChatLabel(chat: { chatId: string; title: string; role: string }, currentChatId?: string) {
  const primary = chat.role === "primary";
  if (chat.chatId === currentChatId) return primary ? "This chat (main)" : "This chat";
  return primary ? `${chat.title} · Primary` : chat.title;
}

/** A linked chat is a direct chat, a group chat, or (any other kind) an agent chat. */
function chatKindOf(kind: string): "dm" | "group_chat" | "agent" {
  return kind === "dm" || kind === "group_chat" ? kind : "agent";
}
const CHAT_KIND_LABELS = { dm: "Direct chat:", group_chat: "Group chat:", agent: "Agent chat:" } as const;

/** Every linked chat shows the same chat icon as the card's "linked chats" pill. */
function ChatIcon() {
  return <MessageCircle aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}
