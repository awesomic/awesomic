import { z } from "zod/v4";
import { AGENT_DOCS_SEARCH_MAX_QUERY_BYTES } from "../../docs-agent/pack";

export const STUDIO_DOCS_MCP_SERVER = "studio_docs" as const;

export const STUDIO_DOCS_TOOL_NAMES = {
  search: "search_docs",
  get: "get_doc",
  list: "list_capabilities",
} as const;

export const SOMIC_STUDIO_DOCS_TOOL_NAMES = [
  `mcp__${STUDIO_DOCS_MCP_SERVER}__${STUDIO_DOCS_TOOL_NAMES.search}`,
  `mcp__${STUDIO_DOCS_MCP_SERVER}__${STUDIO_DOCS_TOOL_NAMES.get}`,
  `mcp__${STUDIO_DOCS_MCP_SERVER}__${STUDIO_DOCS_TOOL_NAMES.list}`,
] as const;

export const StudioDocsSearchInputSchema = z
  .object({
    query: z.string().min(1).max(AGENT_DOCS_SEARCH_MAX_QUERY_BYTES),
  })
  .strict();

export const StudioDocsGetInputSchema = z
  .object({
    id: z.string().min(1).max(80),
  })
  .strict();
