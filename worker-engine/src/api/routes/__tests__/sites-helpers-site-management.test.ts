import { expect, test } from "bun:test";
import { ValidationError } from "@/shared/errors.ts";
import { assertSiteHasNoActiveCustomDomain, listSitesForProject, upsertSitePageForAgent } from "../sites-helpers.ts";

const projectId = "00000000-0000-4000-8000-000000000001";
const fileId = "00000000-0000-4000-8000-000000000002";

test("listSitesForProject binds the requested project id", async () => {
  const calls: unknown[][] = [];
  const pool = {
    query: async (_sql: string, params: unknown[]) => {
      calls.push(params);
      return { rows: [] };
    },
  };
  await listSitesForProject(pool as never, projectId);
  expect(calls).toEqual([[projectId]]);
});

test("custom-domain guard refuses before a page write", async () => {
  const pool = { query: async () => ({ rows: [{ present: true }] }) };
  await expect(assertSiteHasNoActiveCustomDomain(pool as never, "site")).rejects.toBeInstanceOf(ValidationError);
});

test("agent page upsert scopes HTML file, preserves title when omitted, and scopes root update", async () => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes("FROM project_files")) {
      expect(params).toEqual([fileId, projectId]);
      return {
        rows: [
          {
            id: fileId,
            project_id: projectId,
            kind: "generated_artifact",
            name: "index.html",
            mime_type: "text/html",
            storage_path: "html",
            size_bytes: 1,
            source_run_id: null,
            metadata: {},
            current_version_id: null,
          },
        ],
      };
    }
    if (sql.includes("INSERT INTO site_pages"))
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
    if (sql.includes("SELECT id FROM sites") && sql.includes("FOR UPDATE")) return { rows: [{ id: "site" }] };
    if (sql.includes("SELECT EXISTS") && sql.includes("site_domains")) return { rows: [{ present: false }] };
    return { rows: [] };
  };
  const pool = {
    query,
    connect: async () => ({ query, release: () => undefined }),
  };
  await upsertSitePageForAgent(pool as never, { projectId, siteId: "site", fileId, path: "/" });
  const upsert = calls.find((call) => call.sql.includes("INSERT INTO site_pages"));
  expect(upsert?.params[8]).toBe(false);
  expect(calls.find((call) => call.sql.includes("UPDATE sites"))?.params).toEqual([fileId, "site", projectId]);
});

test("agent page upsert blocks an interleaved custom domain before page or root mutation", async () => {
  const calls: string[] = [];
  const query = async (sql: string) => {
    calls.push(sql);
    if (sql.includes("FROM project_files")) {
      return {
        rows: [
          {
            id: fileId,
            project_id: projectId,
            kind: "generated_artifact",
            name: "index.html",
            mime_type: "text/html",
            storage_path: "html",
            size_bytes: 1,
            source_run_id: null,
            metadata: {},
            current_version_id: null,
          },
        ],
      };
    }
    if (sql.includes("SELECT id FROM sites") && sql.includes("FOR UPDATE")) return { rows: [{ id: "site" }] };
    if (sql.includes("SELECT EXISTS") && sql.includes("site_domains")) return { rows: [{ present: true }] };
    return { rows: [] };
  };
  const pool = {
    query,
    connect: async () => ({ query, release: () => undefined }),
  };

  await expect(upsertSitePageForAgent(pool as never, { projectId, siteId: "site", fileId, path: "/" })).rejects.toThrow(
    "custom domain is active",
  );

  const lockIndex = calls.findIndex((sql) => sql.includes("SELECT id FROM sites") && sql.includes("FOR UPDATE"));
  const domainIndex = calls.findIndex((sql) => sql.includes("SELECT EXISTS") && sql.includes("site_domains"));
  expect(lockIndex).toBeGreaterThan(-1);
  expect(domainIndex).toBeGreaterThan(lockIndex);
  expect(calls.some((sql) => sql.includes("INSERT INTO site_pages"))).toBe(false);
  expect(calls.some((sql) => sql.includes("UPDATE sites SET root_file_id"))).toBe(false);
  expect(calls.at(-1)).toBe("ROLLBACK");
});

test("agent page upsert rejects non-HTML source before INSERT", async () => {
  const calls: string[] = [];
  const pool = {
    query: async (sql: string) => {
      calls.push(sql);
      return {
        rows: [
          {
            id: fileId,
            project_id: projectId,
            kind: "generated_artifact",
            name: "notes.txt",
            mime_type: "text/plain",
            storage_path: "text",
            size_bytes: 1,
            source_run_id: null,
            metadata: {},
            current_version_id: null,
          },
        ],
      };
    },
  };
  await expect(
    upsertSitePageForAgent(pool as never, { projectId, siteId: "site", fileId, path: "/" }),
  ).rejects.toBeInstanceOf(ValidationError);
  expect(calls.some((sql) => sql.includes("INSERT INTO site_pages"))).toBe(false);
});
