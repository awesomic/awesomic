import { describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ValidationError } from "@/shared/errors.ts";
import { isDbReachable } from "../../__tests__/setup.ts";
import { errorToResponse } from "../middleware/error-handler.ts";

// Mock playwright-dependent module before importing gallery
mock.module("@/tools/page-screenshot.ts", () => ({
  capturePageScreenshot: async () => null,
}));

const {
  readBodyField,
  hasBodyField,
  createGalleryHandlers,
  cloneGallerySession,
  cloneGalleryFrozenPublish,
  validateCloneGalleryBody,
} = await import("./gallery.ts");
const { needsThumbnail, frozenCopyRenderTarget } = await import("./gallery-thumbnail.ts");
const { parseAgentPreviewUrl, resolvePreviewSource } = await import("@/api/lib/gallery-preview-source.ts");
const { mapManagedItemRow, mapPublicItemRow } = await import("@/api/lib/gallery-public-item-query.ts");
const { extractTaskIdFromUrl, extractShowcaseIdFromUrl } = await import("@/api/lib/gallery-run-authority.ts");
const { parseGalleryUploadUrl, GALLERY_IMAGE_UPLOAD_MAX_BYTES, GALLERY_VIDEO_UPLOAD_MAX_BYTES } = await import(
  "./gallery-upload.ts"
);

describe("gallery uploaded-media URL boundary", () => {
  const itemId = "11111111-1111-4111-8111-111111111111";
  const mediaId = "22222222-2222-4222-8222-222222222222";

  test("accepts only the item-bound canonical media path", () => {
    expect(parseGalleryUploadUrl(`/trends/${itemId}/uploads/${mediaId}.mp4`)).toEqual({
      itemId,
      mediaId,
      ext: "mp4",
      mime: "video/mp4",
      kind: "video",
    });
    expect(parseGalleryUploadUrl(`/trends/${itemId}/uploads/${mediaId}.txt`)).toBeNull();
    expect(parseGalleryUploadUrl(`/trends/uploads/${itemId}.mp4`)).toBeNull();
  });

  test("the public card exposes only server-derived asset fields", () => {
    const row = mapPublicItemRow({
      id: itemId,
      title: "Demo",
      category: "landing-page",
      submitted_url: `/trends/${itemId}/uploads/${mediaId}.webp`,
      thumbnail_url: `/trends/${itemId}/uploads/${mediaId}.webp`,
    });
    expect(row.asset_url).toBe(`/api/trends/${itemId}/uploads/${mediaId}.webp`);
    expect(row.asset_kind).toBe("image");
    expect(GALLERY_IMAGE_UPLOAD_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(GALLERY_VIDEO_UPLOAD_MAX_BYTES).toBe(100 * 1024 * 1024);
  });
});

describe("validateCloneGalleryBody", () => {
  const projectId = "11111111-1111-4111-8111-111111111111";

  test("accepts the snake_case wire field", () => {
    expect(validateCloneGalleryBody({ project_id: projectId })).toEqual({ projectId });
  });

  test("accepts camelCase for direct internal callers", () => {
    expect(validateCloneGalleryBody({ projectId })).toEqual({ projectId });
  });

  test("rejects a missing or malformed project id", () => {
    expect(() => validateCloneGalleryBody({})).toThrow("project_id must be a valid UUID");
    expect(() => validateCloneGalleryBody({ project_id: "not-a-project" })).toThrow("project_id must be a valid UUID");
  });
});

describe("readBodyField / hasBodyField (snake_case wire vs camelCase)", () => {
  test("reads the snake_case key the UI actually sends after camelToSnake", () => {
    expect(readBodyField({ submitted_url: "https://x/tasks/1" }, "submitted_url", "submittedUrl")).toBe(
      "https://x/tasks/1",
    );
  });

  test("falls back to camelCase when only that key is present", () => {
    expect(readBodyField({ submittedUrl: "https://x/tasks/1" }, "submitted_url", "submittedUrl")).toBe(
      "https://x/tasks/1",
    );
  });

  test("returns undefined when neither key is present", () => {
    expect(readBodyField({ title: "x" }, "submitted_url", "submittedUrl")).toBeUndefined();
  });

  test("hasBodyField detects either casing", () => {
    expect(hasBodyField({ is_published: false }, "is_published", "isPublished")).toBe(true);
    expect(hasBodyField({ isPublished: false }, "is_published", "isPublished")).toBe(true);
    expect(hasBodyField({ other: 1 }, "is_published", "isPublished")).toBe(false);
  });
});

describe("needsThumbnail", () => {
  test("true when no thumbnail but a run is resolved", () => {
    expect(needsThumbnail({ thumbnailUrl: null, runId: "run-1", submittedUrl: null })).toBe(true);
  });

  test("true when no thumbnail but a submitted URL exists", () => {
    expect(needsThumbnail({ thumbnailUrl: null, runId: null, submittedUrl: "https://x/tasks/1" })).toBe(true);
  });

  test("false when a thumbnail already exists", () => {
    expect(needsThumbnail({ thumbnailUrl: "/artifacts/gallery/1.jpg", runId: "run-1", submittedUrl: null })).toBe(
      false,
    );
  });

  test("false when there is no previewable source", () => {
    expect(needsThumbnail({ thumbnailUrl: null, runId: null, submittedUrl: null })).toBe(false);
  });

  test("treats an empty-string thumbnail as missing", () => {
    expect(needsThumbnail({ thumbnailUrl: "", runId: null, submittedUrl: "https://x/tasks/1" })).toBe(true);
  });
});

describe("extractTaskIdFromUrl", () => {
  test("extracts UUID from valid /tasks/ URL", () => {
    expect(extractTaskIdFromUrl("https://studio.example.test/tasks/a1b2c3d4-e5f6-7890-abcd-ef1234567890")).toBe(
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    );
  });

  test("returns null for /showcase/ URL", () => {
    expect(
      extractTaskIdFromUrl("https://studio.example.test/showcase/a1b2c3d4-e5f6-7890-abcd-ef1234567890"),
    ).toBeNull();
  });

  test("returns null for invalid URL", () => {
    expect(extractTaskIdFromUrl("not-a-url")).toBeNull();
  });

  test("returns null for URL without UUID path", () => {
    expect(extractTaskIdFromUrl("https://studio.example.test/tasks/")).toBeNull();
  });
});

describe("parseAgentPreviewUrl (v2 share-link → sessionId + file)", () => {
  test("parses an absolute /share/agent/{id}/preview?file=… link", () => {
    expect(
      parseAgentPreviewUrl(
        "https://studio.example.test/share/agent/73e415f3-1111-2222-3333-444455556666/preview?file=index.html",
      ),
    ).toEqual({ sessionId: "73e415f3-1111-2222-3333-444455556666", file: "index.html" });
  });

  test("parses a relative share-link", () => {
    expect(parseAgentPreviewUrl("/share/agent/abc/preview?file=sub/page.html")).toEqual({
      sessionId: "abc",
      file: "sub/page.html",
    });
  });

  test("returns null for a legacy /tasks/ URL", () => {
    expect(parseAgentPreviewUrl("https://studio.example.test/tasks/a1b2c3d4-e5f6-7890-abcd-ef1234567890")).toBeNull();
  });

  test("returns null when the file query param is missing", () => {
    expect(parseAgentPreviewUrl("https://studio.example.test/share/agent/abc/preview")).toBeNull();
  });

  test("returns null for empty/invalid input", () => {
    expect(parseAgentPreviewUrl("")).toBeNull();
    expect(parseAgentPreviewUrl(null)).toBeNull();
    expect(parseAgentPreviewUrl(undefined)).toBeNull();
  });
});

describe("resolvePreviewSource (unified boundary descriptor)", () => {
  test("share-link item → session source", () => {
    expect(
      resolvePreviewSource({
        runId: null,
        submittedUrl: "https://studio.example.test/share/agent/sess-1/preview?file=index.html",
      }),
    ).toEqual({ kind: "session", sessionId: "sess-1", file: "index.html" });
  });

  test("legacy item with run_id → run source", () => {
    expect(resolvePreviewSource({ runId: "run-1", submittedUrl: "https://x/tasks/1" })).toEqual({
      kind: "run",
      runId: "run-1",
    });
  });

  test("share-link takes precedence even if a run_id is somehow present", () => {
    expect(
      resolvePreviewSource({ runId: "run-1", submittedUrl: "/share/agent/sess-2/preview?file=index.html" }),
    ).toEqual({ kind: "session", sessionId: "sess-2", file: "index.html" });
  });

  test("title-only item (no run, no parseable url) → null", () => {
    expect(resolvePreviewSource({ runId: null, submittedUrl: null })).toBeNull();
    expect(resolvePreviewSource({ runId: null, submittedUrl: "https://external.example/page" })).toBeNull();
  });
});

describe("frozenCopyRenderTarget (local loopback render of the frozen copy, never the live page)", () => {
  test("builds a localhost frozen-copy URL scoped to that one copy", () => {
    const prev = process.env.PORT;
    process.env.PORT = "3199";
    const digest = "c".repeat(64);
    try {
      expect(frozenCopyRenderTarget("item-1", digest, "pages/my page.html")).toEqual({
        url: `http://localhost:3199/artifacts/gallery/item-1/bundles/${digest}/content/pages/my%20page.html`,
        allowedInternalPrefix: `http://localhost:3199/artifacts/gallery/item-1/bundles/${digest}/content/`,
      });
    } finally {
      if (prev === undefined) delete process.env.PORT;
      else process.env.PORT = prev;
    }
  });
});

describe("handleListPublished category catalog", () => {
  test("returns the complete unfiltered taxonomy while server-filtering a category page", async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        queries.push({ sql, values });
        if (sql.includes("FROM gallery_categories")) {
          return {
            rows: [
              { slug: "landing-page", label: "Landing page", published: false },
              { slug: "emails", label: "Emails", published: false },
              { slug: "pitch-decks", label: "Pitch decks", published: true },
            ],
          };
        }
        if (sql.includes("AS total")) return { rows: [{ total: 1 }] };
        return {
          rows: [
            {
              id: "pitch-51",
              title: "Pitch after page one",
              category: "pitch-decks",
              thumbnail_url: "/thumb.jpg",
              access_type: "free",
              sort_order: 51,
              submitted_url: null,
              prompt: null,
              run_id: "run-51",
              created_at: "2026-08-11T00:00:00Z",
            },
          ],
        };
      },
    } as never;
    const handlers = createGalleryHandlers(pool, null, "/tmp/unused-gallery-publish-root");

    const response = await handlers.handleListPublished(
      new Request("http://localhost/trends?category=pitch-decks&limit=50"),
    );
    const body = (await response.json()) as {
      items: Array<{ id: string }>;
      total: number;
      categories: string[];
      categoryOptions: unknown[];
    };

    expect(body.items.map((item) => item.id)).toEqual(["pitch-51"]);
    expect(body.total).toBe(1);
    expect(body.categories).toEqual(["landing-page", "emails", "pitch-decks"]);
    expect(body.categoryOptions).toEqual([
      { slug: "landing-page", label: "Landing page", published: false },
      { slug: "emails", label: "Emails", published: false },
      { slug: "pitch-decks", label: "Pitch decks", published: true },
    ]);
    expect(queries[0]?.values).toEqual(["pitch-decks", null, 50, 0]);
    expect(queries[0]?.sql).toContain("WHERE (gi.is_published = TRUE AND gi.status = 'approved'");
    expect(queries[0]?.sql).toContain("active_cover.gallery_item_id = gi.id");
    expect(queries[0]?.sql).toContain("JOIN gallery_cover_renders active_cover");
    expect(queries[0]?.sql).toContain("active_cover.source_publish_id = gi.active_publish_id");
    expect(queries[0]?.sql).toContain("active_cover.generation >= 1");
    // The anonymous viewer (NULL) matches no creator block.
    expect(queries[1]?.values).toEqual(["pitch-decks", null]);
    expect(queries[1]?.sql).toContain("public_cover.generation >= 1");
    expect(queries[2]?.sql).toContain("FROM gallery_categories");
    expect(queries[2]?.sql).toContain("public_cover.source_publish_id = gallery_items.active_publish_id");
    expect(queries[2]?.values).toBeUndefined();
    expect(queries.some(({ sql }) => sql.includes("gallery_cover_admission_jobs"))).toBe(false);
  });
});

