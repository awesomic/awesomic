import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueGalleryPreviewToken } from "@/api/lib/gallery-preview-token.ts";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { galleryFrozenContentDir } from "@/gallery-publish/config.ts";
import { ARTIFACT_PATHS } from "@/shared/index.ts";
import { createArtifactAccessGuards } from "../server-artifact-access.ts";

const TASK_ID = "00000000-0000-4000-8000-000000000123";
const GALLERY_ITEM_ID = "00000000-0000-4000-8000-000000000456";
const OTHER_GALLERY_ITEM_ID = "00000000-0000-4000-8000-000000000789";
const ACTIVE_BUNDLE_DIGEST = "a".repeat(64);
const PUBLISH_ID = "00000000-0000-4000-8000-0000000000aa";
const OWNER_ID = "00000000-0000-4000-8000-0000000000bb";
const PREVIEW_KEY = Buffer.alloc(32, 3);
const NOW = 1_800_000_000_000;

function authContext(userId: string, teamId: string, userRole = "user"): AuthContext {
  return {
    userId,
    email: `${userId}@test.local`,
    name: userId,
    userRole,
    sessionToken: "redacted-test-token",
    teamId,
    teamName: teamId,
    teamRole: "member",
  };
}

interface HarnessOptions {
  /** Legacy thumbnail item state: published+approved, and who submitted it. */
  galleryItem?: { published: boolean; submittedBy: string } | null;
  /** The ready publishes the preview gate may find, by id. */
  readyPublishes?: Array<{ id: string; itemId: string; digest: string }>;
  galleryPublishRoot?: string;
  galleryPreviewKey?: () => Uint8Array;
}

