import { useEffect, useState } from "react";
import { getThreadTimeline } from "@/api/chat-agent";
import type { ChatKind, Msg } from "@/api/chat-v1-types";
import { getChatMessages } from "@/api/chats";
import { ChatMessage } from "@/components/chat/message/ChatMessage";
/** REST-only peek: no receipt hook, mutation controls, composer or focused-chat presence. */
export function ChatPreview({ chatId, kind }: { chatId: string; kind?: ChatKind | undefined }) {
  const [state, setState] = useState<{ id: string; messages: Msg[]; error: boolean } | null>(null);
  useEffect(() => {
    let active = true;
    const pending =
      kind === "agent" || kind === "thread"
        ? getThreadTimeline(chatId, undefined, 6).then((r) => r.items)
        : getChatMessages(chatId, undefined, 6).then((r) => r.messages);
    void pending.then(
      (messages) => {
        if (active)
          setState({
            id: chatId,
            messages: [...messages].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-6),
            error: false,
          });
      },
      () => {
        if (active) setState({ id: chatId, messages: [], error: true });
      },
    );
    return () => {
      active = false;
    };
  }, [chatId, kind]);
  if (state?.id !== chatId)
    return (
      <p className="p-3 text-sm text-muted-foreground" role="status">
        Loading messages…
      </p>
    );
  if (state.error) return <p className="p-3 text-sm text-muted-foreground">Couldn't load this preview.</p>;
  return (
    <section aria-label="Read-only chat preview" className="max-h-80 overflow-y-auto space-y-2 p-3">
      {state.messages.length ? (
        state.messages.map((message) => <ChatMessage key={message.id} message={message} viewerId={null} readOnly />)
      ) : (
        <p className="text-sm text-muted-foreground">No messages yet.</p>
      )}
    </section>
  );
}