describe("handleListPublished search and tag filter", () => {
  async function listWith(query: string) {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        queries.push({ sql, values });
        if (sql.includes("FROM gallery_categories")) return { rows: [] };
        if (sql.includes("AS total")) return { rows: [{ total: 73 }] };
        return { rows: [] };
      },
    } as never;
    const handlers = createGalleryHandlers(pool, null, "/tmp/unused-gallery-publish-root");
    const response = await handlers.handleListPublished(new Request(`http://localhost/trends?${query}`));
    const body = (await response.json()) as { total: number; items: unknown[] };
    const list = queries.find(({ sql }) => sql.includes("ORDER BY"));
    const count = queries.find(({ sql }) => sql.includes("AS total"));
    if (!list || !count) throw new Error("list and count queries expected");
    return { response, body, list, count };
  }

  const WHERE_TAIL = /AND \(gi\.thumbnail_url[\s\S]*?\)\)(.*?)\s*(ORDER BY|$)/s;

  test("list and count share one filter clause and values, so the total is truthful", async () => {
    const { body, list, count } = await listWith("category=apps&q=50%25_off&tag=SaaS&limit=24&offset=48");
    const listClause = list.sql.match(WHERE_TAIL)?.[1];
    const countClause = count.sql.match(WHERE_TAIL)?.[1];
    expect(listClause).toContain("gi.tags ? $3");
    expect(countClause).toBe(listClause);
    expect(count.values).toEqual(["apps", "%50\\%\\_off%", "saas", null]);
    expect(list.values).toEqual([...(count.values ?? []), 24, 48]);
    expect(list.sql).toContain("LIMIT $5 OFFSET $6");
    expect(body.total).toBe(73);
  });

  test("search never reads the creator name", async () => {
    const { count } = await listWith("q=maker");
    expect(count.sql).not.toContain("su.name ILIKE");
    expect(count.sql).not.toMatch(/name ILIKE/);
  });

  test("a negative offset and oversized limit clamp instead of failing", async () => {
    const { response, list } = await listWith("offset=-1&limit=1000");
    expect(response.status).toBe(200);
    expect(list.values).toEqual([null, 100, 0]);
  });

  test("an unknown sort falls back to newest", async () => {
    const { list } = await listWith("sort=bogus");
    expect(list.sql).toContain("ORDER BY gi.created_at DESC, gi.id DESC");
  });
});

describe("handleGetPublished ready-cover gate", () => {
  test("uses the same source-bound ready-cover predicate as list, showcase, and copy intent", async () => {
    let query = "";
    const pool = {
      query: async (sql: string) => {
        query = sql;
        return { rows: [] };
      },
    } as never;
    const handlers = createGalleryHandlers(pool);

    await expect(handlers.handleGetPublished(new Request("http://localhost/trends/item-1"), "item-1")).rejects.toThrow(
      "Gallery item not found",
    );

    expect(query).toContain("JOIN gallery_cover_renders active_cover");
    expect(query).toContain("active_cover.source_publish_id = gi.active_publish_id");
    expect(query).toContain("active_cover.generation >= 1");
  });
});

