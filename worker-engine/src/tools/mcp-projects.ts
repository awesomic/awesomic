import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { createStudioMcpServer } from "../agent/capabilities/tool-argument-guide.ts";
import { isBrokerResponseFailure, parseBrokerResponseBody } from "./broker-response.ts";

export const TRANSFER_MCP_SERVER = "transfer" as const;
export const TRANSFER_MCP_TOOL_NAME = "mcp__transfer__transfer.create_project" as const;
export const TRANSFER_MCP_TOOL_MANIFEST = ["transfer.create_project"] as const;

/** Sandbox-safe thin client. User/session/action authority is absent from model-controlled arguments. */
export function createTransferSandboxClient(input: { url: string; token: string }) {
  return {
    call: async (payload: unknown) => {
      const response = await fetch(input.url, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${input.token}` },
        body: JSON.stringify({ action: "create_project", input: payload }),
        signal: AbortSignal.timeout(30_000),
      });
      const body = parseBrokerResponseBody(response, await response.text());
      return {
        content: [{ type: "text" as const, text: JSON.stringify(body) }],
        ...(response.ok && !isBrokerResponseFailure(body) ? {} : { isError: true }),
      };
    },
  };
}

if (import.meta.main && process.env.TRANSFER_BROKER_URL && process.env.TRANSFER_BROKER_TOKEN) {
  const client = createTransferSandboxClient({
    url: process.env.TRANSFER_BROKER_URL,
    token: process.env.TRANSFER_BROKER_TOKEN,
  });
  const server = createStudioMcpServer({ name: "awesomic-transfer", version: "1.0.0" });
  server.tool(
    "transfer.create_project",
    "Create one new private project for the user from a project described in the external source they pasted, such as an export from another AI assistant. Keywords: transfer, import my projects, move my projects, bring over, migrate. Call it once per source project, at most 10 projects per transfer, only when the user asked in this request to create or transfer projects. On a retry, send the same source_key: it returns the project already created instead of a duplicate. It never changes an existing project.",
    {
      name: z.string().min(1).describe("Project name, at most 120 characters."),
      purpose: z
        .string()
        .optional()
        .describe("Optional purpose, at most 1000 characters, saved as the project description."),
      source_key: z
        .string()
        .min(1)
        .describe("Stable key for this source project, such as its name in the source, so a retry is not a duplicate."),
    },
    (args) => client.call(args),
  );
  server.connect(new StdioServerTransport()).catch((error) => {
    console.error("[mcp-transfer] failed to connect", error);
    process.exit(1);
  });
}
