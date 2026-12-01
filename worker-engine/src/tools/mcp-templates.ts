/**
 * MCP Template Tool Server.
 * Provides agents with access to a template library of landing page blocks.
 *
 * Tools:
 * - list_templates: list all available template blocks
 * - get_template: get a template by ID (includes full HTML)
 * - batch_get_templates: get multiple templates by ID in one call
 * - search_templates: search templates by query string
 *
 * Run: bun run src/tools/mcp-templates.ts
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { createStudioMcpServer } from "../agent/capabilities/tool-argument-guide.ts";
import { batchGetTemplates, getTemplate, listTemplates, searchTemplates } from "./templates/template-store.ts";

const server = createStudioMcpServer({
  name: "awesomic-templates",
  version: "1.0.0",
});

// Tool: list_templates
server.tool(
  "list_templates",
  "List all available landing page template blocks. Returns summaries without full HTML.",
  {},
  async () => {
    const templates = listTemplates();
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(templates, null, 2),
        },
      ],
    };
  },
);

// Tool: get_template
server.tool(
  "get_template",
  "Get a specific template by ID. Returns the full template including HTML/Tailwind code.",
  {
    id: z.string().describe("The template ID (e.g., 'hero-001', 'features-001')"),
  },
  async ({ id }) => {
    const template = getTemplate(id);

    if (!template) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ error: `Template not found: ${id}` }),
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(template, null, 2),
        },
      ],
    };
  },
);

// Tool: batch_get_templates
server.tool(
  "batch_get_templates",
  "Get multiple templates by ID in a single call. Returns all templates including full HTML/Tailwind code. Use this instead of multiple get_template calls.",
  {
    template_ids: z
      .array(z.string())
      .describe("Array of template IDs to fetch (e.g., ['hero-001', 'features-001', 'cta-001'])"),
  },
  async ({ template_ids }) => {
    const result = batchGetTemplates(template_ids);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  },
);

// Tool: search_templates
server.tool(
  "search_templates",
  "Search templates by name, category, description, or tags. Case-insensitive substring matching.",
  {
    query: z.string().describe("Search query (e.g., 'hero', 'cta', 'testimonials', 'footer', 'grid')"),
  },
  async ({ query }) => {
    const results = searchTemplates(query);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ query, count: results.length, results }, null, 2),
        },
      ],
    };
  },
);

// Start the server with stdio transport
async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("MCP Templates server started on stdio");
}

main().catch((error: unknown) => {
  console.error("Failed to start MCP Templates server:", error);
  process.exit(1);
});