describe("handleSubmitGeneration — share links are submitted by their owner and copied privately", () => {
  const ctx = {
    userId: "u1",
    email: "u@x",
    name: "U",
    userRole: "user",
    sessionToken: "",
    teamId: null,
    teamName: null,
    teamRole: null,
  } as never;

  function submitReq(body: Record<string, unknown>): Request {
    return new Request("http://localhost/trends/submit", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });
  }

  const shareUrl = "https://studio.example.test/share/agent/sess-1/preview?file=index.html";

  test("an admin cannot submit someone else's share link", async () => {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM agent_sessions")) return { rows: [{ created_by: "owner-1" }] };
        return { rows: [] };
      },
    } as never;
    let read = false;
    const agentCwd = {
      // The real share-manager gate admits platform admins; the chat-owner check must still refuse.
      assertFileShareManager: async () => {},
      read: async () => {
        read = true;
        return new Response("<h1>hi</h1>");
      },
    } as never;
    const handlers = createGalleryHandlers(pool, agentCwd);
    const adminCtx = {
      userId: "admin-1",
      email: "admin@x",
      name: "Admin",
      userRole: "admin",
      sessionToken: "",
      teamId: null,
      teamName: null,
      teamRole: null,
    } as never;

    await expect(handlers.handleSubmitGeneration(submitReq({ url: shareUrl, title: "X" }), adminCtx)).rejects.toThrow(
      "Only the chat owner can submit this page",
    );
    expect(read).toBe(false);
    expect(queries.some((q) => q.includes("INSERT INTO gallery_items"))).toBe(false);
  });

  test("a malformed share link is a validation error, not a database error", async () => {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        return { rows: [] };
      },
    } as never;
    const agentCwd = {
      assertFileShareManager: async (sessionId: string) => {
        if (!/^[0-9a-f-]{36}$/i.test(sessionId)) throw new ValidationError("session_id must be a valid UUID");
      },
    } as never;
    const handlers = createGalleryHandlers(pool, agentCwd);
    const malformed = "https://studio.example.test/share/agent/not-a-uuid/preview?file=index.html";

    await expect(handlers.handleSubmitGeneration(submitReq({ url: malformed, title: "X" }), ctx)).rejects.toThrow(
      "session_id must be a valid UUID",
    );
    expect(queries.some((q) => q.includes("FROM agent_sessions"))).toBe(false);
  });

  test("a showcase URL resubmits only the caller's own trend", async () => {
    const showcaseUrl = "https://studio.example.test/showcase/11111111-1111-4111-8111-111111111111";
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        queries.push({ sql, values });
        return { rows: [] };
      },
    } as never;
    const handlers = createGalleryHandlers(pool, { assertFileShareManager: async () => {} } as never);

    let caught: { code?: string; fields?: Record<string, string> } | null = null;
    try {
      await handlers.handleSubmitGeneration(submitReq({ url: showcaseUrl, title: "X" }), ctx);
    } catch (err) {
      caught = err as { code?: string; fields?: Record<string, string> };
    }
    expect(caught?.code).toBe("VALIDATION_ERROR");
    expect(caught?.fields?.url).toBe("not_owner");
    const lookup = queries.find(({ sql }) => sql.includes("FROM gallery_items WHERE id = $1"));
    expect(lookup?.sql).toContain("submitted_by = $2");
    expect(lookup?.values).toEqual(["11111111-1111-4111-8111-111111111111", "u1"]);
    expect(queries.some(({ sql }) => sql.includes("INSERT INTO gallery_items"))).toBe(false);
  });

  test("the owner's private page is submitted and frozen as the owner, never as an anonymous reader", async () => {
    const itemId = "11111111-1111-1111-1111-111111111111";
    const inserted = {
      id: itemId,
      title: "X",
      category: "landing-page",
      submitted_url: shareUrl,
      status: "pending",
      created_at: new Date().toISOString(),
      run_id: null,
    };
    const queries: string[] = [];
    let galleryInsertValues: unknown[] | undefined;
    let publishSeq = 0;
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        queries.push(sql);
        if (sql.includes("FROM agent_sessions")) return { rows: [{ created_by: "u1" }] };
        if (sql.includes("INSERT INTO gallery_items")) {
          galleryInsertValues = values;
          return { rows: [inserted] };
        }
        if (sql.includes("INSERT INTO gallery_publishes")) {
          publishSeq += 1;
          return { rows: [{ id: `22222222-2222-2222-2222-22222222222${publishSeq}` }] };
        }
        if (sql.includes("SELECT gallery_item_id FROM gallery_publishes")) {
          return { rows: [{ gallery_item_id: itemId }] };
        }
        if (sql.includes("FROM gallery_categories")) return { rows: [{ slug: "landing-page" }, { slug: "emails" }] };
        return { rows: [] };
      },
    } as never;
    const readers = new Set<string>();
    const agentCwd = {
      assertFileShareManager: async () => {},
      read: async (_req: Request, _sessionId: string, relPath: string, reader: { userId: string }) => {
        readers.add(reader.userId);
        return relPath === "index.html"
          ? new Response("<h1>hi</h1>", { status: 200 })
          : new Response(null, { status: 404 });
      },
    } as never;
    const publishRoot = await mkdtemp(join(tmpdir(), "gallery-test-publish-"));
    try {
      const handlers = createGalleryHandlers(pool, agentCwd, publishRoot);

      const res = await handlers.handleSubmitGeneration(
        submitReq({ url: shareUrl, title: "X", category: "emails" }),
        ctx,
      );
      expect(res.status).toBe(201);
      const json = (await res.json()) as { item: { id: string } };
      expect(json.item.id).toBe(itemId);
      // The freeze actually ran (not just silently swallowed by the crash guard).
      expect(queries.some((q) => q.includes("INSERT INTO gallery_publishes"))).toBe(true);
      expect(queries.some((q) => q.includes("status = 'ready'"))).toBe(true);
      expect(galleryInsertValues?.[1]).toBe("emails");
      // Every read of the page — preflight and freeze — was the owner's own.
      expect([...readers]).toEqual(["u1"]);
    } finally {
      await rm(publishRoot, { recursive: true, force: true });
    }
  });

  test("rejects a category the catalog does not list before creating any row", async () => {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM agent_sessions")) return { rows: [{ created_by: "u1" }] };
        if (sql.includes("FROM gallery_categories")) return { rows: [{ slug: "landing-page" }, { slug: "emails" }] };
        return { rows: [] };
      },
    } as never;
    const agentCwd = {
      assertFileShareManager: async () => {},
      read: async (_req: Request, _sessionId: string, relPath: string) =>
        relPath === "index.html" ? new Response("<h1>hi</h1>", { status: 200 }) : new Response(null, { status: 404 }),
    } as never;
    const handlers = createGalleryHandlers(pool, agentCwd, "/tmp/unused-gallery-publish-root");

    let caught: { code?: string; fields?: Record<string, string> } | null = null;
    try {
      await handlers.handleSubmitGeneration(submitReq({ url: shareUrl, title: "X", category: "no-such-kind" }), ctx);
    } catch (err) {
      caught = err as { code?: string; fields?: Record<string, string> };
    }
    expect(caught?.code).toBe("VALIDATION_ERROR");
    expect(caught?.fields?.category).toBe("unknown");
    expect(queries.some((q) => q.includes("INSERT INTO gallery_items"))).toBe(false);
  });

  test("rejects a submission whose page references a file:// path before creating any row", async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM agent_sessions")) return { rows: [{ created_by: "u1" }] };
        throw new Error("no DB write should happen for a rejected preflight");
      },
    } as never;
    const agentCwd = {
      assertFileShareManager: async () => {},
      read: async (_req: Request, _sessionId: string, relPath: string) =>
        relPath === "index.html"
          ? new Response('<img src="file:///etc/passwd">', { status: 200 })
          : new Response(null, { status: 404 }),
    } as never;
    const handlers = createGalleryHandlers(pool, agentCwd, "/tmp/unused-gallery-publish-root");

    let caught: { code?: string; fields?: Record<string, string> } | null = null;
    try {
      await handlers.handleSubmitGeneration(submitReq({ url: shareUrl, title: "X" }), ctx);
    } catch (err) {
      caught = err as { code?: string; fields?: Record<string, string> };
    }
    expect(caught?.code).toBe("VALIDATION_ERROR");
    expect(caught?.fields?.["file:///etc/passwd"]).toContain("GALLERY_PREFLIGHT_REJECTED_SCHEME");
  });

  test("rejects a manifest-invalid asset path before creating any gallery row", async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM agent_sessions")) return { rows: [{ created_by: "u1" }] };
        throw new Error("no DB write should happen for a rejected manifest path");
      },
    } as never;
    const agentCwd = {
      assertFileShareManager: async () => {},
      read: async (_req: Request, _sessionId: string, relPath: string) => {
        if (relPath === "index.html") return new Response('<img src="images/hero*.png">', { status: 200 });
        if (relPath === "images/hero*.png") return new Response("png", { status: 200 });
        return new Response(null, { status: 404 });
      },
    } as never;
    const handlers = createGalleryHandlers(pool, agentCwd, "/tmp/unused-gallery-publish-root");

    let caught: { code?: string; fields?: Record<string, string> } | null = null;
    try {
      await handlers.handleSubmitGeneration(submitReq({ url: shareUrl, title: "X" }), ctx);
    } catch (err) {
      caught = err as { code?: string; fields?: Record<string, string> };
    }

    expect(caught?.code).toBe("VALIDATION_ERROR");
    expect(caught?.fields?.["images/hero*.png"]).toContain("GALLERY_PREFLIGHT_NON_CANONICAL_PATH");
  });

  test("sends the per-reference reasons over the wire, not just the generic message", async () => {
    const pool = {
      query: async (sql: string) =>
        sql.includes("FROM agent_sessions") ? { rows: [{ created_by: "u1" }] } : { rows: [] },
    } as never;
    const agentCwd = {
      assertFileShareManager: async () => {},
      read: async (_req: Request, _sessionId: string, relPath: string) =>
        relPath === "index.html"
          ? new Response('<script src="/assets/x.js"></script><img src="file:///a.png">', { status: 200 })
          : new Response(null, { status: 404 }),
    } as never;
    const handlers = createGalleryHandlers(pool, agentCwd, "/tmp/unused-gallery-publish-root");

    let caught: unknown;
    try {
      await handlers.handleSubmitGeneration(submitReq({ url: shareUrl, title: "X" }), ctx);
    } catch (err) {
      caught = err;
    }
    const res = errorToResponse(caught);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; code: string; message: string; rejections: unknown[] };
    expect(body.error).toBe("ValidationError");
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(body.message).toBe("This page can't be frozen into a showcase yet");
    expect(body.rejections).toEqual(
      expect.arrayContaining([
        { code: "GALLERY_PREFLIGHT_ROOT_ABSOLUTE", ref: "/assets/x.js", referenced_from: "index.html" },
        {
          code: "GALLERY_PREFLIGHT_REJECTED_SCHEME",
          ref: "file:///a.png",
          referenced_from: "index.html",
          scheme: "file",
        },
      ]),
    );
  });
});

