import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WorkerError } from "@/shared/errors.ts";
import { createSiteManagementMcpServer } from "../../mcp-site-management.ts";

const projectId = "00000000-0000-4000-8000-000000000001";
const projectRole = process.env.SITE_MANAGEMENT_TEST_PROJECT_ROLE ?? "editor";
const pool = {
  query: async (sql: string) => {
    if (sql.includes("FROM projects")) {
      return {
        rows: [
          {
            team_id: "trusted-team",
            status: "active",
            visibility: "team",
            default_access: "edit",
            created_by: "project-owner",
          },
        ],
      };
    }
    if (sql.includes("FROM project_collaborators"))
      return { rows: projectRole === "revoked" ? [] : [{ role: projectRole }] };
    if (sql.includes("FROM sites s")) {
      return {
        rows: [
          {
            id: "site",
            project_id: projectId,
            root_file_id: "00000000-0000-4000-8000-000000000003",
            name: "Site",
            slug: "site",
            description: null,
            status: "published",
            homepage_path: "/",
            search_indexing: true,
            active_publish_id: "publish",
            created_by: "trusted-user",
            created_at: "now",
            updated_at: "now",
            default_hostname: "site.studio.example.test",
            primary_domain: "site.studio.example.test",
            page_count: 1,
            domain_count: 1,
            last_published_at: "now",
          },
        ],
      };
    }
    if (sql.includes("FROM site_pages")) {
      return {
        rows: [
          {
            id: "page",
            site_id: "site",
            slug: "index",
            path: "/",
            title: "Home",
            source_run_id: null,
            source_phase: null,
            html_storage_path: "html",
            status: "ready",
            sort_order: 0,
            metadata: {},
            created_at: "now",
            updated_at: "now",
          },
        ],
      };
    }
    if (sql.includes("SELECT EXISTS")) return { rows: [{ present: false }] };
    if (sql.includes("FROM project_files"))
      return {
        rows: [
          {
            id: "00000000-0000-4000-8000-000000000003",
            project_id: projectId,
            kind: "generated_artifact",
            name: "not-html.txt",
            mime_type: "text/plain",
            storage_path: "text",
            size_bytes: 1,
            source_run_id: null,
            metadata: {},
            current_version_id: null,
          },
        ],
      };
    return { rows: [] };
  },
};
const server = createSiteManagementMcpServer({
  getPool: () => pool as never,
  projectWorkspaceFile: async (_pool, _scope, path) => {
    if (path === "throw-plain.html") throw new Error("secret-db-host.internal password=hunter2");
    if (path === "throw-worker-500.html") {
      throw new WorkerError("s3cr3t storage path /private/site", "INTERNAL_STORAGE_FAILURE", 503);
    }
    if (path === "throw-worker-300.html") {
      throw new WorkerError("redirect-secret.internal token=s3cr3t", "INTERNAL_REDIRECT_FAILURE", 302);
    }
  },
  loadScope: async () => ({
    taskId: "trusted-task",
    sessionId: "trusted-session",
    teamId: "trusted-team",
    projectId,
    actorUserId: "trusted-user",
    actorUserRole: "user",
    actorTeamRole: projectRole === "revoked" ? null : "member",
  }),
});
await server.connect(new StdioServerTransport());
