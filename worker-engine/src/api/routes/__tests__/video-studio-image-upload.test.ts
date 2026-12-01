/**
 * Integration tests for the Video Studio two-phase image-upload routes.
 * Real-DB scoped: upload-complete inserts a `video_assets` row and the
 * storage driver write/head is exercised end-to-end.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { buildVideoAssetKey } from "@/storage/keys.ts";
import { drainVideoStorageCleanup } from "@/video-studio/video-storage-cleanup.ts";
import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../../__tests__/setup.ts";
import { createVideoStudioRoutes } from "../video-studio.ts";

const DB_AVAILABLE = await isDbReachable();

type RouteHandler = (req: Request, ctx: AuthContext) => Promise<Response>;
function mount(handler: RouteHandler, ctx: AuthContext): (req: Request) => Promise<Response> {
  return withErrorHandler((req: Request) => handler(req, ctx));
}

describe.skipIf(!DB_AVAILABLE)("Video Studio routes — two-phase image upload", () => {
  let pool: PgPool;
  let routes: ReturnType<typeof createVideoStudioRoutes>;
  let teamId: string;
  let userId: string;
  let auth: AuthContext;

  beforeAll(async () => {
    pool = await getTestPool();
    routes = createVideoStudioRoutes(pool as never);
    const u = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash)
       VALUES ('vsi-' || gen_random_uuid() || '@test.local', 'hash') RETURNING id`,
    );
    userId = u.rows[0]?.id as string;
    const t = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('vsi', 'vsi-' || gen_random_uuid()) RETURNING id`,
    );
    teamId = t.rows[0]?.id as string;
    auth = {
      userId,
      email: "vsi@test.local",
      name: "VSI User",
      userRole: "user",
      sessionToken: "session-token",
      teamId,
      teamName: "vsi",
      teamRole: "member",
    };
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM video_projects WHERE team_id = $1`, [teamId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await teardownPool();
  });

  function jsonReq(method: string, path: string, body?: unknown): Request {
    return new Request(`http://localhost${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  // Real PNG magic + minimal IHDR header — upload-complete sniffs the leading
  // bytes and rejects payloads whose declared mime_type doesn't match the
  // file signature. Tests that exercise the happy path need real bytes.
  function pngBytes(extraSize = 64): Uint8Array {
    const header = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const tail = new Uint8Array(extraSize);
    const out = new Uint8Array(header.byteLength + tail.byteLength);
    out.set(header, 0);
    out.set(tail, header.byteLength);
    return out;
  }

  async function createProject(): Promise<string> {
    const p = await pool.query<{ id: string }>(
      `INSERT INTO video_projects (team_id, created_by, title, platform, aspect_ratio, duration_target_seconds)
       VALUES ($1, $2, 'Img Project', 'tiktok', '9:16', 15) RETURNING id`,
      [teamId, userId],
    );
    const id = p.rows[0]?.id;
    if (!id) throw new Error("failed to create video project");
    return id;
  }

  async function cleanupRows(storagePath: string): Promise<number> {
    const result = await pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM video_storage_cleanup_jobs WHERE storage_path = $1`,
      [storagePath],
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  test("upload-init → stream → complete creates an uploaded_image asset", async () => {
    const projectId = await createProject();
    const bytes = pngBytes(120);

    const initRes = await mount(
      routes.imageUploadInit,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-init`, {
        mime_type: "image/png",
        size_bytes: bytes.byteLength,
        file_name: "frame.png",
      }),
    );
    expect(initRes.status).toBe(201);
    const init = (await initRes.json()) as { upload_id: string; put_url: string; storage_path: string };
    expect(init.upload_id).toMatch(/^[a-f0-9-]{36}$/);
    expect(init.put_url).toContain(`/images/${init.upload_id}/stream-upload`);

    const streamRes = await mount(
      routes.imageStreamUpload,
      auth,
    )(
      new Request(`http://localhost/video-projects/${projectId}/images/${init.upload_id}/stream-upload`, {
        method: "PUT",
        headers: { "Content-Type": "image/png", "Content-Length": String(bytes.byteLength) },
        body: bytes as BodyInit,
      }),
    );
    expect(streamRes.status).toBe(200);

    const completeRes = await mount(
      routes.imageUploadComplete,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-complete`, {
        upload_id: init.upload_id,
        mime_type: "image/png",
      }),
    );
    expect(completeRes.status).toBe(201);
    const complete = (await completeRes.json()) as {
      asset: { id: string; kind: string; mime_type: string; size_bytes: number; storage_path: string };
    };
    expect(complete.asset.id).toBe(init.upload_id);
    expect(complete.asset.kind).toBe("uploaded_image");
    expect(complete.asset.mime_type).toBe("image/png");
    expect(Number(complete.asset.size_bytes)).toBe(bytes.byteLength);
    expect(complete.asset.storage_path).toBe(init.storage_path);

    const row = await pool.query<{ kind: string; video_project_id: string }>(
      `SELECT kind, video_project_id FROM video_assets WHERE id = $1`,
      [init.upload_id],
    );
    expect(row.rows[0]?.kind).toBe("uploaded_image");
    expect(row.rows[0]?.video_project_id).toBe(projectId);
    expect(await cleanupRows(init.storage_path)).toBe(0);
  });

  test("upload-complete is idempotent on a replay", async () => {
    const projectId = await createProject();
    const bytes = pngBytes(56);

    const initRes = await mount(
      routes.imageUploadInit,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-init`, {
        mime_type: "image/png",
        size_bytes: bytes.byteLength,
      }),
    );
    const init = (await initRes.json()) as { upload_id: string };

    await mount(
      routes.imageStreamUpload,
      auth,
    )(
      new Request(`http://localhost/video-projects/${projectId}/images/${init.upload_id}/stream-upload`, {
        method: "PUT",
        headers: { "Content-Type": "image/png", "Content-Length": String(bytes.byteLength) },
        body: bytes as BodyInit,
      }),
    );

    const completeBody = { upload_id: init.upload_id, mime_type: "image/png" };
    const first = await mount(
      routes.imageUploadComplete,
      auth,
    )(jsonReq("POST", `/video-projects/${projectId}/images/upload-complete`, completeBody));
    expect(first.status).toBe(201);
    const second = await mount(
      routes.imageUploadComplete,
      auth,
    )(jsonReq("POST", `/video-projects/${projectId}/images/upload-complete`, completeBody));
    expect(second.status).toBe(200);

    const count = await pool.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM video_assets WHERE id = $1`, [
      init.upload_id,
    ]);
    expect(count.rows[0]?.n).toBe("1");
    const storagePath = buildVideoAssetKey({
      teamId,
      videoProjectId: projectId,
      assetId: init.upload_id,
      originalName: "image",
    });
    expect(await cleanupRows(storagePath)).toBe(0);
  });

  test("a stale high-attempt cleanup row for a completed upload retires without deleting authoritative bytes", async () => {
    const projectId = await createProject();
    const bytes = pngBytes(48);
    const initRes = await mount(
      routes.imageUploadInit,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-init`, {
        mime_type: "image/png",
        size_bytes: bytes.byteLength,
        file_name: "authoritative.png",
      }),
    );
    const init = (await initRes.json()) as { upload_id: string; storage_path: string };

    await mount(
      routes.imageStreamUpload,
      auth,
    )(
      new Request(`http://localhost/video-projects/${projectId}/images/${init.upload_id}/stream-upload`, {
        method: "PUT",
        headers: { "Content-Type": "image/png", "Content-Length": String(bytes.byteLength) },
        body: bytes as BodyInit,
      }),
    );
    const complete = await mount(
      routes.imageUploadComplete,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-complete`, {
        upload_id: init.upload_id,
        mime_type: "image/png",
      }),
    );
    expect(complete.status).toBe(201);

    // Isolate the drain assertion from cleanup rows left by other DB suites.
    await pool.query(`DELETE FROM video_storage_cleanup_jobs`);
    await pool.query(
      `INSERT INTO video_storage_cleanup_jobs (storage_path, attempts, next_attempt_at)
       VALUES ($1, 40, NOW())`,
      [init.storage_path],
    );
    const driver = getStorageDriver();
    expect(await driver.head(init.storage_path)).not.toBeNull();

    const result = await drainVideoStorageCleanup({ pool, driver, limit: 1 });

    expect(result).toEqual({ claimed: 1, deleted: 0, retired: 1, retried: 0 });
    expect(await cleanupRows(init.storage_path)).toBe(0);
    expect(await driver.head(init.storage_path)).not.toBeNull();
  });

  test("cleanup deletion and upload completion serialize so no asset can claim already-deleted bytes", async () => {
    const projectId = await createProject();
    const bytes = pngBytes(48);
    const uploadId = crypto.randomUUID();
    const storagePath = buildVideoAssetKey({
      teamId,
      videoProjectId: projectId,
      assetId: uploadId,
      originalName: "image",
    });
    const driver = getStorageDriver();
    await driver.put(storagePath, new Response(bytes as BodyInit).body as ReadableStream, {
      contentType: "image/png",
      sizeBytes: bytes.byteLength,
    });
    await pool.query(`INSERT INTO video_storage_cleanup_jobs (storage_path) VALUES ($1)`, [storagePath]);

    let signalDeleteStarted: (() => void) | undefined;
    const deleteStarted = new Promise<void>((resolve) => {
      signalDeleteStarted = resolve;
    });
    let allowDelete: (() => void) | undefined;
    const deleteAllowed = new Promise<void>((resolve) => {
      allowDelete = resolve;
    });
    const blockingDriver: StorageDriver = {
      kind: driver.kind,
      put: (key, stream, options) => driver.put(key, stream, options),
      getStream: (key, range) => driver.getStream(key, range),
      head: (key) => driver.head(key),
      copy: (sourceKey, destinationKey) => driver.copy(sourceKey, destinationKey),
      delete: async (path) => {
        signalDeleteStarted?.();
        await deleteAllowed;
        await driver.delete(path);
      },
    };

    const drainPromise = drainVideoStorageCleanup({ pool, driver: blockingDriver, limit: 1 });
    await deleteStarted;
    const completePromise = mount(
      routes.imageUploadComplete,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-complete`, {
        upload_id: uploadId,
        mime_type: "image/png",
      }),
    );
    const preReleaseOutcome = await Promise.race([
      completePromise.then(() => "completed" as const),
      Bun.sleep(100).then(() => "waiting" as const),
    ]);
    expect(preReleaseOutcome).toBe("waiting");

    allowDelete?.();
    expect(await drainPromise).toEqual({ claimed: 1, deleted: 1, retired: 0, retried: 0 });
    const complete = await completePromise;
    expect(complete.status).toBe(422);
    expect(await driver.head(storagePath)).toBeNull();
    const assets = await pool.query(`SELECT id FROM video_assets WHERE id = $1`, [uploadId]);
    expect(assets.rows).toHaveLength(0);
  });

  test("upload-complete rejects a declared MIME that doesn't match the streamed bytes", async () => {
    // Security: a caller streams PNG bytes then re-declares them as JPEG to
    // spoof the served Content-Type. The byte-signature sniff catches it.
    const projectId = await createProject();
    const bytes = pngBytes(40);
    const initRes = await mount(
      routes.imageUploadInit,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-init`, {
        mime_type: "image/png",
        size_bytes: bytes.byteLength,
      }),
    );
    const init = (await initRes.json()) as { upload_id: string };

    await mount(
      routes.imageStreamUpload,
      auth,
    )(
      new Request(`http://localhost/video-projects/${projectId}/images/${init.upload_id}/stream-upload`, {
        method: "PUT",
        headers: { "Content-Type": "image/png", "Content-Length": String(bytes.byteLength) },
        body: bytes as BodyInit,
      }),
    );

    const completeRes = await mount(
      routes.imageUploadComplete,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-complete`, {
        upload_id: init.upload_id,
        mime_type: "image/jpeg",
      }),
    );
    expect(completeRes.status).toBe(415);
    const json = (await completeRes.json()) as { mime_type: string; declared_mime_type: string };
    expect(json.mime_type).toBe("image/png");
    expect(json.declared_mime_type).toBe("image/jpeg");
    const storagePath = buildVideoAssetKey({
      teamId,
      videoProjectId: projectId,
      assetId: init.upload_id,
      originalName: "image",
    });
    expect(await cleanupRows(storagePath)).toBe(1);
    await pool.query(`DELETE FROM video_storage_cleanup_jobs WHERE storage_path = $1`, [storagePath]);
  });

  test("upload-complete rolls back both the asset claim and cleanup retirement when retirement fails", async () => {
    const projectId = await createProject();
    const bytes = pngBytes(56);
    const uploadId = crypto.randomUUID();
    const storagePath = buildVideoAssetKey({
      teamId,
      videoProjectId: projectId,
      assetId: uploadId,
      originalName: "image",
    });
    const triggerName = `fail_image_cleanup_${uploadId.replaceAll("-", "")}`;
    const functionName = `${triggerName}_fn`;

    await getStorageDriver().put(storagePath, new Response(bytes as BodyInit).body as ReadableStream, {
      contentType: "image/png",
      sizeBytes: bytes.byteLength,
    });
    await pool.query(`INSERT INTO video_storage_cleanup_jobs (storage_path) VALUES ($1)`, [storagePath]);
    await pool.query(`CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.storage_path = '${storagePath}' THEN RAISE EXCEPTION 'forced cleanup retirement failure'; END IF;
        RETURN OLD;
      END;
    $$`);
    await pool.query(
      `CREATE TRIGGER ${triggerName} BEFORE DELETE ON video_storage_cleanup_jobs FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
    );

    try {
      const res = await mount(
        routes.imageUploadComplete,
        auth,
      )(
        jsonReq("POST", `/video-projects/${projectId}/images/upload-complete`, {
          upload_id: uploadId,
          mime_type: "image/png",
        }),
      );
      expect(res.status).toBe(500);
      const assets = await pool.query(`SELECT id FROM video_assets WHERE id = $1`, [uploadId]);
      expect(assets.rows).toHaveLength(0);
      expect(await cleanupRows(storagePath)).toBe(1);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON video_storage_cleanup_jobs`);
      await pool.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
      await pool.query(`DELETE FROM video_storage_cleanup_jobs WHERE storage_path = $1`, [storagePath]);
      await getStorageDriver()
        .delete(storagePath)
        .catch(() => {});
    }
  });

  test("a non-image MIME is rejected with 415 at init and at complete", async () => {
    const projectId = await createProject();

    const initRes = await mount(
      routes.imageUploadInit,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-init`, {
        mime_type: "application/pdf",
        size_bytes: 1024,
      }),
    );
    expect(initRes.status).toBe(415);

    // SVG is image/* but excluded (XSS) — complete must also reject it.
    const completeRes = await mount(
      routes.imageUploadComplete,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-complete`, {
        upload_id: crypto.randomUUID(),
        mime_type: "image/svg+xml",
      }),
    );
    expect(completeRes.status).toBe(415);
  });

  test("an oversized declared upload is rejected with 413 at init", async () => {
    const projectId = await createProject();
    const initRes = await mount(
      routes.imageUploadInit,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-init`, {
        mime_type: "image/png",
        size_bytes: 100 * 1024 * 1024 * 1024, // 100 GiB — over the 1 GiB cap
      }),
    );
    expect(initRes.status).toBe(413);
    const json = (await initRes.json()) as { error: string; max_bytes: number };
    expect(json.error).toBe("payload_too_large");
    expect(json.max_bytes).toBeGreaterThan(0);

    // No asset row exists for an init that never streamed bytes.
    const orphans = await pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM video_assets WHERE video_project_id = $1`,
      [projectId],
    );
    expect(orphans.rows[0]?.n).toBe("0");
  });

  test("upload-init rejects a non-positive size_bytes with a 400", async () => {
    const projectId = await createProject();
    const res = await mount(
      routes.imageUploadInit,
      auth,
    )(jsonReq("POST", `/video-projects/${projectId}/images/upload-init`, { mime_type: "image/png", size_bytes: 0 }));
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("size_bytes must be a positive integer");
  });

  test("stream-upload rejects a Content-Length over the cap with a 413", async () => {
    const projectId = await createProject();
    const uploadId = crypto.randomUUID();
    const res = await mount(
      routes.imageStreamUpload,
      auth,
    )(
      new Request(`http://localhost/video-projects/${projectId}/images/${uploadId}/stream-upload`, {
        method: "PUT",
        headers: { "Content-Type": "image/png", "Content-Length": String(100 * 1024 * 1024 * 1024) },
        body: new Uint8Array(8),
      }),
    );
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe("payload_too_large");
  });

  test("stream-upload returns 413 when the streamed bytes exceed the declared length", async () => {
    const projectId = await createProject();
    const uploadId = crypto.randomUUID();
    // Declare 4 bytes, send 64 — the driver's size cap trips, surfacing as 413.
    const res = await mount(
      routes.imageStreamUpload,
      auth,
    )(
      new Request(`http://localhost/video-projects/${projectId}/images/${uploadId}/stream-upload`, {
        method: "PUT",
        headers: { "Content-Type": "image/png", "Content-Length": "4" },
        body: new Uint8Array(64),
      }),
    );
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe("payload_too_large");
  });

  test("upload-complete rejects a non-UUID upload_id with a 400", async () => {
    const projectId = await createProject();
    const res = await mount(
      routes.imageUploadComplete,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-complete`, {
        upload_id: "not-a-uuid",
        mime_type: "image/png",
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("upload_id must be a UUID");
  });

  test("upload-complete 422s when no bytes were streamed for the upload", async () => {
    const projectId = await createProject();
    const res = await mount(
      routes.imageUploadComplete,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-complete`, {
        upload_id: crypto.randomUUID(),
        mime_type: "image/png",
      }),
    );
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe("bytes_not_found");
  });

  // Minimal ISO BMFF ftyp header (isom brand) — sniffed as mp4-family bytes.
  function mp4Bytes(extraSize = 64): Uint8Array {
    const header = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00,
    ]);
    const out = new Uint8Array(header.byteLength + extraSize);
    out.set(header, 0);
    return out;
  }

  async function runTwoPhaseUpload(projectId: string, mimeType: string, bytes: Uint8Array): Promise<Response> {
    const initRes = await mount(
      routes.imageUploadInit,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-init`, {
        mime_type: mimeType,
        size_bytes: bytes.byteLength,
      }),
    );
    expect(initRes.status).toBe(201);
    const init = (await initRes.json()) as { upload_id: string };
    const streamRes = await mount(
      routes.imageStreamUpload,
      auth,
    )(
      new Request(`http://localhost/video-projects/${projectId}/images/${init.upload_id}/stream-upload`, {
        method: "PUT",
        headers: { "Content-Type": mimeType, "Content-Length": String(bytes.byteLength) },
        body: bytes as BodyInit,
      }),
    );
    expect(streamRes.status).toBe(200);
    return mount(
      routes.imageUploadComplete,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-complete`, {
        upload_id: init.upload_id,
        mime_type: mimeType,
      }),
    );
  }

  test("a video/mp4 upload creates an uploaded_video asset", async () => {
    const projectId = await createProject();
    const completeRes = await runTwoPhaseUpload(projectId, "video/mp4", mp4Bytes());
    expect(completeRes.status).toBe(201);
    const complete = (await completeRes.json()) as { asset: { kind: string; mime_type: string } };
    expect(complete.asset.kind).toBe("uploaded_video");
    expect(complete.asset.mime_type).toBe("video/mp4");
  });

  test("an audio/wav upload creates an uploaded_audio asset", async () => {
    const projectId = await createProject();
    const wav = new Uint8Array(64);
    wav.set([0x52, 0x49, 0x46, 0x46, 0x38, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45], 0); // RIFF....WAVE
    const completeRes = await runTwoPhaseUpload(projectId, "audio/wav", wav);
    expect(completeRes.status).toBe(201);
    const complete = (await completeRes.json()) as { asset: { kind: string; mime_type: string } };
    expect(complete.asset.kind).toBe("uploaded_audio");
    expect(complete.asset.mime_type).toBe("audio/wav");
  });

  test("mp4 bytes may complete as audio/mp4 (ambiguous ISO BMFF container)", async () => {
    const projectId = await createProject();
    const completeRes = await runTwoPhaseUpload(projectId, "audio/mp4", mp4Bytes());
    expect(completeRes.status).toBe(201);
    const complete = (await completeRes.json()) as { asset: { kind: string } };
    expect(complete.asset.kind).toBe("uploaded_audio");
  });

  test("upload-init rejects an audio upload over the 64MB audio cap with the audio max_bytes", async () => {
    const projectId = await createProject();
    const initRes = await mount(
      routes.imageUploadInit,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-init`, {
        mime_type: "audio/mpeg",
        size_bytes: 65 * 1024 * 1024,
      }),
    );
    expect(initRes.status).toBe(413);
    expect(((await initRes.json()) as { max_bytes: number }).max_bytes).toBe(64 * 1024 * 1024);
  });

  test("upload-init rejects a video upload over the 512MB video cap", async () => {
    const projectId = await createProject();
    const initRes = await mount(
      routes.imageUploadInit,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-init`, {
        mime_type: "video/mp4",
        size_bytes: 513 * 1024 * 1024,
      }),
    );
    expect(initRes.status).toBe(413);
    expect(((await initRes.json()) as { max_bytes: number }).max_bytes).toBe(512 * 1024 * 1024);
  });

  test("upload-init still rejects disallowed video/audio MIMEs with 415", async () => {
    const projectId = await createProject();
    for (const mimeType of ["video/x-msvideo", "audio/ogg"]) {
      const initRes = await mount(
        routes.imageUploadInit,
        auth,
      )(
        jsonReq("POST", `/video-projects/${projectId}/images/upload-init`, {
          mime_type: mimeType,
          size_bytes: 1024,
        }),
      );
      expect(initRes.status).toBe(415);
    }
  });

  test("upload-complete rejects a video declaration over non-video bytes", async () => {
    const projectId = await createProject();
    const completeRes = await runTwoPhaseUpload(projectId, "video/mp4", pngBytes(40));
    expect(completeRes.status).toBe(415);
    const json = (await completeRes.json()) as { mime_type: string; declared_mime_type: string };
    expect(json.mime_type).toBe("image/png");
    expect(json.declared_mime_type).toBe("video/mp4");
    await pool.query(`DELETE FROM video_storage_cleanup_jobs`);
  });

  test("upload-complete 422s when the streamed object is zero bytes", async () => {
    const projectId = await createProject();
    const uploadId = crypto.randomUUID();
    const storagePath = buildVideoAssetKey({
      teamId,
      videoProjectId: projectId,
      assetId: uploadId,
      originalName: "image",
    });
    // A 0-byte object exists — head() reports size 0, which fails the
    // positive-size check and yields a 422 rather than inserting a row.
    await getStorageDriver().put(storagePath, new Response(new Uint8Array(0)).body as ReadableStream, {
      contentType: "image/png",
      sizeBytes: 0,
    });
    const res = await mount(
      routes.imageUploadComplete,
      auth,
    )(
      jsonReq("POST", `/video-projects/${projectId}/images/upload-complete`, {
        upload_id: uploadId,
        mime_type: "image/png",
      }),
    );
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe("bytes_not_found");
  });
});