describe("owner submission cabinet", () => {
  const owner = { userId: "owner-1", userRole: "user" } as never;
  const row = {
    id: "item-1",
    title: "Email launch",
    category: "emails",
    submitted_url: "https://studio.example.test/tasks/item-1",
    submitted_by: "owner-1",
    status: "pending",
    is_published: false,
    created_at: new Date().toISOString(),
  };

  function ownerUpdatePool(
    query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>,
    current: { submitted_url: string | null; category: string } | null = row,
  ) {
    const runQuery = async (sql: string, values?: unknown[]) => {
      if (sql.includes("SELECT id FROM users")) return { rows: [{ id: "owner-1" }] };
      if (sql.includes("SELECT submitted_url, title, category")) return { rows: current ? [current] : [] };
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      return query(sql, values);
    };
    return {
      query: runQuery,
      connect: async () => ({ query: runQuery, release: () => {} }),
    } as never;
  }

  test("lists only the authenticated owner's submissions", async () => {
    const pool = {
      query: async (sql: string) => (sql.includes("FROM gallery_items") ? { rows: [row] } : { rows: [] }),
    } as never;
    const handlers = createGalleryHandlers(pool);
    const response = await handlers.handleListMySubmissions(new Request("http://localhost/me/submissions"), owner);
    expect(response.status).toBe(200);
    expect((await response.json()).items).toHaveLength(1);
  });

  function withdrawPool(current: { is_published: boolean; thumbnail_url?: string | null } | null) {
    const queries: string[] = [];
    const runQuery = async (sql: string) => {
      queries.push(sql);
      if (sql.includes("SELECT id FROM users")) return { rows: [{ id: "owner-1" }] };
      if (sql.includes("SELECT submitted_url, thumbnail_url, motion_url, is_published")) {
        return { rows: current ? [{ submitted_url: row.submitted_url, motion_url: null, ...current }] : [] };
      }
      return { rows: [] };
    };
    return {
      queries,
      pool: { query: runQuery, connect: async () => ({ query: runQuery, release: () => {} }) } as never,
    };
  }

  test("shows an owner their own unpublished submission and nobody else's", async () => {
    const seen: unknown[][] = [];
    const pool = {
      query: async (_sql: string, values: unknown[]) => {
        seen.push(values);
        return { rows: values[0] === "item-1" ? [row] : [] };
      },
    } as never;
    const handlers = createGalleryHandlers(pool);
    const response = await handlers.handleGetMySubmission(
      new Request("http://localhost/me/submissions/item-1"),
      owner,
      "item-1",
    );
    expect(response.status).toBe(200);
    expect((await response.json()).item.status).toBe("pending");
    expect(seen[0]).toEqual(["item-1", "owner-1"]);
    await expect(
      handlers.handleGetMySubmission(new Request("http://localhost/me/submissions/other"), owner, "other"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("lets the owner withdraw a submission that is not published yet", async () => {
    const { pool, queries } = withdrawPool({ is_published: false });
    const handlers = createGalleryHandlers(pool);
    const response = await handlers.handleWithdrawMySubmission(
      new Request("http://localhost/me/submissions/item-1", { method: "DELETE" }),
      owner,
      "item-1",
    );
    expect(response.status).toBe(200);
    const deletion = queries.find((sql) => sql.includes("DELETE FROM gallery_items"));
    expect(deletion).toContain("submitted_by = $2");
    expect(queries).toContain("COMMIT");
  });

  test("retires only the uploads stored under the withdrawn submission", async () => {
    const own = "/trends/11111111-1111-4111-8111-111111111111/uploads/22222222-2222-4222-8222-222222222222.jpg";
    const foreign = "/trends/33333333-3333-4333-8333-333333333333/uploads/44444444-4444-4444-8444-444444444444.mp4";
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const runQuery = async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      if (sql.includes("SELECT id FROM users")) return { rows: [{ id: "owner-1" }] };
      if (sql.includes("SELECT submitted_url, thumbnail_url, motion_url, is_published")) {
        return {
          rows: [{ submitted_url: row.submitted_url, thumbnail_url: own, motion_url: foreign, is_published: false }],
        };
      }
      return { rows: [] };
    };
    const pool = { query: runQuery, connect: async () => ({ query: runQuery, release: () => {} }) } as never;
    await createGalleryHandlers(pool).handleWithdrawMySubmission(
      new Request("http://localhost/me/submissions/11111111-1111-4111-8111-111111111111", { method: "DELETE" }),
      owner,
      "11111111-1111-4111-8111-111111111111",
    );
    const cleanup = JSON.stringify(
      queries.filter(({ sql }) => !sql.includes("gallery_items")).map(({ values }) => values),
    );
    expect(cleanup).toContain("22222222-2222-4222-8222-222222222222");
    expect(cleanup).not.toContain("44444444-4444-4444-8444-444444444444");
  });

  test("refuses to withdraw a published submission or another owner's", async () => {
    const published = withdrawPool({ is_published: true });
    await expect(
      createGalleryHandlers(published.pool).handleWithdrawMySubmission(
        new Request("http://localhost/me/submissions/item-1", { method: "DELETE" }),
        owner,
        "item-1",
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(published.queries.some((sql) => sql.includes("DELETE FROM gallery_items"))).toBe(false);

    const foreign = withdrawPool(null);
    await expect(
      createGalleryHandlers(foreign.pool).handleWithdrawMySubmission(
        new Request("http://localhost/me/submissions/other-item", { method: "DELETE" }),
        owner,
        "other-item",
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(foreign.queries.some((sql) => sql.includes("DELETE FROM gallery_items"))).toBe(false);
  });

  test("cannot update another owner's submission", async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool = ownerUpdatePool(async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      return { rows: [] };
    }, null);
    const handlers = createGalleryHandlers(pool);

    await expect(
      handlers.handleUpdateMySubmission(
        new Request("http://localhost/me/submissions/other-item", {
          method: "PATCH",
          body: JSON.stringify({ title: "Nope" }),
          headers: { "Content-Type": "application/json" },
        }),
        owner,
        "other-item",
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(queries.some((query) => query.sql.includes("UPDATE gallery_items"))).toBe(false);
  });

  test("resaving the current title/category uses the owner predicate and keeps publication", async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool = ownerUpdatePool(async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      if (sql.includes("UPDATE gallery_items")) return { rows: [{ ...row, title: "Updated", category: "emails" }] };
      return { rows: [] };
    });
    const handlers = createGalleryHandlers(pool);
    const response = await handlers.handleUpdateMySubmission(
      new Request("http://localhost/me/submissions/item-1", {
        method: "PATCH",
        body: JSON.stringify({ title: "Email launch", category: "emails" }),
        headers: { "Content-Type": "application/json" },
      }),
      owner,
      "item-1",
    );
    expect(response.status).toBe(200);
    expect(queries.find((query) => query.sql.includes("UPDATE gallery_items"))?.sql).toContain("submitted_by");
    expect(queries.find((query) => query.sql.includes("UPDATE gallery_items"))?.sql).not.toContain(
      "status = 'pending'",
    );
  });

  test("owner can keep a legacy category that is no longer published", async () => {
    const legacy = { ...row, category: "legacy-campaigns" };
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool = ownerUpdatePool(async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      if (sql.includes("UPDATE gallery_items")) return { rows: [{ ...legacy, title: "Still here" }] };
      return { rows: [] };
    }, legacy);
    const handlers = createGalleryHandlers(pool);

    const response = await handlers.handleUpdateMySubmission(
      new Request("http://localhost/me/submissions/item-1", {
        method: "PATCH",
        body: JSON.stringify({ title: "Still here", category: "legacy-campaigns" }),
        headers: { "Content-Type": "application/json" },
      }),
      owner,
      "item-1",
    );

    expect(response.status).toBe(200);
    expect(queries.find((query) => query.sql.includes("UPDATE gallery_items"))?.values).toContain("legacy-campaigns");
  });

  test("owner URL edits reset publication, detach the active publish, resolve run_id, and schedule a screenshot", async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const nextUrl = "https://studio.example.test/tasks/22222222-2222-4222-8222-222222222222";
    const pool = ownerUpdatePool(async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      // The run's task belongs to the caller, so the viewer gate links it.
      // Checked before "FROM runs": the gate's own query also reads runs.
      if (sql.includes("JOIN tasks")) return { rows: [{ created_by: "owner-1", team_id: null, project_id: null }] };
      if (sql.includes("FROM runs")) return { rows: [{ id: "run-new" }] };
      if (sql.includes("UPDATE gallery_items")) {
        return {
          rows: [
            {
              ...row,
              submitted_url: nextUrl,
              run_id: "run-new",
              status: "pending",
              is_published: false,
              active_publish_id: null,
              previous_publish_id: "publish-old",
              reviewed_by: null,
              reviewed_at: null,
            },
          ],
        };
      }
      return { rows: [] };
    });
    const handlers = createGalleryHandlers(pool);
    const response = await handlers.handleUpdateMySubmission(
      new Request("http://localhost/me/submissions/item-1", {
        method: "PATCH",
        body: JSON.stringify({ submitted_url: nextUrl }),
        headers: { "Content-Type": "application/json" },
      }),
      owner,
      "item-1",
    );

    expect(response.status).toBe(200);
    const update = queries.find((query) => query.sql.includes("UPDATE gallery_items"));
    expect(update?.sql).toContain("submitted_url = $1");
    expect(update?.sql).toContain("run_id = $2");
    expect(update?.sql).toContain("status = 'pending'");
    expect(update?.sql).toContain("is_published = FALSE");
    expect(update?.sql).toContain("reviewed_by = NULL");
    expect(update?.sql).toContain("reviewed_at = NULL");
    expect(update?.sql).toContain("previous_publish_id = active_publish_id");
    expect(update?.sql).toContain("active_publish_id = NULL");
    expect(update?.sql).toContain("active_cover_render_id = NULL");
    expect(update?.values?.slice(0, 2)).toEqual([nextUrl, "run-new"]);
    expect((await response.json()).item.submittedUrl).toBe(nextUrl);
  });

  test("a source change drops and retires the poster frame of the old uploaded clip", async () => {
    const itemId = "33333333-3333-4333-8333-333333333333";
    const clip = `/trends/${itemId}/uploads/44444444-4444-4444-8444-444444444444.mp4`;
    const poster = `/trends/${itemId}/uploads/55555555-5555-4555-8555-555555555555.webp`;
    const nextUrl = "https://example.com/new-source";
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool = ownerUpdatePool(
      async (sql: string, values?: unknown[]) => {
        queries.push({ sql, values });
        if (sql.includes("UPDATE gallery_items")) return { rows: [{ ...row, id: itemId, submitted_url: nextUrl }] };
        return { rows: [] };
      },
      { ...row, submitted_url: clip, thumbnail_url: poster, thumbnail_auto_poster: true } as never,
    );
    const response = await createGalleryHandlers(pool).handleUpdateMySubmission(
      new Request(`http://localhost/me/submissions/${itemId}`, {
        method: "PATCH",
        body: JSON.stringify({ submitted_url: nextUrl }),
        headers: { "Content-Type": "application/json" },
      }),
      owner,
      itemId,
    );

    expect(response.status).toBe(200);
    const update = queries.find((query) => query.sql.includes("UPDATE gallery_items"));
    expect(update?.sql).toContain("AND NOT thumbnail_auto_poster THEN thumbnail_url");
    expect(update?.sql).toContain("thumbnail_auto_poster = FALSE");
    const retired = queries
      .filter((query) => query.sql.includes("INSERT INTO video_storage_cleanup_jobs"))
      .map((query) => query.values?.[0]);
    expect(retired).toEqual([
      [`gallery/trends/${itemId}/44444444-4444-4444-8444-444444444444.mp4`],
      [`gallery/trends/${itemId}/55555555-5555-4555-8555-555555555555.webp`],
    ]);
  });

  test("a source URL whose run belongs to another user links no run_id", async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const foreignUrl = "https://studio.example.test/tasks/33333333-3333-4333-8333-333333333333";
    const pool = ownerUpdatePool(async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      if (sql.includes("JOIN tasks"))
        return { rows: [{ created_by: "someone-else", team_id: null, project_id: null }] };
      if (sql.includes("FROM runs")) return { rows: [{ id: "foreign-run" }] };
      if (sql.includes("UPDATE gallery_items")) {
        return { rows: [{ ...row, submitted_url: foreignUrl, run_id: null, status: "pending", is_published: false }] };
      }
      return { rows: [] };
    });
    const handlers = createGalleryHandlers(pool);
    const response = await handlers.handleUpdateMySubmission(
      new Request("http://localhost/me/submissions/item-1", {
        method: "PATCH",
        body: JSON.stringify({ submitted_url: foreignUrl }),
        headers: { "Content-Type": "application/json" },
      }),
      owner,
      "item-1",
    );

    expect(response.status).toBe(200);
    const update = queries.find((query) => query.sql.includes("UPDATE gallery_items"));
    expect(update?.values?.slice(0, 2)).toEqual([foreignUrl, null]);
  });

  test("sending the current URL is a no-op and preserves publication", async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool = ownerUpdatePool(async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      if (sql.includes("UPDATE gallery_items")) return { rows: [{ ...row, active_publish_id: "publish-old" }] };
      return { rows: [] };
    });
    const handlers = createGalleryHandlers(pool);
    const response = await handlers.handleUpdateMySubmission(
      new Request("http://localhost/me/submissions/item-1", {
        method: "PATCH",
        body: JSON.stringify({ submitted_url: row.submitted_url }),
        headers: { "Content-Type": "application/json" },
      }),
      owner,
      "item-1",
    );
    expect(response.status).toBe(200);
    const update = queries.find((query) => query.sql.includes("UPDATE gallery_items"));
    expect(update?.sql).toContain("submitted_url = $1");
    expect(update?.sql).not.toContain("status = 'pending'");
    expect(update?.values?.[0]).toBe(row.submitted_url);
  });

  test("rejects empty and non-http(s) source URLs", async () => {
    const pool = ownerUpdatePool(async () => ({ rows: [] }));
    const handlers = createGalleryHandlers(pool);
    for (const submitted_url of ["", "file:///tmp/index.html", "javascript:alert(1)"]) {
      await expect(
        handlers.handleUpdateMySubmission(
          new Request("http://localhost/me/submissions/item-1", {
            method: "PATCH",
            body: JSON.stringify({ submitted_url }),
            headers: { "Content-Type": "application/json" },
          }),
          owner,
          "item-1",
        ),
      ).rejects.toThrow();
    }
  });

  test("keeps owner scoping for source-link edits", async () => {
    const pool = ownerUpdatePool(async () => ({ rows: [] }), null);
    const handlers = createGalleryHandlers(pool);

    await expect(
      handlers.handleUpdateMySubmission(
        new Request("http://localhost/me/submissions/item-1", {
          method: "PATCH",
          body: JSON.stringify({ submitted_url: "https://example.com/new" }),
          headers: { "Content-Type": "application/json" },
        }),
        owner,
        "item-1",
      ),
    ).rejects.toThrow("not found");
  });
});

