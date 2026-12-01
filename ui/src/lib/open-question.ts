// Relative imports keep this pure helper's Bun test dependency chain independent
// of the Vite-only `@/` alias.
import type { AgentEventEnvelope, AgentEventPayload, PendingAgentQuestion } from "../api/agent-session";
import type { TaskConversationItem } from "../api/task-conversation";
import { findOpenQuestionEnvelope } from "./agent-session-display-state";

export interface OpenQuestion {
  /** The question's message id, shared by its history row and its stream envelope. */
  id: string;
  sessionId: string;
  question: Extract<AgentEventPayload, { type: "agent_question" }>;
}

type QuestionItem = Extract<TaskConversationItem, { type: "question" }>;

/**
 * The question still waiting on the user. A chat page reads its past from the
 * durable history and only streams what arrives after, so the ask can sit in
 * either source. A long chat may not have loaded the page that holds the ask,
 * so the server's pending list (read only while the chat waits on the user)
 * is the last source. Only the active session's question can still be answered.
 */
export function findOpenQuestion(
  items: readonly TaskConversationItem[],
  envelopes: readonly AgentEventEnvelope[],
  activeSessionId: string | null,
  serverPending: readonly PendingAgentQuestion[] = [],
): OpenQuestion | null {
  const live = findOpenQuestionEnvelope(envelopes);
  if (live?.content.type === "agent_question") {
    return { id: live.id, sessionId: live.sessionId, question: live.content };
  }
  if (activeSessionId === null) return null;

  let open: QuestionItem | null = null;
  for (const item of items) {
    // Like the server's later-turn rule, any answer is a newer user turn and
    // settles every question still open before it. Answer rows carry no session.
    if (item.type === "answer") {
      open = null;
      continue;
    }
    if (!("sourceSessionId" in item) || item.sourceSessionId !== activeSessionId) continue;
    if (item.type === "question") {
      if (item.status === "pending") open = item;
      else if (open?.questionId === item.questionId) open = null;
    } else if (open && item.type === "message" && item.role === "user" && item.seq > open.seq) {
      // Like the server's later-turn rule: a newer user turn settles the ask.
      open = null;
    }
  }
  if (open !== null) {
    const pending = open;
    if (envelopes.some((envelope) => settlesQuestion(envelope, pending))) return null;
    return { id: pending.id, sessionId: pending.sourceSessionId, question: questionPayload(pending) };
  }
  return serverPendingQuestion(items, envelopes, activeSessionId, serverPending);
}

function serverPendingQuestion(
  items: readonly TaskConversationItem[],
  envelopes: readonly AgentEventEnvelope[],
  activeSessionId: string,
  serverPending: readonly PendingAgentQuestion[],
): OpenQuestion | null {
  // The server keeps a question `pending` after a later user turn superseded it,
  // so only the newest one can still be open; an older row is never a fallback.
  const newest = serverPending.filter((question) => question.sessionId === activeSessionId).at(-1);
  if (!newest?.askedMessageId) return null;
  // History that drew this question already decided whether it is open.
  if (items.some((item) => item.type === "question" && item.questionId === newest.id)) return null;
  const askedAtMs = Date.parse(newest.createdAt);
  const isLater = (createdAt: string) => Date.parse(createdAt) > askedAtMs;
  const settledInHistory = items.some(
    (item) => isLater(item.createdAt) && (item.type === "answer" || (item.type === "message" && item.role === "user")),
  );
  const settledLive = envelopes.some((envelope) => {
    if (envelope.sessionId !== newest.sessionId) return false;
    const payload = envelope.content;
    if (payload.type === "agent_question") return payload.questionId === newest.id && payload.status !== "pending";
    return isLater(envelope.createdAt) && isUserTurn(envelope);
  });
  if (settledInHistory || settledLive) return null;
  return {
    id: newest.askedMessageId,
    sessionId: newest.sessionId,
    question: questionPayload({ ...newest, questionId: newest.id, selectedOptionIds: [], freeText: null }),
  };
}

function isUserTurn(envelope: AgentEventEnvelope): boolean {
  const payload = envelope.content;
  return (
    payload.type === "agent_answer" ||
    (payload.type === "message" && payload.role === "user" && envelope.subagentId === null)
  );
}

function settlesQuestion(envelope: AgentEventEnvelope, question: QuestionItem): boolean {
  if (envelope.sessionId !== question.sourceSessionId) return false;
  const payload = envelope.content;
  if (payload.type === "agent_question")
    return payload.questionId === question.questionId && payload.status !== "pending";
  return envelope.seq > question.seq && isUserTurn(envelope);
}

type QuestionFields = Pick<
  QuestionItem,
  "questionId" | "header" | "question" | "multiSelect" | "allowFreeText" | "status" | "selectedOptionIds" | "freeText"
> & { options: readonly { id: string; label: string; description: string; preview?: string | null | undefined }[] };

/** A history question row (or the server's pending one) as the payload `QuestionCard` draws. */
export function questionPayload(item: QuestionFields): Extract<AgentEventPayload, { type: "agent_question" }> {
  return {
    type: "agent_question",
    questionId: item.questionId,
    header: item.header,
    question: item.question,
    options: item.options.map(({ preview, ...option }) => ({ ...option, ...(preview ? { preview } : {}) })),
    multiSelect: item.multiSelect,
    allowFreeText: item.allowFreeText,
    status: item.status,
    selectedOptionIds: item.selectedOptionIds,
    freeText: item.freeText,
  };
}
