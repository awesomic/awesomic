import { describe, expect, test } from "bun:test";
import { MemoryGalleryStorage } from "@/__tests__/memory-gallery-storage.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { ForbiddenError, NotFoundError } from "@/shared/index.ts";
import { createSkillCoverRoutes } from "../skills-cover.ts";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const CREATOR_ID = "22222222-2222-4222-8222-222222222222";
const MEMBER_ID = "33333333-3333-4333-8333-333333333333";
const SKILL_ID = "44444444-4444-4444-8444-444444444444";
const OLD_COVER = `/skills/${SKILL_ID}/cover/55555555-5555-4555-8555-555555555555.mp4`;
const OLD_POSTER = `/skills/${SKILL_ID}/cover/66666666-6666-4666-8666-666666666666.webp`;
const MP4_BYTES = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1, 2, 3, 4]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function actor(userId: string, userRole = "user"): AuthContext {
  return {
    userId,
    email: `${userId}@test.local`,
    name: "User",
    userRole,
    sessionToken: "token",
    teamId: TEAM_ID,
    teamName: "Team",
    teamRole: "member",
  };
}
const creator = actor(CREATOR_ID);
const anonymous = { ...actor(""), userRole: "guest", teamId: null } as AuthContext;

/** One skill row behind every query the cover routes make, plus the outbox and queue writes. */
function memoryPool(overrides: Record<string, unknown> = {}) {
  const skill: Record<string, unknown> = {
    id: SKILL_ID,
    slug: "launch-qa",
    name: "Launch QA",
    description: "Review a launch.",
    kind: "skill",
    owner_team_id: TEAM_ID,
    created_by: CREATOR_ID,
    visibility: "team",
    source_kind: "manual",
    status: "active",
    tags: [],
    cover_url: OLD_COVER,
    cover_poster_url: OLD_POSTER,
    ...overrides,
  };
  const retired: unknown[] = [];
  const jobs: unknown[][] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes("FROM skills s")) return { rows: [{ ...skill }] };
    if (sql.includes("SELECT cover_url, cover_poster_url FROM skills")) return { rows: [{ ...skill }] };
    if (sql.includes("SELECT cover_url, cover_poster_url, created_by")) return { rows: [{ ...skill }] };
    if (sql.startsWith("UPDATE skills SET cover_url")) {
      skill.cover_url = params[1];
      skill.cover_poster_url = null;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO video_storage_cleanup_jobs")) retired.push(...(params[0] as unknown[]));
    if (sql.includes("INSERT INTO gallery_media_optimize_jobs")) jobs.push(params);
    return { rows: [{ ok: 1 }], rowCount: 1 };
  };
  const pool = { query, connect: async () => ({ query, release: () => undefined }) };
  return { pool: pool as never, skill, retired, jobs };
}

function put(bytes: Uint8Array, type: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://x/skills/${SKILL_ID}/cover`, {
    method: "PUT",
    body: Uint8Array.from(bytes),
    headers: { "Content-Type": type, "Content-Length": String(bytes.byteLength), ...headers },
  });
}

