import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { APPS_TOOL_NAMES, createAppsMcpServer } from "@/agent/capabilities/apps-tool.ts";
import { SITE_MANAGEMENT_TOOL_NAMES } from "@/agent/capabilities/site-management-broker-contract.ts";
import { STUDIO_PLAN_TOOL_NAMES } from "@/agent/capabilities/studio-plan-tool.ts";
import { CANONICAL_VIDEO_GENERATE_TOOL_NAME, VIDEO_STUDIO_TOOL_NAMES } from "@/agent/capabilities/video-studio-tool.ts";
import { createSiteManagementMcpServer } from "../mcp-site-management.ts";
import { createStudioPlanMcpServer } from "../mcp-studio-plan.ts";
import { registerCanonicalVideoStudioTools, registerVideoStudioTools } from "../mcp-video-studio.ts";
import { type ListedTool, listMcpTools } from "./list-mcp-tools.ts";

/**
 * Measured in production over the last 60 days: tool results that failed with
 * "expected string, received undefined" — a required argument the model never
 * sent at all.
 *
 *   plan_create      `subject`    96 errors across 44 chats, 2026-08-18 to
 *                                 2026-10-09, still recurring
 *   set_page_source  `page_path`  273 errors, all in ONE chat on 2026-09-14,
 *                                 none since
 *   everything else               10 errors across 8 chats
 *
 * These are not values the model got wrong. They are fields it did not know
 * existed: the tool description named one required argument and not the other,
 * and the fields carried no description of their own. The JSON Schema
 * `required` list already marks them, so what was missing is what each one is.
 *
 * So every required field carries a description, in the `tools/list` listing
 * every provider hands its model. The audit reads that listing for every tool
 * of each server below, so a new tool or a new required field is checked
 * without anyone adding it here.
 */
function undescribedRequired(tools: readonly ListedTool[]): Record<string, string[]> {
  const missing: Record<string, string[]> = {};
  for (const tool of tools) {
    const fields = (tool.inputSchema.required ?? []).filter(
      (field) => !tool.inputSchema.properties?.[field]?.description?.trim(),
    );
    if (fields.length > 0) missing[tool.name] = fields;
  }
  return missing;
}

const names = (tools: readonly ListedTool[]): string[] => tools.map((tool) => tool.name);
const sorted = (values: readonly string[]): string[] => [...values].sort((a, b) => a.localeCompare(b));

const SITE_MANAGEMENT_BROKER_ENV = {
  SITE_MANAGEMENT_BROKER_URL: "https://studio.example.com/proxy/site-management",
  SITE_MANAGEMENT_BROKER_TOKEN: "sbx_site_management",
};

let hostSiteTools: ListedTool[] = [];
let sandboxSiteTools: ListedTool[] = [];

beforeAll(async () => {
  Object.assign(process.env, SITE_MANAGEMENT_BROKER_ENV);
  // The sandbox client reads its broker env at import time.
  const { createSiteManagementClientServer } = await import(`../mcp-site-management-client.ts?required=${Date.now()}`);
  sandboxSiteTools = await listMcpTools(createSiteManagementClientServer());
  hostSiteTools = await listMcpTools(createSiteManagementMcpServer({ getPool: () => ({}) as never }));
});

afterAll(() => {
  for (const name of Object.keys(SITE_MANAGEMENT_BROKER_ENV)) delete process.env[name];
});

describe("a required tool argument is described where the model reads it", () => {
  test("site management, as the host server lists it", () => {
    expect(names(hostSiteTools)).toEqual(sorted(Object.values(SITE_MANAGEMENT_TOOL_NAMES)));
    expect(undescribedRequired(hostSiteTools)).toEqual({});
  });

  /**
   * Agents in Vercel Sandbox — every Production agent — do not load the host
   * server. They load `mcp-site-management-client.ts`, a thin client with its
   * own copy of each tool's description and schema, so it is audited too.
   */
  test("site management, as the sandbox client lists it", () => {
    expect(names(sandboxSiteTools)).toEqual(sorted(Object.values(SITE_MANAGEMENT_TOOL_NAMES)));
    expect(undescribedRequired(sandboxSiteTools)).toEqual({});
    const setPageSource = sandboxSiteTools.find((tool) => tool.name === SITE_MANAGEMENT_TOOL_NAMES.setPageSource);
    expect(setPageSource?.description).toContain("page_path");
  });

  test("studio plan", async () => {
    const tools = await listMcpTools(createStudioPlanMcpServer());

    expect(names(tools)).toEqual(sorted(Object.values(STUDIO_PLAN_TOOL_NAMES)));
    expect(undescribedRequired(tools)).toEqual({});
    // active_form defaults to `subject`, so the model cannot infer what else it could be.
    const create = tools.find((tool) => tool.name === STUDIO_PLAN_TOOL_NAMES.create);
    expect(create?.inputSchema.properties?.active_form?.description ?? "").toMatch(/in progress/i);
  });

  /**
   * apps_tool_schema's `tool_slugs` carried no words at all, so a model that
   * had just found 10 tools asked for all of them against a cap of 5 (28.10).
   */
  test("apps", async () => {
    const server = createAppsMcpServer(
      {} as never,
      { currentMessageId: crypto.randomUUID() },
      {
        id: crypto.randomUUID(),
        task_id: crypto.randomUUID(),
      },
    );
    const tools = await listMcpTools(server.instance as McpServer);

    expect(names(tools)).toEqual(sorted(Object.values(APPS_TOOL_NAMES)));
    expect(undescribedRequired(tools)).toEqual({});
    const schema = tools.find((tool) => tool.name === APPS_TOOL_NAMES.schema);
    expect(schema?.inputSchema.properties?.tool_slugs?.description ?? "").toContain("at most 5 are fetched per call");
  });

  /**
   * The host registers one of these two surfaces per project; the sandbox
   * client registers the same `VIDEO_STUDIO_TOOL_INPUT_SCHEMAS`, so auditing
   * both host surfaces covers every listed video schema.
   */
  test("video studio, both surfaces", async () => {
    const server = new McpServer({ name: "required-tool-arguments-video", version: "1.0.0" });
    registerVideoStudioTools(server, {} as never);
    registerCanonicalVideoStudioTools(server, {} as never);
    const tools = await listMcpTools(server);

    expect(names(tools)).toEqual(
      sorted([...Object.values(VIDEO_STUDIO_TOOL_NAMES), CANONICAL_VIDEO_GENERATE_TOOL_NAME]),
    );
    expect(undescribedRequired(tools)).toEqual({});
  });
});

describe("site management: the sandbox client copy matches the host copy", () => {
  test("both copies list the same tools, descriptions and input schemas", () => {
    expect(names(sandboxSiteTools)).toEqual(names(hostSiteTools));
    expect(sandboxSiteTools).toEqual(hostSiteTools);
  });
});