function createHarness(options: HarnessOptions = {}) {
  const withAuth =
    (handler: AuthHandler) =>
    async (req: Request): Promise<Response> => {
      const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/, "");
      if (!token) throw Object.assign(new Error("Authentication required"), { statusCode: 401 });
      if (token === "owner") return handler(req, authContext("owner", "team-a"));
      if (token === "team-viewer") return handler(req, authContext("team-viewer", "team-a"));
      if (token === "collaborator") return handler(req, authContext("collaborator", "team-b"));
      if (token === "gallery-owner") return handler(req, authContext(OWNER_ID, "team-c"));
      if (token === "admin") return handler(req, authContext("admin", "team-d", "admin"));
      return handler(req, authContext("stranger", "team-b"));
    };
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("FROM tasks WHERE id = $1")) {
        return { rows: [{ created_by: "owner", team_id: "team-a", project_id: "project-a" }], rowCount: 1 };
      }
      if (sql.includes("FROM projects")) {
        return {
          rows: [
            {
              team_id: "team-a",
              status: "active",
              visibility: "team",
              default_access: "view",
              created_by: "owner",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM project_collaborators")) {
        return params[1] === "collaborator" ? { rows: [{ role: "viewer" }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      // The collaborator still belongs to the project's team while working from their own.
      if (sql.includes("AS has_project_team_membership")) {
        const member = params[1] === "collaborator";
        return { rows: [{ has_project_team_membership: member, has_task_as_creator: false }], rowCount: 1 };
      }
      // The viewer's team group rule: in no group.
      if (sql.includes("AS viewer_scope")) return { rows: [{ viewer_scope: "team" }], rowCount: 1 };
      if (sql.includes("SELECT EXISTS")) {
        return { rows: [{ exists: false }], rowCount: 1 };
      }
      if (sql.includes("FROM gallery_items WHERE id = $1")) {
        const item = params[0] === GALLERY_ITEM_ID ? options.galleryItem : null;
        return item
          ? { rows: [{ published: item.published, submitted_by: item.submittedBy }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM gallery_publishes")) {
        const [publishId, itemId] = params;
        const ready = (options.readyPublishes ?? []).find((p) => p.id === publishId && p.itemId === itemId);
        return ready ? { rows: [{ manifest_hash: ready.digest }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      throw new Error("unexpected query in task preview auth test");
    },
  };
  return createArtifactAccessGuards({
    pool: pool as never,
    withAuth,
    galleryPublishRoot: options.galleryPublishRoot ?? "/nonexistent-gallery-root",
    galleryPreviewKey: options.galleryPreviewKey ?? (() => PREVIEW_KEY),
    now: () => NOW,
  });
}

describe("task preview static authorization", () => {
  test("permits owner, authorized team viewer, and direct collaborator", async () => {
    const guards = createHarness();
    for (const token of ["owner", "team-viewer", "collaborator"]) {
      await expect(
        guards.authorizeArtifactStaticPath(
          new Request(`http://test/artifacts/task-previews/${TASK_ID}.jpg`, {
            headers: { Authorization: `Bearer ${token}` },
          }),
          `task-previews/${TASK_ID}.jpg`,
        ),
      ).resolves.toBeNull();
    }
  });

  test("rejects authenticated stranger and unauthenticated requester", async () => {
    const guards = createHarness();
    const stranger = await guards.authorizeArtifactStaticPath(
      new Request(`http://test/artifacts/task-previews/${TASK_ID}.jpg`, {
        headers: { Authorization: "Bearer stranger" },
      }),
      `task-previews/${TASK_ID}.jpg`,
    );
    expect(stranger?.status).toBe(403);

    const anonymous = await guards.authorizeArtifactStaticPath(
      new Request(`http://test/artifacts/task-previews/${TASK_ID}.jpg`),
      `task-previews/${TASK_ID}.jpg`,
    );
    expect(anonymous?.status).toBe(401);
  });

  test("rejects malformed or traversal paths and has no loopback or gallery bypass", async () => {
    const guards = createHarness();
    for (const path of ["task-previews/not-a-uuid.jpg", "task-previews/%2e%2e/private.jpg"]) {
      const response = await guards.authorizeArtifactStaticPath(
        new Request(`http://127.0.0.1/artifacts/${path}`),
        path,
      );
      expect(response?.status).toBe(400);
    }

    const loopback = await guards.authorizeArtifactStaticPath(
      new Request(`http://127.0.0.1/artifacts/task-previews/${TASK_ID}.jpg`),
      `task-previews/${TASK_ID}.jpg`,
    );
    expect(loopback?.status).toBe(401);

    const strayGallery = await guards.authorizeArtifactStaticPath(
      new Request("http://test/artifacts/gallery/public.jpg"),
      "gallery/public.jpg",
    );
    expect(strayGallery?.status).toBe(404);
  });
});

describe("Gallery frozen-copy static authorization", () => {
  const bundlePath = `gallery/${GALLERY_ITEM_ID}/bundles/${ACTIVE_BUNDLE_DIGEST}/content/index.html`;
  const published = { published: true, submittedBy: OWNER_ID };

  async function statusOf(
    guards: ReturnType<typeof createHarness>,
    path: string,
    init: { origin?: string; token?: string; headers?: Record<string, string> } = {},
  ): Promise<number> {
    const headers = new Headers(init.headers);
    if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
    const response = await guards.authorizeArtifactStaticPath(
      new Request(`${init.origin ?? "http://test"}/artifacts/${path}`, { headers }),
      path,
    );
    return response?.status ?? 200;
  }

  test("a frozen copy's file is never served to a browser, signed in or not, even for a live trend", async () => {
    const guards = createHarness({ galleryItem: published });
    expect(await statusOf(guards, bundlePath)).toBe(404);
    expect(await statusOf(guards, bundlePath, { token: "owner" })).toBe(404);
    expect(await statusOf(guards, bundlePath, { token: "admin" })).toBe(404);
    // A proxied request names localhost but carries the client address: not internal.
    expect(
      await statusOf(guards, bundlePath, { origin: "http://localhost", headers: { "x-forwarded-for": "1.2.3.4" } }),
    ).toBe(404);
  });

  test("a loopback-looking request gets no copy either", async () => {
    const guards = createHarness({ galleryItem: published });
    expect(await statusOf(guards, bundlePath, { origin: "http://localhost" })).toBe(404);
    expect(await statusOf(guards, bundlePath, { origin: "http://127.0.0.1" })).toBe(404);
  });

  test("the publish state file and every other gallery path are not found, loopback included", async () => {
    const guards = createHarness({ galleryItem: published });
    for (const path of [
      `gallery/${GALLERY_ITEM_ID}/state.json`,
      `gallery/${GALLERY_ITEM_ID}/bundles/${ACTIVE_BUNDLE_DIGEST}/manifest.json`,
      `gallery/${GALLERY_ITEM_ID}/bundles/not-a-digest/content/index.html`,
      `gallery/not-a-uuid/bundles/${ACTIVE_BUNDLE_DIGEST}/content/index.html`,
      `gallery/${GALLERY_ITEM_ID}/bundles/${ACTIVE_BUNDLE_DIGEST}/content/../state.json`,
      "gallery",
    ]) {
      expect({ path, status: await statusOf(guards, path) }).toEqual({ path, status: 404 });
      expect({ path, status: await statusOf(guards, path, { origin: "http://localhost" }) }).toEqual({
        path,
        status: 404,
      });
    }
  });

  test("a legacy thumbnail is public for a live trend and private to its submitter and admins otherwise", async () => {
    const thumbnail = `gallery/${GALLERY_ITEM_ID}.jpg`;
    expect(await statusOf(createHarness({ galleryItem: published }), thumbnail)).toBe(200);

    const hidden = createHarness({ galleryItem: { published: false, submittedBy: OWNER_ID } });
    expect(await statusOf(hidden, thumbnail)).toBe(404);
    expect(await statusOf(hidden, thumbnail, { token: "stranger" })).toBe(404);
    expect(await statusOf(hidden, thumbnail, { token: "gallery-owner" })).toBe(200);
    expect(await statusOf(hidden, thumbnail, { token: "admin" })).toBe(200);

    const missing = createHarness({ galleryItem: null });
    expect(await statusOf(missing, thumbnail, { token: "admin" })).toBe(404);
  });
});

describe("legacy run folders", () => {
  const RUN_ID = "00000000-0000-4000-8000-000000000321";

  test("a run a published trend points at is not public, loopback-looking requests included", async () => {
    const guards = createHarness({ galleryItem: { published: true, submittedBy: OWNER_ID } });
    for (const origin of ["http://test", "http://localhost", "http://127.0.0.1", "http://[::1]"]) {
      const anonymous = await guards.checkArtifactAccess(new Request(`${origin}/artifacts/${RUN_ID}/x`), RUN_ID);
      expect({ origin, status: anonymous?.status }).toEqual({ origin, status: 401 });
      const statics = await guards.authorizeArtifactStaticPath(
        new Request(`${origin}/artifacts/${RUN_ID}/ui_design/index.html`),
        `${RUN_ID}/ui_design/index.html`,
      );
      expect({ origin, status: statics?.status }).toEqual({ origin, status: 401 });
    }
  });

  test("a private import is not readable from a loopback-looking request", async () => {
    const guards = createHarness();
    const importPath = `${ARTIFACT_PATHS.IMPORTS_DIR}/00000000-0000-4000-8000-0000000000cc/index.html`;
    const imported = await guards.authorizeArtifactStaticPath(
      new Request(`http://127.0.0.1/artifacts/${importPath}`),
      importPath,
    );
    expect(imported?.status).toBe(401);
  });
});

describe("owner/admin preview links", () => {
  let root = "";
  const exp = Math.floor(NOW / 1000) + 600;
  const claims = { itemId: GALLERY_ITEM_ID, publishId: PUBLISH_ID, userId: OWNER_ID, exp };
  const readyPublishes = [{ id: PUBLISH_ID, itemId: GALLERY_ITEM_ID, digest: ACTIVE_BUNDLE_DIGEST }];

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "gallery-preview-gate-"));
    const content = galleryFrozenContentDir(root, GALLERY_ITEM_ID, ACTIVE_BUNDLE_DIGEST);
    await mkdir(join(content, "fonts"), { recursive: true });
    await writeFile(join(content, "index.html"), "<h1>preview</h1>");
    await writeFile(join(content, "fonts", "Inter Var.woff2"), "font");
    await writeFile(join(root, "outside.txt"), "secret");
    await symlink(join(root, "outside.txt"), join(content, "escape.txt"));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function guards(overrides: Partial<HarnessOptions> = {}) {
    return createHarness({ galleryPublishRoot: root, readyPublishes, ...overrides });
  }

  test("a valid token serves files from the publish it is bound to", async () => {
    const token = issueGalleryPreviewToken(PREVIEW_KEY, claims);
    const content = galleryFrozenContentDir(root, GALLERY_ITEM_ID, ACTIVE_BUNDLE_DIGEST);
    expect(await guards().resolveGalleryPreviewFile(`gallery-preview/${token}/index.html`)).toEqual({
      filePath: join(content, "index.html"),
    });
    expect(await guards().resolveGalleryPreviewFile(`gallery-preview/${token}/fonts/Inter%20Var.woff2`)).toEqual({
      filePath: join(content, "fonts", "Inter Var.woff2"),
    });
  });

  async function refused(relPath: string, overrides: Partial<HarnessOptions> = {}): Promise<number | null> {
    const result = await guards(overrides).resolveGalleryPreviewFile(relPath);
    return result instanceof Response ? result.status : null;
  }

  test("an expired, foreign-key, cross-item or unready-publish token is not found", async () => {
    const expired = issueGalleryPreviewToken(PREVIEW_KEY, { ...claims, exp: Math.floor(NOW / 1000) });
    expect(await refused(`gallery-preview/${expired}/index.html`)).toBe(404);

    const foreign = issueGalleryPreviewToken(Buffer.alloc(32, 9), claims);
    expect(await refused(`gallery-preview/${foreign}/index.html`)).toBe(404);

    // The same publish id replayed for another item matches no publish row.
    const crossItem = issueGalleryPreviewToken(PREVIEW_KEY, { ...claims, itemId: OTHER_GALLERY_ITEM_ID });
    expect(await refused(`gallery-preview/${crossItem}/index.html`)).toBe(404);

    const valid = issueGalleryPreviewToken(PREVIEW_KEY, claims);
    expect(await refused(`gallery-preview/${valid}/index.html`, { readyPublishes: [] })).toBe(404);
    expect(await refused("gallery-preview/not-a-token/index.html")).toBe(404);
  });

  test("traversal, encoded traversal and an escaping symlink are not found", async () => {
    const token = issueGalleryPreviewToken(PREVIEW_KEY, claims);
    for (const path of ["../../../outside.txt", "%2e%2e/%2e%2e/outside.txt", "fonts/%2E%2E/index.html", "escape.txt"]) {
      expect({ path, status: await refused(`gallery-preview/${token}/${path}`) }).toEqual({ path, status: 404 });
    }
  });

  test("a worker without key material accepts no token", async () => {
    const token = issueGalleryPreviewToken(PREVIEW_KEY, claims);
    const status = await refused(`gallery-preview/${token}/index.html`, {
      galleryPreviewKey: () => {
        throw new Error("SOMIC_SECRET_ENC_KEY is not configured");
      },
    });
    expect(status).toBe(404);
  });
});