test("admin inventory carries the publish state, but never a URL to the frozen copy (previews go through a private link)", async () => {
  const digest = "a".repeat(64);
  const itemId = "11111111-1111-4111-8111-111111111111";
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("FROM gallery_items gi")) {
        expect(sql).toContain("gi.active_publish_id");
        expect(sql).toContain("JOIN gallery_publishes gp");
        expect(sql).not.toContain("active_publish_bundle_digest");
        expect(sql).toContain("gi.metadata");
        return {
          rows: [
            {
              id: itemId,
              title: "Pending site",
              category: "landing-page",
              status: "pending",
              is_published: false,
              active_publish_id: "publish-1",
              active_publish_bundle_digest: digest,
              active_publish_entry_path: "index.html",
              metadata: { description: "A reviewable site" },
              tags: ["saas"],
            },
          ],
        };
      }
      return { rows: [] };
    },
  } as never;
  const handlers = createGalleryHandlers(pool);
  const response = await handlers.handleListAll(new Request("http://localhost/admin/gallery"), {
    userId: "admin-1",
    userRole: "admin",
  } as never);
  const body = await response.json();
  expect(body.items[0].activePublishId).toBe("publish-1");
  expect(body.items[0]).not.toHaveProperty("frozenPreviewUrl");
  expect(JSON.stringify(body)).not.toContain(digest);
  expect(body.items[0].metadata.description).toBe("A reviewable site");
});

describe("handleListPublished — shared category taxonomy", () => {
  test("returns every published category independently of the selected filter", async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM gallery_categories")) {
          return {
            rows: [
              { slug: "landing-page", label: "Landing page", published: false },
              { slug: "editorial-sites", label: "Editorial sites", published: true },
            ],
          };
        }
        if (sql.includes("AS total")) return { rows: [{ total: 1 }] };
        return {
          rows: [
            {
              id: "item-1",
              title: "Editorial",
              category: "editorial-sites",
              thumbnail_url: null,
              access_type: "free",
              sort_order: 0,
              submitted_url: null,
              prompt: null,
              run_id: null,
              created_at: "2026-08-11T00:00:00.000Z",
            },
          ],
        };
      },
    } as never;
    const handlers = createGalleryHandlers(pool);

    const response = await handlers.handleListPublished(
      new Request("http://localhost/trends?category=editorial-sites"),
    );
    const body = (await response.json()) as { categories: string[]; total: number };

    expect(body.categories).toEqual(["landing-page", "editorial-sites"]);
    expect(body.total).toBe(1);
  });
});

describe("mapPublicItemRow — authorPrivate", () => {
  const base = { id: "i", submitted_by: null, submitted_by_name: null };

  test("flags a hidden private or disabled creator, not an item with no submitter", () => {
    expect(mapPublicItemRow({ ...base, author_profile_public: false }).authorPrivate).toBe(true);
    expect(mapPublicItemRow({ ...base, author_profile_public: true, author_disabled: true }).authorPrivate).toBe(true);
    expect(mapPublicItemRow({ ...base, author_profile_public: null, author_disabled: null }).authorPrivate).toBe(false);
  });

  test("builds the author for the owner row", () => {
    const row = mapPublicItemRow({
      ...base,
      submitted_by: "u1",
      submitted_by_name: " Daria ",
      author_profile_public: true,
      author_disabled: false,
    });
    expect(row.author).toMatchObject({ id: "u1", displayName: "Daria" });
    expect(row.authorPrivate).toBe(false);
  });
});

describe("mapManagedItemRow — owner/admin publish state", () => {
  test("reports the active publish and an unrecoverable reason, but no frozen-copy URL", () => {
    const item = mapManagedItemRow({
      id: "item-1",
      title: "X",
      active_publish_id: "pub-1",
      unrecoverable_reason: null,
      active_publish_bundle_digest: "abc123",
      active_publish_entry_path: "index.html",
    });
    expect(item.activePublishId).toBe("pub-1");
    expect(item.unrecoverableReason).toBeNull();
    expect(item).not.toHaveProperty("frozenPreviewUrl");
    expect(JSON.stringify(item)).not.toContain("/bundles/");
  });

  test("reports an unrecoverable item", () => {
    const item = mapManagedItemRow({ id: "item-1", title: "X", unrecoverable_reason: "originals_missing" });
    expect(item.activePublishId).toBeNull();
    expect(item.unrecoverableReason).toBe("originals_missing");
  });

  test("the public card carries neither", () => {
    const item = mapPublicItemRow({ id: "item-1", active_publish_id: "pub-1", unrecoverable_reason: "x" });
    expect(item).not.toHaveProperty("activePublishId");
    expect(item).not.toHaveProperty("unrecoverableReason");
  });
});

describe("gallery item mappers — additive gallery cover contract", () => {
  test("exposes active ready cover URLs and generation without replacing thumbnailUrl", () => {
    expect(
      mapPublicItemRow({
        id: "item-1",
        thumbnail_url: "/legacy-poster.jpg",
        active_cover_render_id: "11111111-1111-4111-8111-111111111111",
        active_cover_render_status: "ready",
        active_cover_generation: 2,
      }),
    ).toMatchObject({
      thumbnailUrl: "/legacy-poster.jpg",
      cover_video_url: "/api/artifacts/gallery-covers/11111111-1111-4111-8111-111111111111/cover.mp4",
      cover_poster_url: "/api/artifacts/gallery-covers/11111111-1111-4111-8111-111111111111/poster.jpg",
      cover_generation: 2,
    });
  });

  test("does not surface non-ready media and sanitizes admin-only failure status", () => {
    expect(
      mapManagedItemRow({
        id: "item-1",
        active_cover_render_id: null,
        latest_cover_render_id: "render-2",
        latest_cover_render_status: "failed",
        latest_cover_error_code: "raw provider detail",
      }),
    ).toMatchObject({
      cover_video_url: null,
      cover_poster_url: null,
      cover_generation: null,
      latest_cover_render_id: "render-2",
      latest_cover_status: "failed",
      latest_cover_error_code: "render_failed",
    });
  });
});

describe("extractShowcaseIdFromUrl", () => {
  test("extracts UUID from valid /showcase/ URL", () => {
    expect(extractShowcaseIdFromUrl("https://studio.example.test/showcase/a1b2c3d4-e5f6-7890-abcd-ef1234567890")).toBe(
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    );
  });

  test("returns null for /tasks/ URL", () => {
    expect(
      extractShowcaseIdFromUrl("https://studio.example.test/tasks/a1b2c3d4-e5f6-7890-abcd-ef1234567890"),
    ).toBeNull();
  });

  test("returns null for invalid URL", () => {
    expect(extractShowcaseIdFromUrl("not-a-url")).toBeNull();
  });

  test("returns null for URL with extra path segments", () => {
    expect(
      extractShowcaseIdFromUrl("https://studio.example.test/showcase/a1b2c3d4-e5f6-7890-abcd-ef1234567890/extra"),
    ).toBeNull();
  });

  test("returns null for non-UUID showcase path", () => {
    expect(extractShowcaseIdFromUrl("https://studio.example.test/showcase/not-a-uuid")).toBeNull();
  });
});

