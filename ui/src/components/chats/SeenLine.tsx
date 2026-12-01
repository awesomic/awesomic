import { useEffect, useState } from "react";
import type { ChatDetail } from "../../api/chat-v1-types";
import { type ChatPerson, getChatMembers } from "../../api/chats";
import { ChatPersonAvatar } from "../project/generation-byline";
import { Button, Popover, PopoverContent, PopoverTrigger } from "../ui";
export function SeenLine({ chat, messageId }: { chat: ChatDetail; messageId: string | undefined }) {
  const [people, setPeople] = useState<ChatPerson[]>([]);
  const seen = chat.seen;
  const needsMembers =
    chat.kind !== "dm" && chat.memberCount < 20 && seen?.messageId === messageId && !!seen?.userIds.length;
  useEffect(() => {
    if (!needsMembers) return;
    let cancelled = false;
    setPeople([]);
    void getChatMembers(chat.id).then(
      (result) => {
        if (!cancelled) setPeople(result.members);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [chat.id, needsMembers]);
  if (!seen || seen.messageId !== messageId || !seen.userIds.length || chat.memberCount >= 20) return null;
  if (chat.kind === "dm")
    return (
      <p aria-live="polite" className="pe-1 text-right text-xs text-muted-foreground/80">
        Seen
      </p>
    );
  const readers = seen.userIds.map(
    (id) =>
      people.find((p) => p.id === id) ?? chat.faces.find((p) => p.id === id) ?? { id, name: "Member", avatarUrl: null },
  );
  return (
    <div aria-live="polite" className="flex justify-end">
      <Popover>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            className="h-auto gap-1 p-1 text-xs text-muted-foreground"
            aria-label={`Seen by ${readers.map((p) => p.name ?? "Member").join(", ")}`}
          >
            <span>Seen by</span>
            {readers.slice(0, 5).map((p) => (
              <ChatPersonAvatar key={p.id} name={p.name ?? "Member"} avatarUrl={p.avatarUrl} className="size-5" />
            ))}
            {readers.length > 5 && (
              <span role="img" aria-label={`${readers.length - 5} more readers`}>
                +{readers.length - 5}
              </span>
            )}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-64 p-3">
          <p className="mb-2 text-sm font-medium">Seen by</p>
          <ul className="space-y-2">
            {readers.map((p) => (
              <li key={p.id} className="flex items-center gap-2 text-sm">
                <ChatPersonAvatar name={p.name ?? "Member"} avatarUrl={p.avatarUrl} className="size-5" />
                <span>{p.name ?? "Member"}</span>
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    </div>
  );
}
