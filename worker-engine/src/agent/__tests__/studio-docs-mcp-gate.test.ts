import { describe, expect, test } from "bun:test";
import type { AgentRuntimeCapabilityConfig } from "../capabilities/runtime-config";
import { gateStudioDocsMcpServers, readStudioDocsMcpReady } from "../studio-docs-mcp-gate";

const SERVERS: NonNullable<AgentRuntimeCapabilityConfig["mcpServers"]> = {
  studio_docs: { type: "stdio", command: "bun", args: ["/opt/somic-mcp/mcp-studio-docs.js"] },
  studio_plan: { type: "stdio", command: "bun", args: ["/opt/somic-mcp/mcp-studio-plan.js"] },
};

describe("Studio Docs MCP runtime gate", () => {
  test("leaves host and Vercel configs untouched", () => {
    for (const backendKind of ["host", "vercel"] as const) {
      expect(
        gateStudioDocsMcpServers({
          mcpServers: SERVERS,
          backendKind,
          bootstrapVersion: null,
          studioDocsMcpReady: false,
        }),
      ).toEqual({ mcpServers: SERVERS, droppedStudioDocs: false });
    }
  });


  test("reads readiness strictly from the persisted wire key", () => {
    expect(readStudioDocsMcpReady({ studio_docs_mcp_ready: true })).toBe(true);
    for (const metadata of [undefined, null, {}, { studio_docs_mcp_ready: false }, { studio_docs_mcp_ready: "true" }]) {
      expect(readStudioDocsMcpReady(metadata)).toBe(false);
    }
  });
});
