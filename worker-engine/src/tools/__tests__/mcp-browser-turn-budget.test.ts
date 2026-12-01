// The real browser MCP server, spawned over stdio the way a provider CLI spawns it
// for one turn, with the host broker replaced by a local stub. Proves the per-turn
// browse_url budget end to end: the budget's worth of calls reach the broker, the
// next one is refused without reaching it, and the refusal tells the agent what to do.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const BROWSER_ENTRYPOINT = new URL("../mcp-browser.ts", import.meta.url).pathname;
/** Mirrors `BROWSE_URL_CALLS_PER_TURN` in mcp-browser.ts; the description assertion keeps them in step. */
const EXPECTED_CALLS_PER_TURN = 50;

let brokerHits = 0;
let broker: ReturnType<typeof Bun.serve>;
let client: Client;

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const first = (result.content as Array<{ type: string; text?: string }>)[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

beforeAll(async () => {
  broker = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      brokerHits++;
      return Response.json({
        result: { content: [{ type: "text", text: JSON.stringify({ title: "Example" }) }] },
        files: [],
        tempDir: "",
      });
    },
  });
  client = new Client({ name: "mcp-browser-turn-budget-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [BROWSER_ENTRYPOINT],
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        BROWSE_BROKER_URL: `http://127.0.0.1:${broker.port}/proxy/browse`,
        BROWSE_BROKER_TOKEN: "sbx_test-token",
      },
      stderr: "pipe",
    }),
  );
});

afterAll(async () => {
  await client?.close().catch(() => undefined);
  broker?.stop(true);
});

describe("browse_url per-turn budget", () => {
  test("the tool description states the per-turn budget the server enforces", async () => {
    const { tools } = await client.listTools();
    const browse = tools.find((tool) => tool.name === "browse_url");
    expect(browse?.description).toContain(`at most ${EXPECTED_CALLS_PER_TURN} per turn`);
  });

  test("allows the whole budget, then refuses without reaching the broker and says what to do", async () => {
    for (let call = 1; call <= EXPECTED_CALLS_PER_TURN; call++) {
      const result = await client.callTool({ name: "browse_url", arguments: { url: `https://example.com/${call}` } });
      expect(result.isError, `call ${call}`).not.toBe(true);
    }
    expect(brokerHits).toBe(EXPECTED_CALLS_PER_TURN);

    const refused = await client.callTool({ name: "browse_url", arguments: { url: "https://example.com/over" } });
    expect(refused.isError).toBe(true);
    expect(brokerHits).toBe(EXPECTED_CALLS_PER_TURN);
    const error = String((JSON.parse(textOf(refused)) as { error?: unknown }).error);
    expect(error).toStartWith("BROWSE_URL_TURN_BUDGET_USED:");
    expect(error).toContain(`${EXPECTED_CALLS_PER_TURN} browse_url calls (successful or not)`);
    expect(error).toContain("do not retry");
    expect(error).toContain("not verified by Studio Browser");
    expect(error).toContain("resets every turn");
  }, 60_000);
});
