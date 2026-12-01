import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { AgentSessionStore } from "@/agent/session.ts";

// One turn can carry several notices (a workspace-pull notice, then a Drive
// notice), so each notice's identity is its own text: a redelivery of the same
// notice stays a no-op, and a second, different notice gets its own row.
export function syntheticAssistantNoticeKey(text: string): string {
  return `needs-work-assistant:${text}`;
}

export async function appendSyntheticAssistantMessage(input: {
  store: Pick<AgentSessionStore, "appendTerminalMessages">;
  bus: Pick<ChatEventBus, "publish">;
  sessionId: string;
  turnId: string;
  text: string;
}): Promise<void> {
  if (!input.store.appendTerminalMessages) throw new Error("Terminal message persistence is unavailable");
  const persisted = await input.store.appendTerminalMessages(input.turnId, [
    {
      idempotencyKey: syntheticAssistantNoticeKey(input.text),
      session_id: input.sessionId,
      role: "assistant",
      message_type: "message",
      content: { type: "message", role: "assistant", text: input.text },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    },
  ]);
  const result = persisted[0];
  if (!result) throw new Error("Terminal message persistence returned no result");
  if (result.inserted) input.bus.publish(result.envelope);
}
