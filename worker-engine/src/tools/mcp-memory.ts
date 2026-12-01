import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { createStudioMcpServer, guidedToolInput } from "@/agent/capabilities/tool-argument-guide.ts";
import { MEMORY_MUTATION_GRANT_HEADER } from "@/memory/memory-broker-contract.ts";
import { isBrokerResponseFailure, parseBrokerResponseBody } from "./broker-response.ts";
export const MEMORY_MCP_SERVER = "memory" as const;
export const MEMORY_MCP_TOOL_MANIFEST = ["memory.save", "memory.list", "memory.update", "memory.delete"] as const;

/** Sandbox-safe transport. Authority is carried only by the scoped broker token. */
export function createMemorySandboxClient(input: { url: string; token: string; mutationGrant?: string }) {
  const call = async (action: string, payload: unknown) => {
    const response = await fetch(input.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${input.token}`,
        ...(input.mutationGrant ? { [MEMORY_MUTATION_GRANT_HEADER]: input.mutationGrant } : {}),
      },
      body: JSON.stringify({ action, input: payload }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = parseBrokerResponseBody(response, await response.text());
    return {
      content: [{ type: "text" as const, text: JSON.stringify(body) }],
      ...(response.ok && !isBrokerResponseFailure(body) ? {} : { isError: true }),
    };
  };
  return { call };
}

const CONSENT = z
  .literal("explicit_current_user_request")
  .describe("Always explicit_current_user_request: the current user asked for this change in this request.");
const MEMORY_ID = z.string().uuid().describe("Memory item id (a UUID) from memory.list.");
const EXPECTED_REVISION = z
  .number()
  .int()
  .describe("The Memory-wide `revision` that memory.list returned, not a per-item number.");

const sandboxUrl = process.env.MEMORY_BROKER_URL;
const sandboxToken = process.env.MEMORY_BROKER_TOKEN;
const mutationGrant = process.env.MEMORY_MUTATION_GRANT;
if (import.meta.main && sandboxUrl && sandboxToken) {
  const client = createMemorySandboxClient({
    url: sandboxUrl,
    token: sandboxToken,
    ...(mutationGrant ? { mutationGrant } : {}),
  });
  const server = createStudioMcpServer({ name: "awesomic-memory", version: "2.0.0" });
  server.registerTool(
    "memory.save",
    {
      description:
        "Save one fact about the current user to their personal Memory. Keywords: remember, remember that I, save a fact, note my preference, keep in mind, from now on, my name, my role. Call it only when the user explicitly asks Studio to remember something, in any language, never on your own initiative. Say it is saved only after a successful result. Memory may be inaccurate; verify it when it matters.",
      inputSchema: guidedToolInput("memory.save", {
        category: z
          .enum(["preferences", "profile", "topics"])
          .describe(
            "preferences: how they like things done; profile: who they are (name, role, company); topics: subjects they work on",
          ),
        content: z.string().min(1).describe('The fact as one short sentence, such as "Prefers dark mode designs".'),
        consent: CONSENT,
      }),
    },
    (args) => client.call("save", args),
  );
  server.tool(
    "memory.list",
    "List the current user's saved Memory: each item's id, category, and content, plus the Memory-wide `revision`. Keywords: what do you remember, what do you know about me, my memory, saved facts, my preferences. Call it before memory.update or memory.delete to get the item id and the revision to pass as expected_revision.",
    {},
    (args) => client.call("list", args),
  );
  server.registerTool(
    "memory.update",
    {
      description:
        "Change one saved Memory item of the current user. Keywords: update what you remember, correct a fact, change my preference, that is no longer true. Call it only when the user explicitly asks to change what Studio remembers. Take the id and expected_revision from memory.list first; on a revision conflict, list again and retry once. Say it is updated only after a successful result.",
      inputSchema: guidedToolInput("memory.update", {
        id: MEMORY_ID,
        category: z.enum(["preferences", "profile", "topics"]).optional(),
        content: z.string().min(1).optional(),
        expected_revision: EXPECTED_REVISION,
        consent: CONSENT,
      }),
    },
    (args) => client.call("update", args),
  );
  server.registerTool(
    "memory.delete",
    {
      description:
        "Delete one saved Memory item of the current user. Keywords: forget, forget that I, delete what you remember, remove a fact, stop remembering. Call it only when the user explicitly asks Studio to forget something. Take the id and expected_revision from memory.list first. Say it is deleted only after a successful result.",
      inputSchema: guidedToolInput("memory.delete", {
        id: MEMORY_ID,
        expected_revision: EXPECTED_REVISION,
        consent: CONSENT,
      }),
    },
    (args) => client.call("delete", args),
  );
  server.connect(new StdioServerTransport()).catch((error) => {
    console.error("[mcp-memory] failed to connect", error);
    process.exit(1);
  });
}