describe("cloneGallerySession (v2 agent-session clone)", () => {
  const srcSession = {
    id: "sess-src",
    task_id: "task-src",
    provider: "claude",
    cwd_path: "/artifacts/task-src",
    turn_count: 3,
    status: "idle",
  } as never;

  function makeDeps(overrides?: {
    getById?: (id: string) => Promise<unknown>;
    copyWorkspace?: (src: string, dst: string) => Promise<void>;
  }) {
    const calls = {
      create: [] as unknown[],
      remove: [] as string[],
      getOrCreate: [] as unknown[],
      copy: [] as [string, string][],
    };
    const deps = {
      artifactsDir: "/artifacts",
      copyWorkspace:
        overrides?.copyWorkspace ??
        (async (src: string, dst: string) => {
          calls.copy.push([src, dst]);
        }),
      sessionStore: {
        getById: overrides?.getById ?? (async () => srcSession),
        getOrCreate: async (params: unknown) => {
          calls.getOrCreate.push(params);
          return { id: "sess-new" } as never;
        },
      },
      taskStore: {
        create: async (task: unknown) => {
          calls.create.push(task);
          return { id: "task-new", title: "Windly (copy)", status: "draft" } as never;
        },
        remove: async (id: string) => {
          calls.remove.push(id);
          return true;
        },
      },
    } as never;
    return { deps, calls };
  }

  test("copies the source cwd into a fresh (copy) task with a new idle session", async () => {
    const { deps, calls } = makeDeps();
    const result = await cloneGallerySession(deps, {
      sessionId: "sess-src",
      title: "Windly",
      createdBy: "user-1",
      teamId: "team-1",
    });

    expect(result).toEqual({ id: "task-new", title: "Windly (copy)", status: "draft" });
    expect(calls.create[0]).toEqual({ title: "Windly (copy)", createdBy: "user-1", teamId: "team-1" });
    expect(calls.copy[0]).toEqual(["/artifacts/task-src", "/artifacts/task-new"]);
    expect(calls.getOrCreate[0]).toEqual({ taskId: "task-new", provider: "claude", cwdPath: "/artifacts/task-new" });
    expect(calls.remove).toEqual([]);
  });

  test("omits teamId when the caller has no team", async () => {
    const { deps, calls } = makeDeps();
    await cloneGallerySession(deps, { sessionId: "sess-src", title: "X", createdBy: "user-1", teamId: null });
    expect(calls.create[0]).toEqual({ title: "X (copy)", createdBy: "user-1" });
  });

  test("falls back to Untitled when the item has no title", async () => {
    const { deps, calls } = makeDeps();
    await cloneGallerySession(deps, { sessionId: "sess-src", title: null, createdBy: "user-1", teamId: null });
    expect((calls.create[0] as { title: string }).title).toBe("Untitled (copy)");
  });

  test("throws a clean error and creates nothing when the source session is gone", async () => {
    const { deps, calls } = makeDeps({ getById: async () => null });
    await expect(
      cloneGallerySession(deps, { sessionId: "missing", title: "X", createdBy: "user-1", teamId: null }),
    ).rejects.toThrow("This item cannot be cloned");
    expect(calls.create).toEqual([]);
  });

  test("rolls back the task when the workspace copy fails", async () => {
    const { deps, calls } = makeDeps({
      copyWorkspace: async () => {
        throw new Error("disk full");
      },
    });
    await expect(
      cloneGallerySession(deps, { sessionId: "sess-src", title: "X", createdBy: "user-1", teamId: null }),
    ).rejects.toThrow("disk full");
    expect(calls.remove).toEqual(["task-new"]);
    expect(calls.getOrCreate).toEqual([]);
  });

  test("fails closed and rolls back when the source turn_count changes mid-copy (TOCTOU)", async () => {
    let reads = 0;
    const { deps, calls } = makeDeps({
      getById: async () => {
        reads += 1;
        return { ...(srcSession as object), turn_count: reads === 1 ? 3 : 4 } as never;
      },
    });
    await expect(
      cloneGallerySession(deps, { sessionId: "sess-src", title: "X", createdBy: "user-1", teamId: null }),
    ).rejects.toThrow("changed while copying");
    expect(calls.remove).toEqual(["task-new"]);
    expect(calls.getOrCreate).toEqual([]);
  });

  test("rejects before copying when the source is mid-generation (in-flight status)", async () => {
    const { deps, calls } = makeDeps({
      getById: async () => ({ ...(srcSession as object), status: "running" }) as never,
    });
    await expect(
      cloneGallerySession(deps, { sessionId: "sess-src", title: "X", createdBy: "user-1", teamId: null }),
    ).rejects.toThrow("generating right now");
    expect(calls.create).toEqual([]);
    expect(calls.copy).toEqual([]);
  });

  test("fails closed and rolls back when a turn is claimed mid-copy (status-only race)", async () => {
    let reads = 0;
    const { deps, calls } = makeDeps({
      getById: async () => {
        reads += 1;
        return { ...(srcSession as object), status: reads === 1 ? "idle" : "running" } as never;
      },
    });
    await expect(
      cloneGallerySession(deps, { sessionId: "sess-src", title: "X", createdBy: "user-1", teamId: null }),
    ).rejects.toThrow("changed while copying");
    expect(calls.remove).toEqual(["task-new"]);
    expect(calls.getOrCreate).toEqual([]);
  });
});

describe("cloneGalleryFrozenPublish (clone from a frozen copy, never the live source)", () => {
  function makeDeps(overrides?: {
    copyWorkspace?: (src: string, dst: string) => Promise<void>;
    importProjectWorkspace?: (src: string, dst: string, taskId: string) => Promise<string>;
    resolveWorkspacePath?: (taskId: string) => Promise<string>;
    getOrCreate?: (params: unknown) => Promise<unknown>;
  }) {
    const calls = {
      create: [] as unknown[],
      remove: [] as string[],
      getOrCreate: [] as unknown[],
      copy: [] as [string, string][],
      importProject: [] as [string, string, string][],
    };
    const deps = {
      artifactsDir: "/artifacts",
      importTaskWorkspace:
        overrides?.copyWorkspace ??
        (async (src: string, artifactsDir: string, taskId: string) => {
          calls.copy.push([src, join(artifactsDir, taskId)]);
        }),
      importProjectWorkspace:
        overrides?.importProjectWorkspace ??
        (async (src: string, dst: string, taskId: string) => {
          calls.importProject.push([src, dst, taskId]);
          return `trend-${taskId}`;
        }),
      resolveWorkspacePath: overrides?.resolveWorkspacePath ?? (async (taskId: string) => `/artifacts/${taskId}`),
      sessionStore: {
        getOrCreate:
          overrides?.getOrCreate ??
          (async (params: unknown) => {
            calls.getOrCreate.push(params);
            return { id: "sess-new" } as never;
          }),
      },
      taskStore: {
        create: async (task: unknown) => {
          calls.create.push(task);
          return { id: "task-new", title: "Windly (copy)", status: "draft" } as never;
        },
        remove: async (id: string) => {
          calls.remove.push(id);
          return true;
        },
      },
    } as never;
    return { deps, calls };
  }

  test("copies straight from the frozen content directory, not a live session", async () => {
    const { deps, calls } = makeDeps();
    const result = await cloneGalleryFrozenPublish(deps, {
      frozenContentDir: "/artifacts/gallery/item-1/bundles/abc123/content",
      title: "Windly",
      createdBy: "user-1",
      teamId: "team-1",
      projectId: "project-1",
    });

    expect(result).toEqual({
      id: "task-new",
      title: "Windly (copy)",
      status: "draft",
      workspaceSourcePath: ".",
    });
    expect(calls.create[0]).toEqual({
      title: "Windly (copy)",
      createdBy: "user-1",
      teamId: "team-1",
      projectId: "project-1",
    });
    expect(calls.copy[0]).toEqual(["/artifacts/gallery/item-1/bundles/abc123/content", "/artifacts/task-new"]);
    expect(calls.getOrCreate[0]).toEqual({ taskId: "task-new", provider: "claude", cwdPath: "/artifacts/task-new" });
  });

  test("falls back to Untitled when the item has no title", async () => {
    const { deps, calls } = makeDeps();
    await cloneGalleryFrozenPublish(deps, {
      frozenContentDir: "/artifacts/gallery/item-1/bundles/abc123/content",
      title: null,
      createdBy: "user-1",
      teamId: null,
      projectId: "project-1",
    });
    expect(calls.create[0]).toEqual({ title: "Untitled (copy)", createdBy: "user-1", projectId: "project-1" });
  });

  test("copies into the canonical shared workspace for an enabled project", async () => {
    const { deps, calls } = makeDeps({
      resolveWorkspacePath: async () => "/artifacts/projects/project-1",
    });
    const result = await cloneGalleryFrozenPublish(deps, {
      frozenContentDir: "/artifacts/gallery/item-1/bundles/abc123/content",
      title: "Windly",
      createdBy: "user-1",
      teamId: "team-1",
      projectId: "project-1",
    });

    expect(calls.copy).toEqual([]);
    expect(calls.importProject[0]).toEqual([
      "/artifacts/gallery/item-1/bundles/abc123/content",
      "/artifacts/projects/project-1",
      "task-new",
    ]);
    expect(result.workspaceSourcePath).toBe("trend-task-new");
    expect(calls.getOrCreate[0]).toEqual({
      taskId: "task-new",
      provider: "claude",
      cwdPath: "/artifacts/projects/project-1",
    });
  });

  test("rolls back the task when the copy fails", async () => {
    const { deps, calls } = makeDeps({
      copyWorkspace: async () => {
        throw new Error("disk full");
      },
    });
    await expect(
      cloneGalleryFrozenPublish(deps, {
        frozenContentDir: "/artifacts/gallery/item-1/bundles/abc123/content",
        title: "X",
        createdBy: "user-1",
        teamId: null,
        projectId: "project-1",
      }),
    ).rejects.toThrow("disk full");
    expect(calls.remove).toEqual(["task-new"]);
    expect(calls.getOrCreate).toEqual([{ taskId: "task-new", provider: "claude", cwdPath: "/artifacts/task-new" }]);
  });

  test("does not mutate a shared project workspace when session creation fails", async () => {
    const { deps, calls } = makeDeps({
      resolveWorkspacePath: async () => "/artifacts/projects/project-1",
      getOrCreate: async () => {
        throw new Error("session unavailable");
      },
    });

    await expect(
      cloneGalleryFrozenPublish(deps, {
        frozenContentDir: "/artifacts/gallery/item-1/bundles/abc123/content",
        title: "X",
        createdBy: "user-1",
        teamId: null,
        projectId: "project-1",
      }),
    ).rejects.toThrow("session unavailable");
    expect(calls.copy).toEqual([]);
    expect(calls.remove).toEqual(["task-new"]);
  });

  test("never removes a shared project workspace when copy fails", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "gallery-shared-clone-rollback-"));
    const sharedCwd = join(testRoot, "projects", "project-1");
    await mkdir(sharedCwd, { recursive: true });
    await writeFile(join(sharedCwd, "keep.txt"), "existing project file");
    const { deps } = makeDeps({
      resolveWorkspacePath: async () => sharedCwd,
      importProjectWorkspace: async () => {
        throw new Error("disk full");
      },
    });

    try {
      await expect(
        cloneGalleryFrozenPublish(deps, {
          frozenContentDir: join(testRoot, "frozen"),
          title: "Windly",
          createdBy: "user-1",
          teamId: "team-1",
          projectId: "project-1",
        }),
      ).rejects.toThrow("disk full");
      expect(existsSync(join(sharedCwd, "keep.txt"))).toBe(true);
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  });
});

const CLONE_DB_AVAILABLE = await isDbReachable();

