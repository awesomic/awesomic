/**
 * MCP Deploy Tool Server.
 * Provides agents with the ability to deploy HTML previews.
 *
 * Tools:
 * - deploy_preview: save HTML to local artifacts directory and return a preview URL
 * - get_deploy_status: check if a deploy exists and get its URL
 *
 * Multi-page: accepts optional page_slug. Default "index" preserves single-page flow.
 *
 * Run: bun run src/tools/mcp-deploy.ts
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import { PAGE_SLUG_PATTERN } from "@/shared/index.ts";
import { deployPreview, getDeployStatus } from "./deploy/deploy-service.ts";

const server = createStudioMcpServer({
  name: "awesomic-deploy",
  version: "1.0.0",
});

const pageSlugSchema = z
  .string()
  .regex(PAGE_SLUG_PATTERN)
  .default("index")
  .describe(
    'Which page this HTML represents. Use "index" for the home page, or any slug matching the multi-page brief (lowercase letters, digits, hyphens; starts with a letter; max 32 chars — e.g. "about", "donate", "services"). For multi-page sites, call deploy_preview once per page with a distinct page_slug. Default: "index".',
  );

// Tool: deploy_preview
server.tool(
  "deploy_preview",
  "Save a complete HTML page as <page_slug>.html at the root of your task workspace (index.html by default), keep a copy with the local assets it references (images, CSS) under a new deploy_id, and return a local file:// preview URL. Nothing is published publicly. " +
    "Keywords: save the page, write the HTML, landing page, page file, preview. " +
    "It overwrites an existing page with the same slug. For multi-page sites, call it once per page with a distinct page_slug.",
  {
    html_code: z.string().describe("The full HTML code to deploy. Should be a complete HTML document or fragment."),
    page_slug: pageSlugSchema,
  },
  async ({ html_code, page_slug }) => {
    try {
      const result = await deployPreview(html_code, undefined, page_slug);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown deploy error";
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ error: message }),
          },
        ],
        isError: true,
      };
    }
  },
);

// Tool: get_deploy_status
server.tool(
  "get_deploy_status",
  "Check whether a page saved by deploy_preview still exists under its deploy_id and return its local file:// URL and path. " +
    "Keywords: deploy status, saved page, preview link, did it save. " +
    "Pass page_slug for a page other than index.",
  {
    deploy_id: z.string().describe("The deploy ID returned from deploy_preview."),
    page_slug: pageSlugSchema,
  },
  async ({ deploy_id, page_slug }) => {
    try {
      const status = await getDeployStatus(deploy_id, undefined, page_slug);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(status, null, 2),
          },
        ],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown status error";
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ error: message }),
          },
        ],
        isError: true,
      };
    }
  },
);

// Start the server with stdio transport
async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("MCP Deploy server started on stdio");
}

main().catch((error: unknown) => {
  console.error("Failed to start MCP Deploy server:", error);
  process.exit(1);
});