describe("skill cover upload and removal", () => {
  test("the creator sets a video cover: stored under the skill, queued, and the old cover and poster retired", async () => {
    const { pool, skill, retired, jobs } = memoryPool();
    const storage = new MemoryGalleryStorage();
    const res = await createSkillCoverRoutes({ pool, storage }).putSkillCover(put(MP4_BYTES, "video/mp4"), creator);
    expect(res.status).toBe(200);
    expect(String(skill.cover_url)).toMatch(new RegExp(`^/skills/${SKILL_ID}/cover/[0-9a-f-]{36}\\.mp4$`));
    expect(skill.cover_poster_url).toBeNull();
    expect([...storage.objects.keys()]).toEqual([
      String(skill.cover_url).replace(`/skills/${SKILL_ID}/cover/`, `gallery/skills/${SKILL_ID}/`),
    ]);
    expect(jobs).toEqual([[SKILL_ID, skill.cover_url]]);
    expect(retired).toEqual([
      `gallery/skills/${SKILL_ID}/55555555-5555-4555-8555-555555555555.mp4`,
      `gallery/skills/${SKILL_ID}/66666666-6666-4666-8666-666666666666.webp`,
    ]);
    await expect(res.json()).resolves.toMatchObject({ skill: { id: SKILL_ID, cover_url: skill.cover_url } });
  });

  test("a platform admin may set an image cover; a still whose WebP already ran is not queued", async () => {
    const { pool, skill, jobs } = memoryPool();
    const res = await createSkillCoverRoutes({
      pool,
      storage: new MemoryGalleryStorage(),
      convertImage: async () => ({ ran: true, webp: null }),
    }).putSkillCover(put(PNG_BYTES, "image/png"), actor(MEMBER_ID, "admin"));
    expect(res.status).toBe(200);
    expect(String(skill.cover_url)).toMatch(/\.png$/);
    expect(jobs).toEqual([]);
  });

  test("a still whose upload-time WebP never ran keeps its original and is queued for the web copy", async () => {
    const { pool, skill, jobs } = memoryPool();
    const res = await createSkillCoverRoutes({
      pool,
      storage: new MemoryGalleryStorage(),
      convertImage: async () => ({ ran: false }),
    }).putSkillCover(put(PNG_BYTES, "image/png"), creator);
    expect(res.status).toBe(200);
    expect(String(skill.cover_url)).toMatch(/\.png$/);
    expect(jobs).toEqual([[SKILL_ID, skill.cover_url]]);
  });

  test("a teammate who is not the creator is refused before anything is stored", async () => {
    const storage = new MemoryGalleryStorage();
    await expect(
      createSkillCoverRoutes({ pool: memoryPool().pool, storage }).putSkillCover(
        put(MP4_BYTES, "video/mp4"),
        actor(MEMBER_ID),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(storage.objects.size).toBe(0);
  });

  test("a system skill cannot take a cover", async () => {
    const res = await createSkillCoverRoutes({
      pool: memoryPool({ source_kind: "system" }).pool,
      storage: new MemoryGalleryStorage(),
    }).putSkillCover(put(MP4_BYTES, "video/mp4"), creator);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ fields: { source_kind: "not_manual" } });
  });

  test("an oversized declared upload is a 413 with the limit", async () => {
    const res = await createSkillCoverRoutes({
      pool: memoryPool().pool,
      storage: new MemoryGalleryStorage(),
    }).putSkillCover(put(PNG_BYTES, "image/png", { "Content-Length": String(11 * 1024 * 1024) }), creator);
    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toEqual({ error: "payload_too_large", max_bytes: 10 * 1024 * 1024 });
  });

  test.each(["image/svg+xml", "text/html", ""])("refuses the %p type with a machine-readable code", async (type) => {
    const res = await createSkillCoverRoutes({
      pool: memoryPool().pool,
      storage: new MemoryGalleryStorage(),
    }).putSkillCover(put(PNG_BYTES, type), creator);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: "ValidationError",
      code: "VALIDATION_ERROR",
      message: "Unsupported image or video type",
      statusCode: 400,
      fields: { content_type: "unsupported" },
    });
  });

  test("bytes that are not the declared type are refused and removed", async () => {
    const { pool, skill } = memoryPool();
    const storage = new MemoryGalleryStorage();
    const res = await createSkillCoverRoutes({ pool, storage }).putSkillCover(put(PNG_BYTES, "video/mp4"), creator);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      message: "Uploaded media bytes do not match its declared type",
      fields: { content_type: "signature_mismatch" },
    });
    expect(storage.objects.size).toBe(0);
    expect(skill.cover_url).toBe(OLD_COVER);
  });

  test.each([
    {
      name: "a length that is not the body's",
      bytes: PNG_BYTES,
      headers: { "Content-Length": "999" },
      fields: { content_length: "mismatch" },
    },
    { name: "an empty body", bytes: new Uint8Array(), headers: { "Content-Length": "" }, fields: { size: "empty" } },
    {
      name: "an invalid length",
      bytes: PNG_BYTES,
      headers: { "Content-Length": "-1" },
      fields: { content_length: "invalid" },
    },
  ])("refuses $name with its code", async ({ bytes, headers, fields }) => {
    const res = await createSkillCoverRoutes({
      pool: memoryPool().pool,
      storage: new MemoryGalleryStorage(),
      convertImage: async () => ({ ran: true, webp: null }),
    }).putSkillCover(put(bytes, "image/png", headers), creator);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ code: "VALIDATION_ERROR", fields });
  });

  test("removing the cover clears both columns and retires both files", async () => {
    const { pool, skill, retired } = memoryPool();
    const res = await createSkillCoverRoutes({ pool, storage: new MemoryGalleryStorage() }).deleteSkillCover(
      new Request(`http://x/skills/${SKILL_ID}/cover`, { method: "DELETE" }),
      creator,
    );
    expect(res.status).toBe(200);
    expect([skill.cover_url, skill.cover_poster_url]).toEqual([null, null]);
    expect(retired).toHaveLength(2);
  });
});

describe("skill cover serving", () => {
  const storageWith = (url: string, bytes: Uint8Array) => {
    const storage = new MemoryGalleryStorage();
    storage.objects.set(url.replace(`/skills/${SKILL_ID}/cover/`, `gallery/skills/${SKILL_ID}/`), bytes);
    return storage;
  };
  const get = (url: string, init: RequestInit = {}) => new Request(`http://x${url}`, init);

  test("a public skill's cover is publicly cacheable, ranged, and typed by its own grammar", async () => {
    const { pool } = memoryPool({ visibility: "public" });
    const routes = createSkillCoverRoutes({ pool, storage: storageWith(OLD_COVER, MP4_BYTES) });
    const res = await routes.getSkillCoverAsset(get(OLD_COVER), anonymous);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("public");
    expect(res.headers.get("Content-Type")).toBe("video/mp4");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(MP4_BYTES);

    const ranged = await routes.getSkillCoverAsset(get(OLD_COVER, { headers: { Range: "bytes=0-3" } }), anonymous);
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("Content-Range")).toBe(`bytes 0-3/${MP4_BYTES.byteLength}`);
    const head = await routes.getSkillCoverAsset(get(OLD_COVER, { method: "HEAD" }), anonymous);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  test("a team skill's poster serves its teammates privately and is a 404 for anyone else", async () => {
    const routes = createSkillCoverRoutes({ pool: memoryPool().pool, storage: storageWith(OLD_POSTER, PNG_BYTES) });
    const res = await routes.getSkillCoverAsset(get(OLD_POSTER), actor(MEMBER_ID));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    await expect(routes.getSkillCoverAsset(get(OLD_POSTER), anonymous)).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      routes.getSkillCoverAsset(get(OLD_POSTER), { ...actor(MEMBER_ID), teamId: null }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test.each([
    `/skills/${SKILL_ID}/cover/77777777-7777-4777-8777-777777777777.mp4`,
    `/skills/${SKILL_ID}/cover/55555555-5555-4555-8555-555555555555.svg`,
    `/skills/${SKILL_ID}/cover/55555555-5555-4555-8555-555555555555.webm`,
  ])("a path that is not the row's cover or poster is a 404: %p", async (url) => {
    const { pool } = memoryPool({ visibility: "public" });
    await expect(
      createSkillCoverRoutes({ pool, storage: storageWith(url, MP4_BYTES) }).getSkillCoverAsset(get(url), creator),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
