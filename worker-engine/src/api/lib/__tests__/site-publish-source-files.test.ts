import { expect, test } from "bun:test";
import {
  isSitePublishSourceUnavailableError,
  resolveSitePublishHomepageSource,
  resolveSitePublishSourceFiles,
  SitePublishSourceUnavailableError,
} from "../site-publish-source-files.ts";

const projectId = "00000000-0000-4000-8000-000000000001";
const staleRootId = "00000000-0000-4000-8000-000000000002";
const liveHomepageId = "00000000-0000-4000-8000-000000000003";

function file(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    project_id: projectId,
    kind: "generated_artifact",
    name: "index.html",
    mime_type: "text/html",
    storage_path: `projects/${projectId}/${id}.html`,
    size_bytes: 12,
    source_run_id: null,
    metadata: {},
    current_version_id: null,
    parent_folder_id: null,
    deleted_at: null,
    upload_status: "active",
    ...overrides,
  };
}

function homepage(overrides: Record<string, unknown> = {}) {
  return {
    path: "/",
    status: "ready",
    html_storage_path: `projects/${projectId}/${staleRootId}.html`,
    metadata: {},
    ...overrides,
  };
}

test("typed unavailable-source errors carry identity and reason without trusting message text", () => {
  const error = new SitePublishSourceUnavailableError(liveHomepageId, "no_storage_path");

  expect(error.fileId).toBe(liveHomepageId);
  expect(error.reason).toBe("no_storage_path");
  expect(error.message).toBe(
    "A page of this website uses a file that has no saved content. Choose a new file for that page, then publish again.",
  );
  // A broken page binding is the person's to fix: a 409 the UI shows, never a 500 the client retries.
  expect(error.statusCode).toBe(409);
  expect(error.code).toBe("SITE_PUBLISH_SOURCE_UNAVAILABLE");
  const onPage = error.onPage("/about");
  expect(onPage.fileId).toBe(liveHomepageId);
  expect(onPage.reason).toBe("no_storage_path");
  expect(onPage.message).toBe(
    "The page /about uses a file that has no saved content. Choose a new file for that page, then publish again.",
  );
  expect(isSitePublishSourceUnavailableError(error)).toBe(true);
  expect(isSitePublishSourceUnavailableError(error, liveHomepageId)).toBe(true);
  expect(isSitePublishSourceUnavailableError(error, staleRootId)).toBe(false);
  expect(isSitePublishSourceUnavailableError(new Error(`site publish source is unavailable: ${liveHomepageId}`))).toBe(
    false,
  );
});

test("tolerant batched resolution returns live rows and reports unavailable sources in one lookup", async () => {
  const missingId = "00000000-0000-4000-8000-000000000004";
  const noStorageId = "00000000-0000-4000-8000-000000000005";
  let queryCount = 0;
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      queryCount += 1;
      expect(sql).toContain("id = ANY($2::uuid[])");
      expect(params).toEqual([projectId, [liveHomepageId, missingId, noStorageId]]);
      return { rows: [file(liveHomepageId), file(noStorageId, { storage_path: null })] };
    },
  };

  const result = await resolveSitePublishSourceFiles(
    pool as never,
    projectId,
    [liveHomepageId, missingId, noStorageId],
    { tolerateUnavailable: true },
  );

  expect(queryCount).toBe(1);
  expect([...result.keys()]).toEqual([liveHomepageId]);
  expect(result.has(missingId)).toBe(false);
  expect(result.has(noStorageId)).toBe(false);
});

test("non-tolerant batched resolution still throws the typed source error", async () => {
  const pool = { query: async () => ({ rows: [] }) };

  await expect(resolveSitePublishSourceFiles(pool as never, projectId, [liveHomepageId])).rejects.toEqual(
    new SitePublishSourceUnavailableError(liveHomepageId, "unavailable"),
  );
});

test("configured live homepage source takes precedence over a stale legacy root", async () => {
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      expect(params).toEqual([projectId, [liveHomepageId]]);
      expect(sql).toContain("id = ANY($2::uuid[])");
      return { rows: [file(liveHomepageId)] };
    },
  };

  const resolved = await resolveSitePublishHomepageSource(pool as never, projectId, {
    rootFileId: staleRootId,
    homepagePath: "/",
    pages: [homepage({ metadata: { source_file_id: liveHomepageId } })],
  });

  expect(resolved.file.id).toBe(liveHomepageId);
  expect(resolved.mode).toBe("live");
});

test("an unavailable explicit homepage binding never falls back to the legacy root snapshot", async () => {
  let queryCount = 0;
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      queryCount += 1;
      expect(sql).toContain("id = ANY($2::uuid[])");
      expect(params).toEqual([projectId, [liveHomepageId]]);
      return { rows: [] };
    },
  };

  await expect(
    resolveSitePublishHomepageSource(pool as never, projectId, {
      rootFileId: staleRootId,
      homepagePath: "/",
      pages: [homepage({ metadata: { source_file_id: liveHomepageId } })],
    }),
  ).rejects.toThrow("The page / uses a file that was deleted. Choose a new file for that page, then publish again.");
  expect(queryCount).toBe(1);
});

test("multiple ready homepage bindings fail closed before any file lookup", async () => {
  const pool = {
    query: async () => {
      throw new Error("ambiguous homepage must not query project files");
    },
  };

  await expect(
    resolveSitePublishHomepageSource(pool as never, projectId, {
      rootFileId: staleRootId,
      homepagePath: "/",
      pages: [homepage(), homepage({ html_storage_path: "another.html" })],
    }),
  ).rejects.toThrow("site publish homepage is ambiguous: /");
});

test("legacy homepage snapshot is accepted only when it exactly matches the stale root binding", async () => {
  const stale = file(staleRootId, { deleted_at: "2026-08-31T00:00:00.000Z" });
  let lookup = 0;
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("id = ANY($2::uuid[])")) {
        lookup += 1;
        return lookup === 1 ? { rows: [stale] } : { rows: [] };
      }
      if (sql.includes("ANY($2::text[])")) return { rows: [] };
      if (sql.includes("id = $2") && sql.includes("deleted_at IS NOT NULL")) return { rows: [stale] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };

  const resolved = await resolveSitePublishHomepageSource(pool as never, projectId, {
    rootFileId: staleRootId,
    homepagePath: "/",
    pages: [homepage()],
  });

  expect(resolved.file.id).toBe(staleRootId);
  expect(resolved.file.storage_path).toBe(`projects/${projectId}/${staleRootId}.html`);
  expect(resolved.mode).toBe("configured_snapshot");
});

test("legacy homepage snapshot refuses a mismatched storage binding", async () => {
  const stale = file(staleRootId, { deleted_at: "2026-08-31T00:00:00.000Z" });
  let lookup = 0;
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("id = ANY($2::uuid[])")) {
        lookup += 1;
        return lookup === 1 ? { rows: [stale] } : { rows: [] };
      }
      if (sql.includes("ANY($2::text[])")) return { rows: [] };
      if (sql.includes("id = $2") && sql.includes("deleted_at IS NOT NULL")) return { rows: [stale] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };

  await expect(
    resolveSitePublishHomepageSource(pool as never, projectId, {
      rootFileId: staleRootId,
      homepagePath: "/",
      pages: [homepage({ html_storage_path: "projects/other/tampered.html" })],
    }),
  ).rejects.toThrow('The page / uses "index.html", which was deleted.');
});
