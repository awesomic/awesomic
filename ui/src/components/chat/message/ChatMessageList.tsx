import { type ReactElement, useMemo } from "react";
import { dayBreaks } from "../../../lib/chat-day-label";
import { ChatDayDivider } from "../chat-day-divider";
import { PeopleChatProvider } from "../chat-message-parts";
import { ChatMessage, type ChatMessageProps } from "./ChatMessage";
import { feedContinuations, messageKey, type OriginMessage, orderMessages } from "./message-model";

/** A people chat's feed: day rules, then rows, with one person's quick follow-ups under one name. */
export function ChatMessageList({
  items,
  ...props
}: { items: readonly OriginMessage[] } & Omit<ChatMessageProps, "message" | "continued">): ReactElement {
  const ordered = useMemo(() => orderMessages(items), [items]);
  const days = useMemo(() => dayBreaks(ordered, (item) => item.message.createdAt), [ordered]);
  const continued = useMemo(() => feedContinuations(ordered, days), [ordered, days]);
  return (
    <PeopleChatProvider value={true}>
      <div className="flex min-w-0 flex-col">
        {ordered.map((item, index) => (
          <div key={messageKey(item)} className={index === 0 || continued[index] ? undefined : "mt-3"}>
            {days[index] ? (
              <ChatDayDivider label={days[index]} variant="line" className={index === 0 ? "mb-2" : "mt-2 mb-2"} />
            ) : null}
            <ChatMessage message={item.message} continued={continued[index] ?? false} {...props} />
          </div>
        ))}
      </div>
    </PeopleChatProvider>
  );
}
