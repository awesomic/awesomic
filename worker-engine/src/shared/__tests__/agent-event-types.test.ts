import { describe, expect, test } from "bun:test";
import {
  AGENT_BOOT_NOTE_KIND_INSTANT_READ,
  AGENT_EVENT_TYPE_BOOT_NOTE,
  type AgentEventEnvelope,
} from "../types/events.ts";

describe("agent boot-note wire contract", () => {
  test("pins the named event and payload literals", () => {
    expect(AGENT_EVENT_TYPE_BOOT_NOTE).toBe("boot_note");
    expect(AGENT_BOOT_NOTE_KIND_INSTANT_READ).toBe("instant_read");

    const envelope = {
      id: "note-1",
      session_id: "session-1",
      seq: 3,
      role: "system",
      message_type: AGENT_EVENT_TYPE_BOOT_NOTE,
      content: {
        kind: AGENT_BOOT_NOTE_KIND_INSTANT_READ,
        text: "A pricing page — understood.",
        turn_id: "turn-1",
      },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(0),
    } satisfies AgentEventEnvelope;

    expect(envelope.content).toEqual({
      kind: "instant_read",
      text: "A pricing page — understood.",
      turn_id: "turn-1",
    });
  });
});
