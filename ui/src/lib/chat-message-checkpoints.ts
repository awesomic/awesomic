import type { AgentEventEnvelope } from "../api/agent-session";
import { authorDisplayName } from "./message-author";

export const CHAT_CHECKPOINT_DATA_ATTRIBUTE = "data-chat-checkpoint-id";
export const CHAT_CHECKPOINT_RAIL_LIMIT = 12;
/** On every windowed history row: the prompt that row belongs to (the last prompt at or before it). */
export const CHAT_ROW_CHECKPOINT_DATA_ATTRIBUTE = "data-chat-row-checkpoint-id";

export interface ChatMessageCheckpoint {
  id: string;
  sessionId: string;
  label: string;
  authorName: string | null;
  createdAt: string;
}

interface ChatCheckpointScrollStateInput {
  selectedCheckpointId: string | null;
  latestCheckpointId: string | null;
  isNearTail: boolean;
}

interface ChatCheckpointScrollState {
  activeCheckpointId: string | null;
  followsTail: boolean;
  shouldMeasure: boolean;
}

export function buildChatMessageCheckpoints(
  envelopes: readonly AgentEventEnvelope[],
): readonly ChatMessageCheckpoint[] {
  const checkpoints: ChatMessageCheckpoint[] = [];

  for (const envelope of [...envelopes].sort((left, right) => left.seq - right.seq)) {
    const payload = envelope.content;
    if (payload.type !== "message" || payload.role !== "user") continue;

    checkpoints.push({
      id: envelope.id,
      sessionId: envelope.sessionId,
      label: checkpointLabel(payload.text, payload.attachments?.map((attachment) => attachment.name) ?? []),
      authorName: authorDisplayName(payload.author),
      createdAt: envelope.createdAt,
    });
  }

  return checkpoints;
}

export function resolveChatCheckpointScrollState({
  selectedCheckpointId,
  latestCheckpointId,
  isNearTail,
}: ChatCheckpointScrollStateInput): ChatCheckpointScrollState {
  if (selectedCheckpointId) {
    return { activeCheckpointId: selectedCheckpointId, followsTail: false, shouldMeasure: false };
  }
  if (isNearTail) {
    return { activeCheckpointId: latestCheckpointId, followsTail: true, shouldMeasure: false };
  }
  return { activeCheckpointId: null, followsTail: false, shouldMeasure: true };
}

/** The mounted checkpoint row with this id, if the windowed history has it on the page. */
export function findChatCheckpointElement(scroller: ParentNode, checkpointId: string): HTMLElement | null {
  for (const element of scroller.querySelectorAll<HTMLElement>(`[${CHAT_CHECKPOINT_DATA_ATTRIBUTE}]`)) {
    if (element.getAttribute(CHAT_CHECKPOINT_DATA_ATTRIBUTE) === checkpointId) return element;
  }
  return null;
}

/**
 * The prompt the reader is in: the last mounted checkpoint at or above the
 * activation line. The history is windowed, so the first mounted checkpoint
 * can already sit below the line while the reader is still inside the
 * previous prompt's turn; that earlier, unmounted checkpoint is the active one.
 */
export function resolveActiveChatCheckpointId(
  mounted: readonly { id: string; top: number }[],
  activationLine: number,
  checkpoints: readonly Pick<ChatMessageCheckpoint, "id">[],
): string | null {
  let activeId: string | null = null;
  for (const checkpoint of mounted) {
    if (checkpoint.top > activationLine) break;
    activeId = checkpoint.id;
  }
  if (activeId !== null) return activeId;
  const first = mounted[0];
  if (!first) return null;
  const firstIndex = checkpoints.findIndex((checkpoint) => checkpoint.id === first.id);
  return firstIndex > 0 ? (checkpoints[firstIndex - 1]?.id ?? first.id) : first.id;
}

/**
 * For each row of the complete conversation, the prompt it belongs to: the
 * last checkpoint at or before it. A windowed history mounts only some rows,
 * so the active prompt comes from this full sequence, not from whichever
 * prompt rows happen to be mounted.
 */
export function checkpointIdPerRow(rowCheckpointIds: readonly (string | null)[]): (string | null)[] {
  let current: string | null = null;
  return rowCheckpointIds.map((id) => {
    current = id ?? current;
    return current;
  });
}

/** Which checkpoint the reader is in, read from the rows on the page; a third of the way down the view decides. */
export function activeChatCheckpointId(
  scroller: HTMLElement,
  checkpoints: readonly Pick<ChatMessageCheckpoint, "id">[],
): string | null {
  const activationLine = scroller.getBoundingClientRect().top + scroller.clientHeight / 3;
  const rows = Array.from(
    scroller.querySelectorAll<HTMLElement>(`[${CHAT_ROW_CHECKPOINT_DATA_ATTRIBUTE}]`),
    (node) => ({
      node,
      rect: node.getBoundingClientRect(),
    }),
  ).sort((left, right) => left.rect.top - right.rect.top);
  // Windowed history: the row crossing the line names its prompt.
  const crossing = rows.find(({ rect }) => rect.bottom > activationLine);
  if (crossing) return crossing.node.getAttribute(CHAT_ROW_CHECKPOINT_DATA_ATTRIBUTE) || null;
  // The line is below the history, in the live turn: its own prompts decide, else the history's last one.
  const mounted = Array.from(scroller.querySelectorAll<HTMLElement>(`[${CHAT_CHECKPOINT_DATA_ATTRIBUTE}]`))
    .filter((node) => !node.closest(`[${CHAT_ROW_CHECKPOINT_DATA_ATTRIBUTE}]`))
    .map((node) => ({
      id: node.getAttribute(CHAT_CHECKPOINT_DATA_ATTRIBUTE) ?? "",
      top: node.getBoundingClientRect().top,
    }));
  const historyPrompt = rows.at(-1)?.node.getAttribute(CHAT_ROW_CHECKPOINT_DATA_ATTRIBUTE) || null;
  if (historyPrompt && !mounted.some((checkpoint) => checkpoint.top <= activationLine)) return historyPrompt;
  return resolveActiveChatCheckpointId(mounted, activationLine, checkpoints);
}

function checkpointLabel(text: string, attachmentNames: readonly string[]): string {
  const normalizedText = text.replace(/\s+/g, " ").trim();
  if (normalizedText) return normalizedText;

  const normalizedNames = attachmentNames.map((name) => name.trim()).filter(Boolean);
  if (normalizedNames.length > 0) return normalizedNames.join(" + ");

  return "Message";
}
