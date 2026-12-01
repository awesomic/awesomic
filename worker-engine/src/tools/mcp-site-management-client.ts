import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import {
  SITE_MANAGEMENT_ACCESS_VALUES,
  SITE_MANAGEMENT_TOOL_DESCRIPTIONS,
  SITE_MANAGEMENT_TOOL_NAMES,
} from "@/agent/capabilities/site-management-broker-contract.ts";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import { runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import { type BrokerCallEffect, brokerNoAnswerMessage, parseBrokerResponseBody } from "./broker-response.ts";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} missing - in-sandbox site management client spawn error`);
  return value;
}

const BROKER_URL = requireEnv("SITE_MANAGEMENT_BROKER_URL");
const BROKER_TOKEN = requireEnv("SITE_MANAGEMENT_BROKER_TOKEN");
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Site actions that only read. Named so a new action counts as one that
 * changes the site until it is listed here: its timeout then says it may still
 * be running instead of inviting a blind retry.
 */
const SITE_READ_ACTIONS: ReadonlySet<string> = new Set([SITE_MANAGEMENT_TOOL_NAMES.status]);

function siteCallEffect(action: string): BrokerCallEffect {
  if (SITE_READ_ACTIONS.has(action)) return { changesState: false };
  return {
    changesState: true,
    howToCheck:
      action === SITE_MANAGEMENT_TOOL_NAMES.publish
        ? `A publish can finish after this: call ${SITE_MANAGEMENT_TOOL_NAMES.status} before retrying.`
        : `Call ${SITE_MANAGEMENT_TOOL_NAMES.status} to see whether it took effect before retrying.`,
  };
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function text(body: unknown, isError = false): ToolResult {
  return {
    content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body) }],
    ...(isError ? { isError: true } : {}),
  };
}

export async function callSiteManagementBroker(action: string, payload: Record<string, unknown>): Promise<ToolResult> {
  try {
    const response = await fetch(BROKER_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${BROKER_TOKEN}`,
        ...runtimeProxySessionHeaders(process.env.SOMIC_SESSION_ID),
      },
      body: JSON.stringify({ action, ...payload }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const raw = await response.text();
    const body = parseBrokerResponseBody(response, raw);
    return text(body, !response.ok || Boolean(body && typeof body === "object" && "error" in body));
  } catch (error) {
    return text(
      {
        error: "site_management_broker_unavailable",
        message: brokerNoAnswerMessage(error, REQUEST_TIMEOUT_MS, siteCallEffect(action)),
      },
      true,
    );
  }
}

export function createSiteManagementClientServer() {
  const server = createStudioMcpServer({ name: "awesomic-site-management", version: "1.0.0" });
  server.tool(SITE_MANAGEMENT_TOOL_NAMES.status, SITE_MANAGEMENT_TOOL_DESCRIPTIONS.status, {}, () =>
    callSiteManagementBroker(SITE_MANAGEMENT_TOOL_NAMES.status, {}),
  );
  server.tool(
    SITE_MANAGEMENT_TOOL_NAMES.addOrUpdatePage,
    SITE_MANAGEMENT_TOOL_DESCRIPTIONS.addOrUpdatePage,
    {
      file_path: z
        .string()
        .min(1)
        .max(500)
        .describe("Required. Workspace-relative path of the generated HTML file to add or replace as a page."),
      page_path: z.string().min(1).max(200).optional(),
      title: z.string().min(1).max(160).optional(),
    },
    (args) => callSiteManagementBroker(SITE_MANAGEMENT_TOOL_NAMES.addOrUpdatePage, args),
  );
  server.tool(
    SITE_MANAGEMENT_TOOL_NAMES.setPageSource,
    SITE_MANAGEMENT_TOOL_DESCRIPTIONS.setPageSource,
    {
      page_path: z
        .string()
        .min(1)
        .max(200)
        .describe("Required. The site path of the page being changed, such as `/` or `/about`."),
      file_path: z
        .string()
        .min(1)
        .max(500)
        .describe("Required. Workspace-relative path of the generated HTML file to serve at page_path."),
    },
    (args) => callSiteManagementBroker(SITE_MANAGEMENT_TOOL_NAMES.setPageSource, args),
  );
  server.tool(
    SITE_MANAGEMENT_TOOL_NAMES.publish,
    SITE_MANAGEMENT_TOOL_DESCRIPTIONS.publish,
    { publish_root: z.string().min(1).max(500).nullable().optional() },
    (args) =>
      callSiteManagementBroker(
        SITE_MANAGEMENT_TOOL_NAMES.publish,
        args.publish_root === undefined ? {} : { publish_root: args.publish_root },
      ),
  );
  server.tool(
    SITE_MANAGEMENT_TOOL_NAMES.setAccess,
    SITE_MANAGEMENT_TOOL_DESCRIPTIONS.setAccess,
    {
      access: z
        .enum(SITE_MANAGEMENT_ACCESS_VALUES)
        .describe("Required. `project` = only project members can open the site; `public` = anyone with the link."),
    },
    (args) => callSiteManagementBroker(SITE_MANAGEMENT_TOOL_NAMES.setAccess, args),
  );
  server.tool(
    SITE_MANAGEMENT_TOOL_NAMES.renameLink,
    SITE_MANAGEMENT_TOOL_DESCRIPTIONS.renameLink,
    {
      slug: z
        .string()
        .min(3)
        .max(48)
        .describe(
          "Required. New link name (the first label of the free site address), such as `acme-launch`: lowercase letters, numbers, single hyphens.",
        ),
    },
    (args) => callSiteManagementBroker(SITE_MANAGEMENT_TOOL_NAMES.renameLink, args),
  );
  return server;
}

if (import.meta.main) {
  createSiteManagementClientServer()
    .connect(new StdioServerTransport())
    .catch((error: unknown) => {
      console.error("Failed to start MCP Site Management client:", error);
      process.exit(1);
    });
}
