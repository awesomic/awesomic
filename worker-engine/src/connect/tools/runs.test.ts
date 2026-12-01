import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { createConnectToolRegistry } from "./index.ts";

describe("hosted paid run tools", () => {
  test("publishes strict schemas, scope and destructive annotations", () => {
    const tools = createConnectToolRegistry({
      projects: {} as never,
      files: {} as never,
      chats: {} as never,
      runs: {} as never,
    }).slice(5);
    expect(
      tools.map((tool) => {
        const schema = z.toJSONSchema(tool.inputSchema) as {
          properties?: Record<string, unknown>;
          required?: string[];
          additionalProperties?: boolean;
        };
        return {
          name: tool.name,
          title: tool.title,
          requiredScope: tool.requiredScope,
          annotations: tool.annotations,
          fields: Object.keys(schema.properties ?? {}),
          required: schema.required ?? [],
          additionalProperties: schema.additionalProperties,
          startsCorrectly: tool.description.startsWith("Awesomic Studio:"),
        };
      }),
    ).toEqual([
      {
        name: "create_chat",
        title: "Awesomic: Create a chat (uses credits)",
        requiredScope: "chat",
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
        fields: ["project_id", "message", "idempotency_key"],
        required: ["message"],
        additionalProperties: false,
        startsCorrectly: true,
      },
      {
        name: "send_chat_message",
        title: "Awesomic: Send a chat message (uses credits)",
        requiredScope: "chat",
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
        fields: ["chat_id", "message", "idempotency_key"],
        required: ["chat_id", "message"],
        additionalProperties: false,
        startsCorrectly: true,
      },
      {
        name: "get_agent_run",
        title: "Awesomic: Get an agent run",
        requiredScope: "read",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        fields: ["agent_run_id", "wait_seconds"],
        required: ["agent_run_id"],
        additionalProperties: false,
        startsCorrectly: true,
      },
    ]);
    expect(tools.find((tool) => tool.name === "create_chat")?.description).toContain("queued behind the current run");
    expect(tools.find((tool) => tool.name === "send_chat_message")?.description).toContain("mid-run message is queued");
  });
});
