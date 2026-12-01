import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import pg from "pg";
import { z } from "zod/v4";
import {
  SITE_MANAGEMENT_ACCESS_VALUES,
  SITE_MANAGEMENT_TOOL_DESCRIPTIONS,
  SITE_MANAGEMENT_TOOL_NAMES,
} from "@/agent/capabilities/site-management-broker-contract.ts";
import { createSiteManagementService } from "@/agent/capabilities/site-management-tool.ts";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import { projectClaimedHostWorkspaceFile } from "@/agent/site-management-workspace-projector.ts";
import type { PgPool } from "@/db/pool.ts";
import { loadProjectFileSyncScope } from "@/project-files/agent-project-file-sync.ts";
import { WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("mcp-site-management");
const SITE_MANAGEMENT_FAILED = new WorkerError("Site management request failed", "SITE_MANAGEMENT_FAILED", 500);

let pool: PgPool | null = null;
function getPool(): PgPool {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required for site management tools");
  if (!pool) {
    pool = new pg.Pool({
      connectionString: url,
      max: 2,
      idleTimeoutMillis: 5_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  return pool;
}
export async function runSiteManagementTool(fn: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await fn()) }] };
  } catch (error) {
    const safeError =
      error instanceof WorkerError && error.statusCode >= 400 && error.statusCode < 500
        ? error
        : SITE_MANAGEMENT_FAILED;
    if (safeError === SITE_MANAGEMENT_FAILED) {
      log.error("host site management tool failed", {
        error_name: error instanceof Error ? error.name : typeof error,
        error_code: error instanceof WorkerError ? error.code : undefined,
      });
    }
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(safeError.toJSON()),
        },
      ],
      isError: true,
    };
  }
}
/**
 * Wire schemas for `set_page_source`, `set_site_access`, and `rename_site_link`.
 *
 * Agents in Vercel Sandbox load the copy in `mcp-site-management-client.ts`, not
 * this one. That copy stays a literal: the client is baked into the sandbox
 * snapshot, and the snapshot source lists in `.github/workflows/deploy-prod.yml`
 * and scripts/sandbox-snapshot-drift.sh name the client file, not this one.
 * A change that reaches those agents must therefore edit the client file itself.
 * `required-tool-arguments-described.test.ts` lists both servers and fails when
 * their tool listings differ.
 */
const SITE_MANAGEMENT_TOOL_INPUT_SCHEMAS = {
  setPageSource: {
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
  setAccess: {
    access: z
      .enum(SITE_MANAGEMENT_ACCESS_VALUES)
      .describe("Required. `project` = only project members can open the site; `public` = anyone with the link."),
  },
  renameLink: {
    slug: z
      .string()
      .min(3)
      .max(48)
      .describe(
        "Required. New link name (the first label of the free site address), such as `acme-launch`: lowercase letters, numbers, single hyphens.",
      ),
  },
} as const;

export function createSiteManagementMcpServer(
  options: {
    getPool?: () => PgPool;
    loadScope?: () => ReturnType<typeof loadProjectFileSyncScope>;
    projectWorkspaceFile?: (
      pool: PgPool,
      scope: Awaited<ReturnType<typeof loadProjectFileSyncScope>> & { projectId: string },
      path: string,
    ) => Promise<Uint8Array | void>;
  } = {},
) {
  const server = createStudioMcpServer({ name: "awesomic-site-management", version: "1.0.0" });
  const resolvePool = options.getPool ?? getPool;
  async function deps() {
    const scope = await (options.loadScope?.() ??
      loadProjectFileSyncScope(resolvePool(), {
        taskId: process.env.SOMIC_TASK_ID,
        sessionId: process.env.SOMIC_SESSION_ID ?? "",
        messageId: process.env.SOMIC_MESSAGE_ID ?? "",
      }));
    if (!scope.projectId) throw new Error("site management requires a project-scoped task");
    const scoped = { ...scope, projectId: scope.projectId };
    const projectWorkspaceFile = options.projectWorkspaceFile ?? projectClaimedHostWorkspaceFile;
    return {
      pool: resolvePool(),
      scope: scoped,
      projectWorkspaceFile: (path: string) => projectWorkspaceFile(resolvePool(), scoped, path),
    };
  }
  server.tool(SITE_MANAGEMENT_TOOL_NAMES.status, SITE_MANAGEMENT_TOOL_DESCRIPTIONS.status, {}, () =>
    runSiteManagementTool(async () => createSiteManagementService(await deps()).siteStatus()),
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
    (args) =>
      runSiteManagementTool(async () =>
        createSiteManagementService(await deps()).addOrUpdatePage({
          filePath: args.file_path,
          pagePath: args.page_path,
          title: args.title,
        }),
      ),
  );
  server.tool(
    SITE_MANAGEMENT_TOOL_NAMES.setPageSource,
    SITE_MANAGEMENT_TOOL_DESCRIPTIONS.setPageSource,
    SITE_MANAGEMENT_TOOL_INPUT_SCHEMAS.setPageSource,
    (args) =>
      runSiteManagementTool(async () =>
        createSiteManagementService(await deps()).setPageSource({ pagePath: args.page_path, filePath: args.file_path }),
      ),
  );
  server.tool(
    SITE_MANAGEMENT_TOOL_NAMES.publish,
    SITE_MANAGEMENT_TOOL_DESCRIPTIONS.publish,
    { publish_root: z.string().min(1).max(500).nullable().optional() },
    (args) =>
      runSiteManagementTool(async () =>
        createSiteManagementService(await deps()).publishSite(
          args.publish_root === undefined ? {} : { publishRoot: args.publish_root },
        ),
      ),
  );
  server.tool(
    SITE_MANAGEMENT_TOOL_NAMES.setAccess,
    SITE_MANAGEMENT_TOOL_DESCRIPTIONS.setAccess,
    SITE_MANAGEMENT_TOOL_INPUT_SCHEMAS.setAccess,
    (args) =>
      runSiteManagementTool(async () =>
        createSiteManagementService(await deps()).setSiteAccess({ access: args.access }),
      ),
  );
  server.tool(
    SITE_MANAGEMENT_TOOL_NAMES.renameLink,
    SITE_MANAGEMENT_TOOL_DESCRIPTIONS.renameLink,
    SITE_MANAGEMENT_TOOL_INPUT_SCHEMAS.renameLink,
    (args) =>
      runSiteManagementTool(async () => createSiteManagementService(await deps()).renameSiteLink({ slug: args.slug })),
  );
  return server;
}
const server = createSiteManagementMcpServer();
async function main() {
  await server.connect(new StdioServerTransport());
  console.error("MCP Site Management server started on stdio");
}
process.once("SIGTERM", () => {
  void pool?.end().finally(() => process.exit(0));
});
if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error("Failed to start MCP Site Management server:", error);
    process.exit(1);
  });
}

export { server as mcpSiteManagementServer };
