import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { serializeTaskConversationRow } from "@/agent/task-conversation-display.ts";
import type { TaskConversationRow } from "@/agent/task-conversation-query.ts";
import { isProjectChatDeliveryInput } from "../project-chat-delivery-input.ts";

const sessionId = randomUUID();
const requester = { id: randomUUID(), email: "olivia@example.com", name: "Olivia Owner", avatarUrl: null };
const text = "Hi from the talent chat: please summarize the coffee logo brief.";

function row(seq: number, role: "user" | "assistant", content: Record<string, unknown>): TaskConversationRow {
  return {
    id: randomUUID(),
    sessionId,
    sessionCreatedAt: new Date("2026-10-12T10:00:00.000Z"),
    epochIndex: 0,
    seq,
    role,
    messageType: "message",
    content,
    parentId: null,
    subagentId: null,
    createdAt: new Date(`2026-10-12T10:00:0${seq}.000Z`),
    pairedToolResultContent: null,
    settlement: null,
  };
}

/** What `appendAgentNote` in `project-chats.ts` writes into the destination chat. */
function labeledNote(destinationTurnId: string): TaskConversationRow {
  return row(1, "assistant", {
    type: "message",
    role: "assistant",
    text,
    agentPost: {
      sourceTaskId: randomUUID(),
      sourceTitle: "New talent task",
      sourceMessageId: randomUUID(),
      destinationTurnId,
      requestedBy: { id: requester.id, name: requester.name },
    },
  });
}

/** What `persistQueuedUserMessage` in `agent-worker.ts` writes when the destination turn starts. */
function deliveryTurnInput(): TaskConversationRow {
  return row(2, "user", {
    type: "message",
    role: "user",
    text,
    author: requester,
    projectChatDeliveryDepth: 1,
    executionContext: { provider: "claude", acceptedResponseQueued: true },
  });
}

describe("a message another chat's agent delivered", () => {
  test("shows once in the destination chat, as the labeled note", () => {
    const input = deliveryTurnInput();
    const followUp = row(3, "user", { type: "message", role: "user", text: "Thanks!", author: requester });
    const transcript = [labeledNote(input.id), input, followUp].flatMap((r) => {
      const item = serializeTaskConversationRow(r, { includeAuthor: true });
      return item ? [item] : [];
    });

    expect(transcript.filter((item) => item.type === "message" && item.text === text)).toHaveLength(1);
    expect(transcript[0]).toMatchObject({
      role: "assistant",
      text,
      agent_post: { source_title: "New talent task", requested_by_name: "Olivia Owner" },
    });
    // The person's own follow-up is untouched.
    expect(transcript[1]).toMatchObject({ role: "user", text: "Thanks!", author: { name: "Olivia Owner" } });
    expect(transcript).toHaveLength(2);
  });

  test("only the delivery turn's user row is a delivery input", () => {
    expect(isProjectChatDeliveryInput(deliveryTurnInput().content)).toBe(true);
    expect(isProjectChatDeliveryInput(labeledNote(randomUUID()).content)).toBe(false);
    expect(isProjectChatDeliveryInput({ role: "user", text })).toBe(false);
    expect(isProjectChatDeliveryInput({ role: "user", text, projectChatDeliveryDepth: 0 })).toBe(false);
    expect(isProjectChatDeliveryInput({ role: "user", text, projectChatDeliveryDepth: "1" })).toBe(false);
    expect(isProjectChatDeliveryInput({ role: "assistant", text, projectChatDeliveryDepth: 1 })).toBe(false);
    expect(isProjectChatDeliveryInput(null)).toBe(false);
  });
});
