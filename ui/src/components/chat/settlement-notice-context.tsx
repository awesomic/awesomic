import { createContext, type ReactElement, useContext } from "react";
import type { TaskConversationItem, TurnSettlementNotice } from "../../api/task-conversation";
import { SettlementNotice } from "./SettlementNotice";

/**
 * Carries settlement notices to the OTHER renderer of the same reply.
 *
 * A task's most recent session is replayed by `AgentChatView`, and
 * `conversationItemsWithoutActivePreviewReplay` drops durable assistant replies
 * that the active replay covers. So the reply a recovered turn produced is
 * drawn from an SSE envelope, which knows nothing about settlement — the notice
 * would be correct on the wire, correct in the durable timeline, and still
 * invisible on the one screen the affected designer actually opens. Durable
 * user rows with execution receipts are intentionally retained separately.
 *
 * The durable transcript stays the single source: this context only lets the
 * replay renderer look a notice up by the message id it is drawing, without
 * threading another argument through that component's render helpers.
 */
const SettlementNoticeContext = createContext<ReadonlyMap<string, TurnSettlementNotice>>(new Map());

/** Stable identity for the common case, so the provider never re-renders on it. */
const EMPTY_SETTLEMENT_NOTICES: ReadonlyMap<string, TurnSettlementNotice> = new Map();

/**
 * Index the durable transcript's notices by the reply each one is bound to.
 * Returns the shared empty map when there are none, which is almost always.
 */
export function buildSettlementNoticeMap(
  items: readonly TaskConversationItem[],
): ReadonlyMap<string, TurnSettlementNotice> {
  let notices: Map<string, TurnSettlementNotice> | null = null;
  for (const item of items) {
    if (item.type !== "message" || !item.settlement) continue;
    notices ??= new Map();
    notices.set(item.id, item.settlement);
  }
  return notices ?? EMPTY_SETTLEMENT_NOTICES;
}

export function SettlementNoticeProvider({
  notices,
  children,
}: {
  notices: ReadonlyMap<string, TurnSettlementNotice>;
  children: React.ReactNode;
}): ReactElement {
  return <SettlementNoticeContext.Provider value={notices}>{children}</SettlementNoticeContext.Provider>;
}

/**
 * Renders the notice for a replayed assistant message, or nothing. Outside a
 * provider it renders nothing rather than throwing: a transcript with no
 * settlement to explain is the normal case, not a misuse.
 */
export function MessageSettlementNotice({ messageId }: { messageId: string }): ReactElement | null {
  const notice = useContext(SettlementNoticeContext).get(messageId);
  if (!notice || notice.state === "settled") return null;
  return (
    <div className="mt-1.5">
      <SettlementNotice notice={notice} />
    </div>
  );
}
