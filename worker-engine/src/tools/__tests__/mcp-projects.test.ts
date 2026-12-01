import { describe, expect, test } from "bun:test";
import { createTransferSandboxClient, TRANSFER_MCP_TOOL_MANIFEST } from "../mcp-projects.ts";

describe("transfer MCP transport", () => {
  test("posts only project content; identity and authority stay outside model input", async () => {
    const original = globalThis.fetch;
    let body: unknown;
    globalThis.fetch = (async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ created: true }), { status: 200 });
    }) as typeof fetch;
    try {
      const result = await createTransferSandboxClient({
        url: "https://studio.test/proxy/transfer",
        token: "sbx_token",
      }).call({ name: "One", source_key: "one" });
      expect(TRANSFER_MCP_TOOL_MANIFEST).toEqual(["transfer.create_project"]);
      expect(result.isError).toBeUndefined();
      expect(body).toEqual({ action: "create_project", input: { name: "One", source_key: "one" } });
      expect(JSON.stringify(body)).not.toMatch(/user_id|session_id|message_id|team_id|action_id/);
    } finally {
      globalThis.fetch = original;
    }
  });
});