describe("handleCloneItem project ownership", () => {
  test.skipIf(!CLONE_DB_AVAILABLE)(
    "copy admits exactly the publicly visible Trends, including an uploaded still with no cover render (real Postgres)",
    async () => {
      const { default: pg } = await import("pg");
      const { withErrorHandler } = await import("../middleware/error-handler.ts");
      const { publicGalleryItemVisible } = await import("../lib/gallery-public-eligibility.ts");
      const db = new pg.Client({
        connectionString: process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test",
      });
      const itemId = crypto.randomUUID();
      const projectId = crypto.randomUUID();
      const teamId = crypto.randomUUID();
      const publishId = crypto.randomUUID();
      const renderId = crypto.randomUUID();
      const uploadedThumbnail = `/trends/${itemId}/uploads/${crypto.randomUUID()}.webp`;
      const reachedCopy = new Error("visible item reached frozen-copy resolution");
      const mutations: string[] = [];
      const ctx = { userId: crypto.randomUUID(), userRole: "user", teamId, teamRole: "owner" } as never;
      // Only the unrelated project authority is stubbed. The handler's actual
      // item-fetch SQL, with the shared visibility predicate, runs against
      // connection-local tables.
      const query = async (sql: string, params: unknown[] = []) => {
        if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) mutations.push(sql);
        if (sql.includes("FROM gallery_items") && sql.includes("access_type")) return db.query(sql, params);
        if (sql.includes("JOIN gallery_publishes")) throw reachedCopy;
        if (sql.includes("FROM project_workspace_rollout_state")) {
          return { rows: [{ origin: "native_project", state: "applied" }] };
        }
        if (sql.includes("FROM projects")) {
          return {
            rows: [
              {
                id: projectId,
                team_id: teamId,
                status: "active",
                visibility: "team",
                default_access: "edit",
                workspace_model_enabled: true,
              },
            ],
          };
        }
        return { rows: [] };
      };
      const pool = { query, connect: async () => ({ query, release() {} }) } as never;
      const handler = createGalleryHandlers(pool).handleCloneItem;
      const request = () =>
        new Request(`http://localhost/trends/${itemId}/clone`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
          body: JSON.stringify({ project_id: projectId }),
        });
      await db.connect();
      try {
        await db.query(`CREATE TEMP TABLE gallery_items (
        id UUID, title TEXT, run_id UUID, submitted_url TEXT, thumbnail_url TEXT, access_type TEXT,
        is_published BOOLEAN, status TEXT, prompt TEXT, created_at TIMESTAMPTZ, submitted_by UUID,
        active_publish_id UUID, active_cover_render_id UUID
      )`);
        await db.query(`CREATE TEMP TABLE gallery_cover_renders (
        id UUID, gallery_item_id UUID, source_publish_id UUID, status TEXT, generation INTEGER
      )`);
        // The reported shape: published, approved, free, an author-uploaded
        // still, an active frozen publish, and no cover render at all.
        await db.query(
          `INSERT INTO gallery_items (id, title, thumbnail_url, access_type, is_published, status, active_publish_id)
        VALUES ($1, 'Nebulon', $2, 'free', TRUE, 'approved', $3)`,
          [itemId, uploadedThumbnail, publishId],
        );
        const publiclyVisible = async () =>
          (
            await db.query(`SELECT 1 FROM gallery_items gi WHERE gi.id = $1 AND ${publicGalleryItemVisible("gi")}`, [
              itemId,
            ])
          ).rowCount === 1;
        const respond = withErrorHandler((req) => handler(req, ctx, itemId));
        const assertDenied = async () => {
          expect(await publiclyVisible()).toBe(false);
          const response = await respond(request());
          expect(response.status).toBe(404);
          expect(await response.json()).toMatchObject({
            code: "NOT_FOUND",
            message: `Gallery item not found: ${itemId}`,
          });
          expect(mutations).toEqual([]);
        };
        const assertAdmitted = async () => {
          expect(await publiclyVisible()).toBe(true);
          // Past the gate, the handler resolves the frozen copy; the next test
          // exercises the copy itself and its 201 response.
          await expect(handler(request(), ctx, itemId)).rejects.toBe(reachedCopy);
          expect(mutations).toEqual([]);
        };

        await assertAdmitted(); // Uploaded still, no cover render: visible, so copyable.

        await db.query("UPDATE gallery_items SET is_published = FALSE");
        await assertDenied(); // Unpublished.
        await db.query("UPDATE gallery_items SET is_published = TRUE, status = 'pending'");
        await assertDenied(); // Not approved.
        await db.query("UPDATE gallery_items SET status = 'approved', thumbnail_url = $1", [
          `/trends/${crypto.randomUUID()}/uploads/${crypto.randomUUID()}.webp`,
        ]);
        await assertDenied(); // Upload bound to another item.
        await db.query("UPDATE gallery_items SET thumbnail_url = 'https://example.test/cover.webp'");
        await assertDenied(); // External still is not eligible media.

        await db.query("UPDATE gallery_items SET thumbnail_url = NULL, active_cover_render_id = $1", [renderId]);
        await db.query(`INSERT INTO gallery_cover_renders VALUES ($1, $2, $3, 'failed', 1)`, [
          renderId,
          itemId,
          publishId,
        ]);
        await assertDenied(); // Only a failed cover.
        await db.query("UPDATE gallery_cover_renders SET status = 'ready', source_publish_id = $1", [
          crypto.randomUUID(),
        ]);
        await assertDenied(); // Ready cover belongs to a previous source.
        await db.query("UPDATE gallery_cover_renders SET source_publish_id = $1", [publishId]);
        await assertAdmitted(); // Ready cover for the current source.

        await db.query("UPDATE gallery_items SET access_type = 'premium'");
        expect(await publiclyVisible()).toBe(true);
        const premium = await respond(request());
        expect(premium.status).toBe(403); // Visible, but premium is never copyable.
        expect(mutations).toEqual([]);
      } finally {
        await db.end(); // Drops only this connection's temporary tables.
      }
    },
  );

  test("a direct cross-team editor clones into the selected project's team without caller-team mutation exposure", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    const itemId = "22222222-2222-4222-8222-222222222222";
    const callerTeamId = "33333333-3333-4333-8333-333333333333";
    const projectTeamId = "44444444-4444-4444-8444-444444444444";
    const callerUserId = "55555555-5555-4555-8555-555555555555";
    const bundleDigest = "abc123";
    const testRoot = await mkdtemp(join(tmpdir(), "gallery-cross-team-clone-"));
    const cloneTaskId = "66666666-6666-4666-8666-666666666666";
    const projectCwd = join(testRoot, "projects", projectId);
    const frozenContentDir = join(testRoot, itemId, "bundles", bundleDigest, "content");
    await mkdir(frozenContentDir, { recursive: true });
    await writeFile(join(frozenContentDir, "index.html"), "<h1>Frozen</h1>");

    const mutations: Array<{ sql: string; params: unknown[] }> = [];
    const clientQueries: string[] = [];
    let cloneExists = false;
    const recordMutation = (sql: string, params: unknown[] = []) => {
      if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) mutations.push({ sql, params });
    };
    let cloneReceipt: Record<string, unknown> | null = null;
    const agentSessionRow = {
      id: "session-new",
      task_id: cloneTaskId,
      provider: "claude",
      provider_session_id: null,
      provider_options: null,
      cwd_path: projectCwd,
      status: "idle",
      created_at: new Date(),
      updated_at: new Date(),
      last_message_at: null,
      failure_count: 0,
      turn_count: 0,
      requested_model: null,
    };
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        clientQueries.push(sql);
        recordMutation(sql, params);
        if (sql.includes("SELECT id FROM projects")) return { rows: [{ id: projectId }] };
        if (sql.includes("FROM project_workspace_rollout_state")) {
          return { rows: [{ origin: "native_project", state: "applied" }] };
        }
        if (sql.includes("SELECT workspace_model_enabled FROM projects")) {
          return { rows: [{ workspace_model_enabled: true }] };
        }
        if (sql.includes("SELECT t.project_id, p.workspace_model_enabled")) {
          return { rows: [{ project_id: projectId, workspace_model_enabled: true }] };
        }
        if (sql.includes("FROM tasks t") && sql.includes("LEFT JOIN LATERAL")) {
          return {
            rows: cloneExists
              ? [
                  {
                    id: cloneTaskId,
                    title: "Windly (copy)",
                    status: "draft",
                    created_by: callerUserId,
                    project_id: projectId,
                    cwd_path: projectCwd,
                    provider_options: cloneReceipt ? { gallery_clone_receipt: cloneReceipt } : null,
                  },
                ]
              : [],
          };
        }
        if (sql.includes("JOIN gallery_publishes")) {
          return { rows: [{ id: "publish-1", manifest_hash: bundleDigest, entry_path: "index.html" }] };
        }
        if (sql.includes("FROM gallery_items") && sql.includes("access_type")) {
          return {
            rows: [
              {
                id: params[0],
                title: "Windly",
                run_id: null,
                submitted_url: "/share/agent/source-session/preview?file=index.html",
                access_type: "free",
                is_published: true,
                status: "approved",
                prompt: "Make Windly",
                created_at: new Date().toISOString(),
              },
            ],
          };
        }
        if (sql.includes("INSERT INTO tasks")) {
          cloneExists = true;
          return {
            rows: [
              {
                id: cloneTaskId,
                title: "Windly (copy)",
                status: "draft",
                created_at: new Date(),
                updated_at: new Date(),
                team_id: projectTeamId,
                created_by: callerUserId,
                project_id: projectId,
                brief: "",
                creator_name: null,
              },
            ],
          };
        }
        if (sql.includes("UPDATE agent_sessions") && sql.includes("gallery_clone_receipt")) {
          cloneReceipt = JSON.parse(String(params[1]));
          return { rows: [] };
        }
        if (sql.includes("SELECT id FROM tasks")) return { rows: [{ id: cloneTaskId }] };
        if (sql.includes("FROM agent_sessions")) return { rows: [] };
        if (sql.includes("INSERT INTO agent_sessions")) return { rows: [agentSessionRow] };
        return { rows: [] };
      },
      release: () => {},
    };
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        recordMutation(sql, params);
        if (sql.includes("team_id, status, visibility")) {
          return {
            rows: [
              {
                team_id: projectTeamId,
                status: "active",
                visibility: "private",
                default_access: "view",
                created_by: "project-owner",
              },
            ],
          };
        }
        if (sql.includes("FROM project_collaborators")) return { rows: [{ role: "editor" }] };
        // The cross-team editor still belongs to the project's team.
        if (sql.includes("AS has_project_team_membership")) {
          return { rows: [{ has_project_team_membership: true, has_task_as_creator: false }] };
        }
        if (sql.includes("SELECT EXISTS") && sql.includes("FROM tasks")) return { rows: [{ exists: false }] };
        if (sql.includes("SELECT team_id FROM projects")) return { rows: [{ team_id: projectTeamId }] };
        if (sql.includes("SELECT t.project_id, p.workspace_model_enabled")) {
          return { rows: [{ project_id: projectId, workspace_model_enabled: true }] };
        }
        return { rows: [] };
      },
      connect: async () => client,
    } as never;
    const ctx = {
      userId: callerUserId,
      email: "editor@example.com",
      name: "Editor",
      userRole: "user",
      sessionToken: "",
      teamId: callerTeamId,
      teamName: "Caller team",
      teamRole: "owner",
    } as never;

    try {
      const handlers = createGalleryHandlers(pool, null, testRoot, testRoot);
      const req = new Request(`http://localhost/trends/${itemId}/clone`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": cloneTaskId },
        body: JSON.stringify({ project_id: projectId }),
      });
      const response = await handlers.handleCloneItem(req, ctx, itemId);

      expect(response.status).toBe(201);
      const taskInsert = mutations.find(({ sql }) => sql.includes("INSERT INTO tasks"));
      expect(taskInsert?.params.slice(2, 5)).toEqual([projectTeamId, callerUserId, projectId]);
      expect(mutations.some(({ params }) => params.includes(callerTeamId))).toBe(false);
      const replayResponse = await handlers.handleCloneItem(
        new Request(`http://localhost/trends/${itemId}/clone`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": cloneTaskId },
          body: JSON.stringify({ project_id: projectId }),
        }),
        ctx,
        itemId,
      );
      expect(replayResponse.status).toBe(201);
      expect(mutations.filter(({ sql }) => sql.includes("INSERT INTO tasks"))).toHaveLength(1);
      expect(clientQueries.some((sql) => sql.includes("pg_advisory_xact_lock"))).toBe(true);
      expect(clientQueries.some((sql) => sql.includes("FOR NO KEY UPDATE"))).toBe(true);
      expect(cloneReceipt as Record<string, unknown> | null).toEqual({
        state: "completed",
        item_id: itemId,
        project_id: projectId,
        source_path: `trend-${cloneTaskId}`,
      });

      const otherItemId = "77777777-7777-4777-8777-777777777777";
      await expect(
        handlers.handleCloneItem(
          new Request(`http://localhost/trends/${otherItemId}/clone`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Idempotency-Key": cloneTaskId },
            body: JSON.stringify({ project_id: projectId }),
          }),
          ctx,
          otherItemId,
        ),
      ).rejects.toThrow("Idempotency-Key was already used for a different Trend copy");
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  });
});

