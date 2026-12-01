import { describe, expect, it } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload } from "../../../api/agent-session";
import { filterActiveOverlayEnvelopes } from "../active-overlay-envelopes";

describe("filterActiveOverlayEnvelopes", () => {
  it("suppresses persisted plan pairs while retaining non-persisted live activity", () => {
    const planUse = envelope(1, "tool_use", {
      type: "tool_use",
      toolName: "mcp__studio_plan__plan_create",
      toolUseId: "plan-use",
      input: { subject: "Persisted plan", activeForm: "Planning" },
    });
    const planResult = envelope(2, "tool_result", {
      type: "tool_result",
      toolUseId: "plan-use",
      output: { planItemId: "plan-1" },
      isError: false,
    });
    const liveTool = envelope(3, "tool_use", {
      type: "tool_use",
      toolName: "Read",
      toolUseId: "read-use",
      input: { path: "brief.md" },
    });

    expect(filterActiveOverlayEnvelopes([planUse, planResult, liveTool], new Set([planUse.id]))).toEqual([liveTool]);
    expect(filterActiveOverlayEnvelopes([planUse, planResult, liveTool], new Set())).toEqual([
      planUse,
      planResult,
      liveTool,
    ]);
  });

  it("retains Instant Read boot notes that have no durable task-timeline projection", () => {
    const bootNote = envelope(1, "boot_note", {
      type: "boot_note",
      kind: "instant_read",
      text: "Got it — I’m reading the request now.",
      turnId: "user-turn-1",
    });

    expect(filterActiveOverlayEnvelopes([bootNote], new Set())).toEqual([bootNote]);
    expect(filterActiveOverlayEnvelopes([bootNote], new Set([bootNote.id]))).toEqual([]);
  });

  it("suppresses a validated imagegen pair once its durable assistant row owns the rich preview", () => {
    const imageUse = envelope(1, "tool_use", {
      type: "tool_use",
      toolName: "mcp__imagegen__edit_image",
      toolUseId: "image-use",
      input: { image: "images/base.png" },
    });
    const imageResult = envelope(2, "tool_result", {
      type: "tool_result",
      toolUseId: "image-use",
      output: {
        structured_content: {
          url: "src/assets/edited.png",
          image_id: "img-edited",
        },
      },
      isError: false,
    });
    const durableReply = envelope(3, "message", {
      type: "message",
      role: "assistant",
      text: "Edited.",
    });
    const liveTool = envelope(4, "tool_use", {
      type: "tool_use",
      toolName: "Read",
      toolUseId: "read-use",
      input: { path: "brief.md" },
    });

    expect(
      filterActiveOverlayEnvelopes([imageUse, imageResult, durableReply, liveTool], new Set([durableReply.id])),
    ).toEqual([liveTool]);
    expect(filterActiveOverlayEnvelopes([imageUse, imageResult], new Set())).toEqual([imageUse, imageResult]);
  });

  it("keeps pending image tools through subagent messages until the durable root reply owns the preview", () => {
    const imageUse = envelope(1, "tool_use", {
      type: "tool_use",
      toolName: "mcp__imagegen__generate_image",
      toolUseId: "image-use",
      input: { prompt: "Generate a hero" },
    });
    const imageResult = envelope(2, "tool_result", {
      type: "tool_result",
      toolUseId: "image-use",
      output: {
        structured_content: {
          url: "src/assets/hero.png",
          image_id: "img-hero",
        },
      },
      isError: false,
    });
    const subagentReply = envelope(
      3,
      "message",
      {
        type: "message",
        role: "assistant",
        text: "Image ready.",
      },
      "image-generator",
    );
    const durableReply = envelope(4, "message", {
      type: "message",
      role: "assistant",
      text: "Done.",
    });

    expect(
      filterActiveOverlayEnvelopes([imageUse, imageResult, subagentReply, durableReply], new Set([durableReply.id])),
    ).toEqual([]);
  });
});

function envelope(
  seq: number,
  messageType: AgentEventEnvelope["messageType"],
  content: AgentEventPayload,
  subagentId: string | null = null,
) {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: "assistant",
    messageType,
    content,
    parentId: null,
    subagentId,
    createdAt: "2026-07-27T12:00:00.000Z",
  } satisfies AgentEventEnvelope;
}
