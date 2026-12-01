import { afterEach, describe, expect, test } from "bun:test";
import { createMemorySandboxClient, MEMORY_MCP_TOOL_MANIFEST } from "../mcp-memory.ts";

describe("Memory MCP manifest", () => {
  test("publishes the complete four-operation broker surface without actor fields", () => {
    expect(createMemorySandboxClient({ url: "https://studio.example/proxy/memory", token: "opaque" })).toHaveProperty(
      "call",
    );
    expect(MEMORY_MCP_TOOL_MANIFEST).toEqual(["memory.save", "memory.list", "memory.update", "memory.delete"]);
    expect(Bun.file(new URL("../mcp-memory.ts", import.meta.url)).text()).resolves.not.toMatch(
      /_context|user_id|session_id|message_id|capability/,
    );
  });
});

describe("Memory MCP transport", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("an HTML page with a success status is an error, named instead of pasted", async () => {
    globalThis.fetch = (async () =>
      new Response("<!DOCTYPE html><html><body>Sign in</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as unknown as typeof fetch;

    const result = await createMemorySandboxClient({ url: "https://studio.example/proxy/memory", token: "t" }).call(
      "memory.list",
      {},
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain("<!DOCTYPE");
    expect(JSON.parse(result.content[0]?.text ?? "{}")).toMatchObject({ status: 200, content_type: "text/html" });
  });
});