describe("clone routing predicate (legacy path stays untouched)", () => {
  test("only a share-link item resolves to the v2 session branch", () => {
    const v2 = resolvePreviewSource({
      runId: null,
      submittedUrl: "https://studio.example.test/share/agent/sess-1/preview?file=index.html",
    });
    expect(v2?.kind).toBe("session");
  });

  test("legacy run item does not enter the v2 branch", () => {
    expect(resolvePreviewSource({ runId: "run-1", submittedUrl: "https://x/tasks/1" })?.kind).not.toBe("session");
  });

  test("legacy task-url item with no run_id (resolveLatestRunId fallback) does not enter the v2 branch", () => {
    expect(resolvePreviewSource({ runId: null, submittedUrl: "https://studio.example.test/tasks/abc" })?.kind).not.toBe(
      "session",
    );
  });
});

describe("case tags, description and creator", () => {
  const ctx = { userId: "owner-1", userRole: "user" } as never;

  test("a submission stores the tags and description the author wrote", async () => {
    let inserted: unknown[] | undefined;
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        if (sql.includes("INSERT INTO gallery_items")) {
          inserted = values;
          return { rows: [{ id: "item-1", title: "Orbit", category: "landing-page", status: "pending" }] };
        }
        return { rows: [] };
      },
    } as never;
    const response = await createGalleryHandlers(pool).handleSubmitGeneration(
      new Request("http://localhost/trends/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: "https://studio.example.test/tasks/11111111-1111-4111-8111-111111111111",
          title: "Orbit",
          tags: [" Launch ", "launch", "AI"],
          metadata: { description: "A launch page." },
        }),
      }),
      ctx,
    );
    expect(response.status).toBe(201);
    expect(inserted?.[5]).toBe(JSON.stringify(["launch", "ai"]));
    expect(inserted?.[6]).toBe(JSON.stringify({ description: "A launch page." }));
  });

  test("names the creator only when their profile is public and the account is active", () => {
    const base = {
      id: "item-1",
      title: "Orbit",
      category: "landing-page",
      submitted_by: "creator-1",
      submitted_by_name: "Daria Designer",
      author_avatar_url: "/avatars/daria.png",
      tags: '["launch"]',
      metadata: '{"description":"A launch page."}',
    };
    const shown = mapPublicItemRow({ ...base, author_profile_public: true, author_disabled: false });
    expect(shown.author).toEqual({
      id: "creator-1",
      displayName: "Daria Designer",
      handle: null,
      avatarUrl: "/avatars/daria.png",
      profileUrl: "/u/creator-1",
    });
    expect(shown.tags).toEqual(["launch"]);
    expect(shown.metadata).toEqual({ description: "A launch page." });
    expect(mapPublicItemRow({ ...base, author_profile_public: false }).author).toBeNull();
    expect(mapPublicItemRow({ ...base, author_profile_public: true, author_disabled: true }).author).toBeNull();
  });

  test("public reads reveal a creator's id and name only behind a public, active profile", async () => {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        return { rows: [], total: 0 };
      },
    } as never;
    const handlers = createGalleryHandlers(pool);
    await handlers.handleListPublished(new Request("http://localhost/trends")).catch(() => undefined);
    await handlers.handleGetPublished(new Request("http://localhost/trends/item-1"), "item-1").catch(() => undefined);
    const reads = queries.filter((sql) => sql.includes("FROM gallery_items gi") && !sql.includes("AS total"));
    expect(reads).toHaveLength(2);
    for (const sql of reads) {
      expect(sql).toContain("WHEN su.profile_public = TRUE AND su.disabled IS NOT TRUE THEN gi.submitted_by");
      expect(sql).toContain("WHEN su.profile_public = TRUE AND su.disabled IS NOT TRUE THEN su.name");
      expect(sql).not.toMatch(/su\.name AS submitted_by_name/);
      expect(sql).toContain("gi.motion_url");
    }
  });
});

describe("public trend reads — projection, backfill and cache", () => {
  const ITEM = "11111111-1111-4111-8111-111111111111";
  const TASK = "22222222-2222-4222-8222-222222222222";
  const RUN = "33333333-3333-4333-8333-333333333333";

  function readPool(row: Record<string, unknown>) {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool = {
      query: async (sql: string, values?: unknown[]) => {
        queries.push({ sql, values });
        if (sql.includes("FROM gallery_categories")) return { rows: [] };
        if (sql.includes("AS total")) return { rows: [{ total: 1 }] };
        if (sql.includes("SELECT id FROM runs WHERE task_id = $1")) return { rows: [{ id: RUN }] };
        if (sql.includes("JOIN users u ON u.id = COALESCE(gi.submitted_by, gi.added_by)")) {
          return { rows: [{ user_id: "admin-1", user_role: "admin", team_id: null, team_role: null }] };
        }
        if (sql.includes("FROM tasks WHERE id = $1")) return { rows: [] };
        if (sql.includes("FROM runs r")) return { rows: [{ created_by: "admin-1", team_id: null, project_id: null }] };
        if (sql.startsWith("UPDATE gallery_items SET run_id")) return { rows: [] };
        if (sql.includes("active_copy_ready")) return { rows: [{ ...row }] };
        return { rows: [] };
      },
    } as never;
    return { pool, queries };
  }

  const row = {
    id: ITEM,
    title: "Orbit",
    category: "landing-page",
    thumbnail_url: null,
    access_type: "free",
    sort_order: 1,
    created_at: "2026-10-01T00:00:00Z",
    run_id: null,
    submitted_url: `https://studio.example.test/tasks/${TASK}`,
    active_copy_ready: false,
  };

  test("the run backfill reads the raw row, pins the run server-side, and the card never carries it", async () => {
    const { pool, queries } = readPool(row);
    const response = await createGalleryHandlers(pool).handleListPublished(new Request("http://localhost/trends"));
    const body = (await response.json()) as { items: Record<string, unknown>[] };

    const pin = queries.find(({ sql }) => sql.startsWith("UPDATE gallery_items SET run_id"));
    expect(pin?.values).toEqual([RUN, ITEM]);
    expect(body.items[0]).toMatchObject({ id: ITEM, title: "Orbit" });
    for (const key of ["runId", "submittedUrl", "frozenPreviewUrl", "activePublishId"]) {
      expect(body.items[0]).not.toHaveProperty(key);
    }
    expect(JSON.stringify(body)).not.toContain(RUN);
    expect(JSON.stringify(body)).not.toContain(TASK);
  });

  test("the thumbnail backfill fires off the raw row of a share-link trend and looks for its frozen copy", async () => {
    const shareRow = {
      ...row,
      id: "44444444-4444-4444-8444-444444444444",
      submitted_url: `https://studio.example.test/share/agent/${TASK}/preview?file=index.html`,
    };
    const { pool, queries } = readPool(shareRow);
    await createGalleryHandlers(pool).handleListPublished(new Request("http://localhost/trends"));
    for (let i = 0; i < 50 && !queries.some(({ sql }) => sql.includes("FROM gallery_publishes gp")); i++) {
      await Bun.sleep(5);
    }
    const lookup = queries.find(({ sql }) => sql.includes("FROM gallery_publishes gp"));
    expect(lookup?.values).toEqual([shareRow.id]);
  });

  test("anonymous list and detail may be cached briefly; a signed-in body stays private", async () => {
    const viewer = { userId: "55555555-5555-4555-8555-555555555555" } as never;
    for (const read of [
      (h: ReturnType<typeof createGalleryHandlers>, ctx?: never) =>
        h.handleListPublished(new Request("http://localhost/trends"), ctx),
      (h: ReturnType<typeof createGalleryHandlers>, ctx?: never) =>
        h.handleGetPublished(new Request(`http://localhost/trends/${ITEM}`), ITEM, ctx),
    ]) {
      const anonymous = await read(createGalleryHandlers(readPool({ ...row, run_id: RUN }).pool));
      expect(anonymous.headers.get("Cache-Control")).toBe("private, max-age=60");
      expect(anonymous.headers.get("Vary")).toBe("Cookie, Authorization");
      const signedIn = await read(createGalleryHandlers(readPool({ ...row, run_id: RUN }).pool), viewer);
      expect(signedIn.headers.get("Cache-Control")).toBe("private");
      expect(signedIn.headers.get("Vary")).toBe("Cookie, Authorization");
    }
  });
});
