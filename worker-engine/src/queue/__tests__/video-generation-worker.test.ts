import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { installStubFfmpeg, STUB_JPEG_DATA_URI } from "@/tools/imagegen/__tests__/stub-ffmpeg.ts";
import { MAX_INLINE_IMAGE_REQUEST_BYTES } from "@/tools/imagegen/local-image-resolver.ts";
import type { PollVideoResponse, SubmitVideoResponse } from "@/tools/imagegen/openrouter-video-client.ts";
import type { FfmpegResult } from "../video-export.ts";
import {
  defaultVideoGenConcurrency,
  startVideoGenerationWorker,
  VIDEO_SIZE_BY_ASPECT,
  type VideoWorkerImageClient,
  type VideoWorkerReviewClient,
  type VideoWorkerVideoClient,
} from "../video-generation-worker.ts";

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

type QueuedJob = Record<string, unknown>;

function makeFakePool(opts: {
  job: QueuedJob | null;
  cleanupJob?: { id: string; storage_path: string; attempts: number };
  clipSequenceConfig?: Record<string, unknown>;
  clipAssets?: Array<{ id: string; storage_path: string; duration_seconds?: number }>;
  videoNodeOrder?: string[];
  referenceAsset?: { storage_path: string; mime_type: string };
  jobStatus?: string;
  jobMissing?: boolean;
  cancelAfterMs?: number;
  cancelWhen?: () => boolean;
  cancelAtCompletion?: boolean;
  assetInsertError?: boolean;
  usageSessionIds?: string[];
  /** The team's media ceiling. Absent/null in either category means unrestricted. */
  teamMediaPolicy?: { image?: string[] | null; video?: string[] | null };
  usageAlreadyRecorded?: boolean;
  usageInsertError?: boolean;
  attemptsAtCompletion?: number;
  currentAttempts?: () => number;
  reviewRequiredContent?: string | null;
  reviewFacts?: {
    duration_seconds: number | null;
    storage_path: string;
    metadata: Record<string, unknown>;
    platform: string;
    aspect_ratio: string;
    duration_target_seconds: number;
    brand_notes: string | null;
    objective: string | null;
  };
}): { pool: PgPool; queries: RecordedQuery[]; getJobUpdates: () => RecordedQuery[] } {
  const queries: RecordedQuery[] = [];
  let claimed = false;
  let cleanupClaimed = false;
  let pendingCleanupPath: string | null = null;
  let cancelledAtCompletion = false;
  const insertedGeneratedAssets: Array<{ id: string; node_id: string }> = [];
  const startedAt = Date.now();

  const isCancelled = (): boolean =>
    opts.jobStatus === "cancelled" ||
    cancelledAtCompletion ||
    opts.cancelWhen?.() === true ||
    (opts.cancelAfterMs !== undefined && Date.now() - startedAt >= opts.cancelAfterMs);

  const query = async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    const text = sql.replace(/\s+/g, " ").trim();

    if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }
    // The team media allowlist, read once per job immediately before the
    // provider submit. Unrestricted by default so every test that is not about
    // model policy behaves exactly as it did before the ceiling existed; a
    // test opts in with `teamMediaPolicy` to prove a refusal. The row must
    // EXIST either way: `loadTeamMediaPolicy` treats a missing team as an
    // unreadable policy and refuses, rather than inventing a permissive one.
    if (text.includes("allowed_image_models, allowed_video_models FROM teams")) {
      return {
        rows: [
          {
            allowed_image_models: opts.teamMediaPolicy?.image ?? null,
            allowed_video_models: opts.teamMediaPolicy?.video ?? null,
          },
        ],
        rowCount: 1,
      };
    }
    // Billing attribution: no bound agent chat by default, so tests that don't
    // opt in behave exactly as before this path existed.
    if (text.includes("FROM video_project_agent_tasks")) {
      const rows = (opts.usageSessionIds ?? []).map((session_id) => ({ session_id }));
      return { rows, rowCount: rows.length };
    }
    if (text.includes("INSERT INTO usage_records")) {
      if (opts.usageInsertError) throw new Error("usage_records write failed");
      return { rows: [], rowCount: opts.usageAlreadyRecorded ? 0 : 1 };
    }
    if (text.includes("video_storage_cleanup_jobs") && text.includes("FOR UPDATE SKIP LOCKED")) {
      const cleanupJob =
        opts.cleanupJob ??
        (pendingCleanupPath ? { id: "uploaded-cleanup", storage_path: pendingCleanupPath, attempts: 1 } : null);
      if (cleanupClaimed || !cleanupJob) return { rows: [], rowCount: 0 };
      cleanupClaimed = true;
      return { rows: [cleanupJob], rowCount: 1 };
    }
    if (text.includes("FOR UPDATE SKIP LOCKED")) {
      if (claimed || !opts.job) return { rows: [], rowCount: 0 };
      claimed = true;
      return { rows: [{ attempts: 1, ...opts.job }], rowCount: 1 };
    }
    if (text.startsWith("SELECT status, attempts FROM video_generation_jobs")) {
      if (opts.cancelAtCompletion && text.includes("FOR UPDATE")) cancelledAtCompletion = true;
      if (opts.jobMissing) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            status: isCancelled() ? "cancelled" : (opts.jobStatus ?? "running"),
            attempts:
              (text.includes("FOR UPDATE") ? opts.attemptsAtCompletion : undefined) ?? opts.currentAttempts?.() ?? 1,
          },
        ],
        rowCount: 1,
      };
    }
    if (text.startsWith("SELECT graph_revision FROM video_projects") && text.includes("FOR UPDATE")) {
      return { rows: [{ graph_revision: 0 }], rowCount: 1 };
    }
    if (text.startsWith("UPDATE video_projects") && text.includes("graph_revision = graph_revision + 1")) {
      return { rows: [{ graph_revision: 1 }], rowCount: 1 };
    }
    if (text.includes("node_type = 'clip_sequence'")) {
      return {
        rows: [
          {
            id: "seq-node",
            config: opts.clipSequenceConfig ?? {},
            source_node_ids: opts.videoNodeOrder ?? ["node-1"],
          },
        ],
        rowCount: 1,
      };
    }
    if (text.includes("FROM video_assets") && text.includes("node_id = ANY")) {
      return { rows: insertedGeneratedAssets, rowCount: insertedGeneratedAssets.length };
    }
    if (text.includes("FROM video_assets") && text.includes("id = ANY")) {
      return { rows: opts.clipAssets ?? [], rowCount: (opts.clipAssets ?? []).length };
    }
    if (text.includes("FROM video_assets") && text.includes("storage_path") && text.includes("mime_type")) {
      const row = opts.referenceAsset;
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (text.startsWith("SELECT 1 FROM video_assets") && text.includes("LIMIT 1")) {
      return { rows: [], rowCount: 0 };
    }
    if (text.startsWith("INSERT INTO video_storage_cleanup_jobs")) {
      pendingCleanupPath = (params[0] as string[] | undefined)?.[0] ?? null;
      cleanupClaimed = false;
      return { rows: [], rowCount: pendingCleanupPath ? 1 : 0 };
    }
    if (text.startsWith("DELETE FROM video_storage_cleanup_jobs")) {
      pendingCleanupPath = null;
      return { rows: [], rowCount: 1 };
    }
    // review job: asset + project facts JOIN
    if (text.includes("FROM video_assets a JOIN video_projects p")) {
      return { rows: opts.reviewFacts ? [opts.reviewFacts] : [], rowCount: opts.reviewFacts ? 1 : 0 };
    }
    if (text.startsWith("WITH target_asset AS")) {
      return { rows: [{ required_content: opts.reviewRequiredContent ?? null }], rowCount: 1 };
    }
    if (text.includes("provider_job_id = $2") && text.includes("provider_job_id IS NULL")) {
      return { rows: isCancelled() ? [] : [{ provider_job_id: params[1] }], rowCount: isCancelled() ? 0 : 1 };
    }
    if (text.includes("SET status = 'polling'")) {
      return { rows: [], rowCount: isCancelled() || params[3] !== (opts.currentAttempts?.() ?? 1) ? 0 : 1 };
    }
    // Poll-loop heartbeat: extends the lease only while this claim is still current.
    if (text.startsWith("UPDATE video_generation_jobs SET lease_expires_at")) {
      const status = isCancelled() ? "cancelled" : (opts.jobStatus ?? "running");
      const current =
        !opts.jobMissing &&
        (status === "running" || status === "polling") &&
        (opts.currentAttempts?.() ?? 1) === params[1];
      return current ? { rows: [{ id: params[0] }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    // completion UPDATE runs after the lock-protected cancellation check, so
    // it only ever lands on non-cancelled rows.
    if (text.includes("SET status = 'completed'")) {
      return { rows: [], rowCount: 1 };
    }
    if (
      text.startsWith("UPDATE video_generation_jobs") &&
      (text.includes("status = 'failed'") ||
        text.includes("status = 'expired'") ||
        text.includes("status = 'ambiguous'"))
    ) {
      const expectedAttempt = params[text.includes("status = 'failed'") ? 3 : 2];
      return { rows: [], rowCount: isCancelled() || (opts.currentAttempts?.() ?? 1) !== expectedAttempt ? 0 : 1 };
    }
    // asset INSERT — optionally throws to exercise the transaction rollback
    if (text.includes("INSERT INTO video_assets")) {
      if (opts.assetInsertError) throw new Error("duplicate key value violates unique constraint");
      if (params[3] === "generated_clip" && typeof params[0] === "string" && typeof params[2] === "string") {
        insertedGeneratedAssets.push({ id: params[0], node_id: params[2] });
      }
      return { rows: [], rowCount: 1 };
    }
    // all other UPDATE/INSERT writes
    return { rows: [], rowCount: 1 };
  };

  const connect = async () => ({ query, release: () => {} });
  const pool = { query, connect } as unknown as PgPool;
  return { pool, queries, getJobUpdates: () => queries.filter((q) => q.sql.includes("video_generation_jobs")) };
}

const fakeRedis = { publish: async () => 1 } as unknown as import("ioredis").default;

function makeFakeDriver(deletedKeys: string[] = []): StorageDriver {
  return {
    kind: "local",
    put: async () => ({ etag: "fake-etag" }),
    getStream: async () => new Response(Buffer.from("clipbytes")).body as ReadableStream,
    head: async () => null,
    delete: async (key) => {
      deletedKeys.push(key);
    },
    copy: async () => {},
  };
}

async function waitForStatus(
  getUpdates: () => RecordedQuery[],
  status: "completed" | "failed" | "ambiguous" | "expired",
  timeoutMs = 3000,
): Promise<RecordedQuery> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const hit = getUpdates().find((q) => q.sql.includes(`status = '${status}'`));
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`worker never wrote status='${status}'`);
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("worker never reached the expected condition");
}

function imageClientStub(): VideoWorkerImageClient {
  return {
    generateImage: mock(async () => ({
      image_data: "data:image/png;base64,aGVsbG8=",
      model: "stub-image",
      cost_usd: 0.01,
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })),
    editImage: mock(async () => ({
      image_data: "data:image/png;base64,aGVsbG8=",
      model: "stub-image",
      cost_usd: 0.02,
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })),
  };
}

function videoClientStub(over: Partial<VideoWorkerVideoClient> = {}): VideoWorkerVideoClient {
  return {
    submitVideoJob: mock(async () => ({
      id: "provider-job-1",
      polling_url: "videos/provider-job-1",
      status: "pending" as const,
    })),
    pollVideoJob: mock(async () => ({
      id: "provider-job-1",
      polling_url: "videos/provider-job-1",
      status: "completed" as const,
      unsigned_urls: ["https://cdn.test/clip.mp4"],
      usage: { cost: 0.5 },
    })),
    downloadVideoContent: mock(
      async () =>
        new Uint8Array([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00])
          .buffer,
    ),
    ...over,
  };
}

function reviewClientStub(verdict: "PASS" | "NEEDS_WORK" | "FAILED" = "PASS"): VideoWorkerReviewClient {
  const finding = { status: "OK" as const, rationale: "stub" };
  return {
    scoreVideoQuality: mock(async () => ({
      hook: finding,
      message_clarity: finding,
      visual_consistency: finding,
      cta: finding,
      platform_compliance: finding,
      safe_zones: finding,
      required_content: finding,
      requested_motion: finding,
      continuity: finding,
      confidence: 0.95,
      overall_verdict: verdict,
      summary: "stub review",
      review_mode: "visual" as const,
      evidence_frames: [0, 2.5, 5, 7.5, 9.96].map((at_seconds) => ({ at_seconds })),
    })),
  };
}

function frameSamplerStub() {
  return mock(async () =>
    [0, 2.5, 5, 7.5, 9.96].map((atSeconds) => ({
      mediaType: "image/jpeg" as const,
      dataBase64: "AQID",
      atSeconds,
    })),
  );
}

const okFfmpeg = async (): Promise<FfmpegResult> => ({ exitCode: 0, stderr: "" });

// Every worker process claims from the same table, and a submit 429 fails the
// user's job, so more workers must not multiply the default provider load.
describe("defaultVideoGenConcurrency", () => {
  test.each([
    [1, 2, 2],
    [2, 1, 2],
    [5, 1, 5],
    [6, 1, 6],
  ])("WORKER_REPLICAS=%d runs %d per process, %d across the fleet", (replicas, perProcess, fleet) => {
    expect(defaultVideoGenConcurrency(replicas)).toBe(perProcess);
    expect(replicas * defaultVideoGenConcurrency(replicas)).toBe(fleet);
  });

  test("a missing or nonsense replica count keeps the single-worker default", () => {
    expect(defaultVideoGenConcurrency(0)).toBe(2);
    expect(defaultVideoGenConcurrency(-3)).toBe(2);
  });
});

describe("video-generation-worker", () => {
  let started: { shutdown(): Promise<void> } | null = null;

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY ??= "test-key";
  });
  afterEach(async () => {
    if (started) await started.shutdown();
    started = null;
  });

  function baseJob(over: QueuedJob): QueuedJob {
    return {
      id: "job-1",
      video_project_id: "proj-1",
      node_id: "node-1",
      team_id: "00000000-0000-0000-0000-000000000001",
      model: null,
      provider_job_id: null,
      status: "queued",
      aspect_ratio: "9:16",
      // The claim SQL always RETURNs this column — null unless a revision spawned the job.
      source_video_comment_id: null,
      ...over,
    };
  }

  test("drains durable storage cleanup during normal polling without provider calls", async () => {
    const deletedKeys: string[] = [];
    const { pool, queries } = makeFakePool({
      job: null,
      cleanupJob: {
        id: "cleanup-1",
        storage_path: "teams/t/video-projects/p/assets/orphan.mp4",
        attempts: 1,
      },
    });
    const video = videoClientStub();
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(deletedKeys),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    const deadline = Date.now() + 1_000;
    while (deletedKeys.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(deletedKeys).toEqual(["teams/t/video-projects/p/assets/orphan.mp4"]);
    expect(queries.some((entry) => entry.sql.includes("DELETE FROM video_storage_cleanup_jobs"))).toBe(true);
    expect((video.submitVideoJob as ReturnType<typeof mock>).mock.calls.length).toBe(0);
    expect((video.pollVideoJob as ReturnType<typeof mock>).mock.calls.length).toBe(0);
  });

  test("processes a video job to completion (image-to-video) and meters cost", async () => {
    const published: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const recordingRedis = {
      publish: async (_channel: string, message: string) => {
        published.push(JSON.parse(message) as { type: string; payload: Record<string, unknown> });
        return 1;
      },
    } as unknown as import("ioredis").default;
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left", imageUrl: "https://cdn.test/key.png" } }),
    });
    const video = videoClientStub();
    video.submitVideoJob = mock(async () => {
      expect(
        queries.some((q) => q.sql.includes("provider_job_id = $2") && q.sql.includes("provider_job_id IS NULL")),
      ).toBe(true);
      return { id: "provider-job-1", polling_url: "videos/provider-job-1", status: "pending" as const };
    });
    started = startVideoGenerationWorker({
      pool,
      redis: recordingRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    const done = await waitForStatus(getJobUpdates, "completed");
    expect(done.params).toContain(0.5);

    // image-to-video: the imageUrl was forwarded to submit
    const submitArgs = (video.submitVideoJob as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
      imageUrl?: string;
      size?: string;
    };
    expect(submitArgs.imageUrl).toBe("https://cdn.test/key.png");
    // the project's 9:16 aspect reaches the provider as a vertical frame size,
    // not the silent 16:9/720p default.
    expect(submitArgs.size).toBe("1080x1920");

    // provider_job_id was persisted with status='polling' BEFORE the poll (restart-resume)
    const pollingWrite = queries.find((q) => q.sql.includes("status = 'polling'") && q.sql.includes("provider_job_id"));
    expect(pollingWrite).toBeTruthy();

    // a generated_clip asset row was inserted
    expect(queries.some((q) => q.sql.includes("INSERT INTO video_assets") && q.params.includes("generated_clip"))).toBe(
      true,
    );
    const storageLock = queries.find(
      (q) => q.sql.includes("pg_advisory_xact_lock") && q.params[0]?.toString().startsWith("video-storage-cleanup:"),
    );
    const assetInsert = queries.find(
      (q) => q.sql.includes("INSERT INTO video_assets") && q.params.includes("generated_clip"),
    );
    expect(storageLock).toBeTruthy();
    expect(queries.indexOf(storageLock as RecordedQuery)).toBeLessThan(queries.indexOf(assetInsert as RecordedQuery));

    const appendQuery = queries.find(
      (q) => q.sql.includes("UPDATE video_graph_nodes") && q.sql.includes("clipsCurated"),
    );
    expect(appendQuery).toBeTruthy();
    expect(appendQuery?.params[0]).toBe("proj-1");
    // Scene-keyed write targets the SEQUENCE node and carries the full computed
    // clipAssetIds (replace-or-insert in JS via placeSceneClipInSequence), and
    // marks the sequence curated so a stale autosave can't revert it.
    expect(appendQuery?.params[1]).toBe("seq-node");
    const idsParam = JSON.parse(String(appendQuery?.params[2])) as string[];
    expect(Array.isArray(idsParam)).toBe(true);
    expect(idsParam).toHaveLength(1);
    expect(typeof idsParam[0]).toBe("string");
    expect(
      queries.some(
        (q) => q.sql.includes("UPDATE video_projects") && q.sql.includes("graph_revision = graph_revision + 1"),
      ),
    ).toBe(true);
    // Server-originated graph change: no client save to echo, so the origin id
    // is null and the client still treats this as a remote change.
    expect(published.find((event) => event.type === "video_graph_updated")?.payload).toEqual({
      video_project_id: "proj-1",
      current_revision: 1,
      focus_shot_id: "node-1",
      origin_client_mutation_id: null,
    });
  });

  for (const scenario of ["cancelled", "reclaimed"] as const) {
    test(`never publishes a canonical take after ${scenario} during download`, async () => {
      const { pool, queries } = makeFakePool({
        cancelAtCompletion: scenario === "cancelled",
        attemptsAtCompletion: scenario === "reclaimed" ? 2 : 1,
        job: baseJob({
          job_type: "video",
          video_project_id: null,
          project_id: "project-1",
          input: { prompt: "pan left" },
        }),
      });
      const writer = mock(async () => ({
        fileId: "file",
        path: "take",
        created: true,
        versionId: "v",
        storagePath: "k",
        sizeBytes: 1,
      }));
      const events: unknown[] = [];
      started = startVideoGenerationWorker({
        pool,
        redis: {
          publish: async (_channel: string, event: string) => {
            events.push(event);
            return 1;
          },
        } as never,
        openrouterApiKey: "test-key",
        imageGenModel: "stub-image",
        videoGenModel: "stub-video",
        pollIntervalMs: 20,
        driver: makeFakeDriver(),
        imageClient: imageClientStub(),
        videoClient: videoClientStub(),
        canonicalTakeWriter: writer,
      });
      await waitForCondition(() => queries.some((q) => q.sql === "ROLLBACK"));
      expect(writer).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect(queries.some((q) => q.sql.includes("INSERT INTO usage_records"))).toBe(false);
    });
  }

  for (const terminal of ["failed", "expired", "ambiguous"] as const) {
    test(`a reclaimed claim emits no ${terminal} event or usage`, async () => {
      let attempts = 1;
      const { pool, queries } = makeFakePool({
        currentAttempts: () => attempts,
        job: baseJob({ job_type: "video", input: { prompt: "pan left" } }),
      });
      const videoClient = videoClientStub();
      videoClient.pollVideoJob = async () => {
        attempts = 2;
        if (terminal === "expired") throw new Error("OpenRouter video generation expired: gone");
        if (terminal === "failed") throw new Error("OpenRouter video generation failed: rejected");
        throw new Error("network disconnected");
      };
      const events: unknown[] = [];
      started = startVideoGenerationWorker({
        pool,
        redis: {
          publish: async (_channel: string, event: string) => {
            events.push(event);
            return 1;
          },
        } as never,
        openrouterApiKey: "test-key",
        imageGenModel: "stub-image",
        videoGenModel: "stub-video",
        pollIntervalMs: 20,
        driver: makeFakeDriver(),
        imageClient: imageClientStub(),
        videoClient,
      });
      await waitForCondition(() => queries.some((q) => q.sql.includes(`status = '${terminal}'`)));
      expect(events).toEqual([]);
      expect(queries.some((q) => q.sql.includes("INSERT INTO usage_records"))).toBe(false);
    });
  }

  for (const jobType of ["image", "video", "export", "review"] as const) {
    test(`reclaimed ${jobType} completion cannot mutate assets, graph, Files mirror, or events`, async () => {
      const { pool, queries } = makeFakePool({
        attemptsAtCompletion: 2,
        job: baseJob({ job_type: jobType, input: { prompt: "A product launch", assetId: "final-1" } }),
        clipSequenceConfig: { clipAssetIds: ["clip-a"] },
        clipAssets: [{ id: "clip-a", storage_path: "clip-a.mp4", duration_seconds: 4 }],
        reviewFacts: {
          duration_seconds: 4,
          storage_path: "final-1.mp4",
          metadata: { clip_count: 1 },
          platform: "tiktok",
          aspect_ratio: "9:16",
          duration_target_seconds: 4,
          brand_notes: null,
          objective: null,
        },
      });
      const events: unknown[] = [];
      started = startVideoGenerationWorker({
        pool,
        redis: {
          publish: async (_channel: string, event: string) => {
            events.push(event);
            return 1;
          },
        } as never,
        openrouterApiKey: "test-key",
        imageGenModel: "stub-image",
        videoGenModel: "stub-video",
        pollIntervalMs: 20,
        driver: makeFakeDriver(),
        imageClient: imageClientStub(),
        videoClient: videoClientStub(),
        reviewClient: reviewClientStub("NEEDS_WORK"),
        frameSampler: frameSamplerStub(),
        ffmpegRunner: async (args) => {
          const path = args.at(-1);
          if (typeof path === "string") await Bun.write(path, "synthetic export");
          return okFfmpeg();
        },
      });
      await waitForCondition(() => queries.some((q) => q.sql === "ROLLBACK"));
      await started.shutdown();
      started = null;
      expect(
        queries.some((q) => q.sql.includes("INSERT INTO video_assets") || q.sql.includes("UPDATE video_assets")),
      ).toBe(false);
      expect(
        queries.some(
          (q) => q.sql.includes("final_export_asset_id") || q.sql.includes("graph_revision = graph_revision + 1"),
        ),
      ).toBe(false);
      expect(queries.some((q) => q.sql.includes("vp.title AS title"))).toBe(false);
      expect(events).toEqual([]);
    });
  }

  test("retains a late submission receipt without allowing the stale claim to poll or publish", async () => {
    let attempts = 1;
    const { pool, queries } = makeFakePool({
      currentAttempts: () => attempts,
      job: baseJob({ job_type: "video", input: { prompt: "Slow camera pan" } }),
    });
    const videoClient = videoClientStub();
    videoClient.submitVideoJob = mock(async () => {
      attempts = 2;
      return {
        id: "late-provider-receipt",
        polling_url: "videos/late-provider-receipt",
        status: "in_progress" as const,
      };
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient,
    });
    await waitForCondition(() =>
      queries.some((q) => q.sql.includes("SET provider_job_id = $2") && q.params[1] === "late-provider-receipt"),
    );
    expect(videoClient.submitVideoJob).toHaveBeenCalledTimes(1);
    expect(videoClient.pollVideoJob).not.toHaveBeenCalled();
    expect(videoClient.downloadVideoContent).not.toHaveBeenCalled();
    const receipt = queries.find(
      (q) => q.sql.includes("SET provider_job_id = $2") && q.params[1] === "late-provider-receipt",
    );
    expect(receipt?.params[2]).toBe("submission-reserved:job-1");
    expect(receipt?.sql).not.toContain("SET status");
  });

  test("forwards first/last frame and reference image inputs to capable video models", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({
        job_type: "video",
        model: "bytedance/seedance-2.0-fast",
        input: {
          prompt: "build a modular house from AI construction parts",
          firstFrameAssetId: "first-frame-asset",
          lastFrameAssetId: "last-frame-asset",
          referenceImageAssetIds: ["reference-asset-1", "reference-asset-2"],
          seconds: 6,
        },
      }),
      referenceAsset: { storage_path: "asset.png", mime_type: "image/png" },
    });
    const video = videoClientStub();
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    await waitForStatus(getJobUpdates, "completed");

    const dataUrl = "data:image/png;base64,Y2xpcGJ5dGVz";
    const submitArgs = (video.submitVideoJob as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
      firstFrameUrl?: string;
      lastFrameUrl?: string;
      referenceImageUrls?: string[];
      seconds?: number;
      size?: string;
    };
    expect(submitArgs.firstFrameUrl).toBe(dataUrl);
    expect(submitArgs.lastFrameUrl).toBe(dataUrl);
    expect(submitArgs.referenceImageUrls).toEqual([dataUrl, dataUrl]);
    expect(submitArgs.seconds).toBe(6);
    expect(submitArgs.size).toBe("1080x1920");
    const submitConfig = (video.submitVideoJob as ReturnType<typeof mock>).mock.calls[0]?.[1] as { model?: string };
    expect(submitConfig.model).toBe("bytedance/seedance-2.0-fast");

    const insert = queries.find(
      (q) => q.sql.includes("INSERT INTO video_assets") && q.params.includes("generated_clip"),
    );
    expect(insert).toBeTruthy();
    const metadata = JSON.parse(String(insert?.params[8])) as Record<string, unknown>;
    expect(metadata.model).toBe("bytedance/seedance-2.0-fast");
    expect(metadata.mode).toBe("image_to_video");
    expect(metadata.providerJobId).toBe("provider-job-1");
    expect(metadata.costUsd).toBe(0.5);
    expect(metadata.firstFrameAssetId).toBe("first-frame-asset");
    expect(metadata.lastFrameAssetId).toBe("last-frame-asset");
    expect(metadata.referenceImageAssetIds).toEqual(["reference-asset-1", "reference-asset-2"]);
    expect(String(metadata.prompt)).toContain("build a modular house");
  });

  test("fails before provider spend when a job carries a model that left the catalog", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({
        job_type: "video",
        // A job row queued before this id was retired still reaches the worker
        // (migration 175 deliberately leaves already-submitted rows alone), and
        // an unlisted id resolves to the first-frame-only fallback.
        model: "openai/sora-2-pro",
        input: {
          prompt: "prompt-only construction reveal",
          imageUrl: "https://cdn.test/legacy.png",
          firstFrameAssetId: "first-frame-asset",
          lastFrameAssetId: "last-frame-asset",
          referenceImageAssetIds: ["reference-asset-1"],
          seconds: 5,
        },
      }),
      referenceAsset: { storage_path: "asset.png", mime_type: "image/png" },
    });
    const video = videoClientStub();
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    const failed = await waitForStatus(getJobUpdates, "failed");
    expect(String(failed.params[1])).toContain("does not support the connected video inputs");
    expect((video.submitVideoJob as ReturnType<typeof mock>).mock.calls.length).toBe(0);
  });

  test("probes the clip's real duration and persists it on the generated_clip asset", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left" } }),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
      // `ffmpeg -i` prints Duration to stderr, then errors on the missing output.
      ffmpegRunner: async () => ({ exitCode: 1, stderr: "  Duration: 00:00:05.20, start: 0.0, bitrate: 900 kb/s" }),
    });

    await waitForStatus(getJobUpdates, "completed");

    // The actual clip duration (5.2s), probed from the file, is persisted — not
    // the NULL it would be from the unset requested `seconds`. Drives clip_times.
    const insert = queries.find(
      (q) => q.sql.includes("INSERT INTO video_assets") && q.params.includes("generated_clip"),
    );
    expect(insert).toBeTruthy();
    expect(insert?.params).toContain(5.2);
  });

  test("a revision video job publishes video_job_completed carrying source_video_comment_id", async () => {
    const published: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    const recordingRedis = {
      publish: async (channel: string, message: string) => {
        const env = JSON.parse(message) as { type: string; payload: Record<string, unknown> };
        if (env.type === "video_job_completed") published.push({ channel, payload: env.payload });
        return 1;
      },
    } as unknown as import("ioredis").default;

    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({
        job_type: "video",
        input: { prompt: "make it warmer" },
        source_video_comment_id: "comment-1",
      }),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: recordingRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
    });

    await waitForStatus(getJobUpdates, "completed");
    const completed = published.find((p) => p.payload.node_id === "node-1");
    expect(completed).toBeTruthy();
    // snake_case on the wire (§5 #6); the UI snakeToCamel's it to sourceVideoCommentId.
    expect(completed?.payload.source_video_comment_id).toBe("comment-1");
    expect(completed?.payload.result_asset_id).toBeTruthy();
    expect(completed?.payload.model).toBe("stub-video");
    expect(completed?.payload.cost_usd).toBe(0.5);
  });

  test("a non-revision video job publishes a null source_video_comment_id", async () => {
    const published: Array<Record<string, unknown>> = [];
    const recordingRedis = {
      publish: async (_channel: string, message: string) => {
        const env = JSON.parse(message) as { type: string; payload: Record<string, unknown> };
        if (env.type === "video_job_completed") published.push(env.payload);
        return 1;
      },
    } as unknown as import("ioredis").default;

    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "a sunrise" } }),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: recordingRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
    });

    await waitForStatus(getJobUpdates, "completed");
    const completed = published.find((p) => p.node_id === "node-1");
    // Key is present and null — not absent — so the UI append path stays active.
    expect(completed).toBeTruthy();
    expect(completed?.source_video_comment_id ?? null).toBeNull();
  });

  test("processes a text-to-video job when no image input is present", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "a sunrise timelapse" } }),
    });
    const video = videoClientStub();
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    await waitForStatus(getJobUpdates, "completed");
    const submitArgs = (video.submitVideoJob as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
      imageUrl?: string;
    };
    expect(submitArgs.imageUrl).toBeUndefined(); // text-to-video mode
  });

  test("resolves input.imageAssetId to a data URL and forwards it as the image-to-video input", async () => {
    // The /generate route stores the upstream image_input as an asset UUID
    // (input.imageAssetId), NOT a URL. The worker must resolve it to something
    // OpenRouter can fetch — a base64 data URL — or image-to-video silently
    // degrades to text-only output.
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left", imageAssetId: "ref-asset-1" } }),
      referenceAsset: { storage_path: "team/proj/ref.png", mime_type: "image/png" },
    });
    const video = videoClientStub();
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    await waitForStatus(getJobUpdates, "completed");
    const submitArgs = (video.submitVideoJob as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
      imageUrl?: string;
    };
    // makeFakeDriver streams the literal "clipbytes" → base64("clipbytes").
    expect(submitArgs.imageUrl).toBe(`data:image/png;base64,${Buffer.from("clipbytes").toString("base64")}`);
  });

  test("fails an image or video job whose images cannot fit one request before any reservation or paid call", async () => {
    // A GIF is counted but never re-encoded: 15 MB decoded is ~20 MB inline.
    const gif = Buffer.alloc(15_000_000, 0x41);
    gif.write("GIF89a", 0, "ascii");
    const oversized = `data:image/gif;base64,${gif.toString("base64")}`;
    for (const job of [
      { job_type: "video", input: { prompt: "pan left", imageUrl: oversized } },
      { job_type: "image", input: { prompt: "a red car", referenceImageUrl: oversized } },
    ] satisfies QueuedJob[]) {
      const { pool, getJobUpdates, queries } = makeFakePool({ job: baseJob(job) });
      const image = imageClientStub();
      const video = videoClientStub();
      started = startVideoGenerationWorker({
        pool,
        redis: fakeRedis,
        openrouterApiKey: "test-key",
        imageGenModel: "stub-image",
        videoGenModel: "stub-video",
        pollIntervalMs: 20,
        driver: makeFakeDriver(),
        imageClient: image,
        videoClient: video,
      });

      const failed = await waitForStatus(getJobUpdates, "failed");
      await started.shutdown();
      started = null;
      expect(JSON.stringify(failed.params)).toContain("Connect smaller images");
      expect((video.submitVideoJob as ReturnType<typeof mock>).mock.calls.length).toBe(0);
      expect((image.editImage as ReturnType<typeof mock>).mock.calls.length).toBe(0);
      expect(queries.some((q) => q.sql.includes("SET provider_job_id"))).toBe(false);
    }
  });

  test("sends a smaller copy of a first frame too large for one request, keeping every input in its slot", async () => {
    // The stub ffmpeg answers every copy with a tiny JPEG; real ffmpeg runs in inline-image-fit.test.ts.
    const restore = installStubFfmpeg();
    try {
      const png = Buffer.alloc(15_000_000, 0);
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      const firstFrameUrl = `data:image/png;base64,${png.toString("base64")}`;
      expect(firstFrameUrl.length).toBeGreaterThan(MAX_INLINE_IMAGE_REQUEST_BYTES);
      const { pool, getJobUpdates } = makeFakePool({
        job: baseJob({
          job_type: "video",
          model: "bytedance/seedance-2.0-fast",
          input: {
            prompt: "pan left",
            firstFrameUrl,
            lastFrameUrl: "https://cdn.test/last.png",
            referenceImageUrls: ["https://cdn.test/ref.png"],
          },
        }),
      });
      const video = videoClientStub();
      started = startVideoGenerationWorker({
        pool,
        redis: fakeRedis,
        openrouterApiKey: "test-key",
        imageGenModel: "stub-image",
        videoGenModel: "stub-video",
        pollIntervalMs: 20,
        driver: makeFakeDriver(),
        imageClient: imageClientStub(),
        videoClient: video,
      });

      await waitForStatus(getJobUpdates, "completed");
      const submitArgs = (video.submitVideoJob as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
        firstFrameUrl?: string;
        lastFrameUrl?: string;
        referenceImageUrls?: string[];
      };
      expect(submitArgs.firstFrameUrl).toBe(STUB_JPEG_DATA_URI);
      expect(submitArgs.lastFrameUrl).toBe("https://cdn.test/last.png");
      expect(submitArgs.referenceImageUrls).toEqual(["https://cdn.test/ref.png"]);
    } finally {
      restore();
    }
  });

  test("marks the job failed when the provider terminates failed or cancelled", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left" } }),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub({
        pollVideoJob: mock(async () => {
          throw new Error("OpenRouter video generation failed: provider rejected the prompt");
        }),
      }),
    });

    const failed = await waitForStatus(getJobUpdates, "failed");
    expect(String(failed.params[1])).toContain("failed");
  });

  test("marks provider expiry as expired instead of ordinary failure", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left" } }),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub({
        pollVideoJob: mock(async () => {
          throw new Error("OpenRouter video generation expired: no result before provider TTL");
        }),
      }),
    });

    const expired = await waitForStatus(getJobUpdates, "expired");
    expect(String(expired.params[1])).toContain("expired");
  });

  test("marks submit timeout after reservation ambiguous to block duplicate paid retries", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left" } }),
    });
    const video = videoClientStub({
      submitVideoJob: mock(async () => {
        throw new Error("OpenRouter video request timed out after 30000ms");
      }),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    const ambiguous = await waitForStatus(getJobUpdates, "ambiguous");
    expect(String(ambiguous.params[1])).toContain("outcome is unknown");
    expect((video.pollVideoJob as ReturnType<typeof mock>).mock.calls.length).toBe(0);
  });

  test("keeps definitive submit rejections retryable as failed", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left" } }),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub({
        submitVideoJob: mock(async () => {
          throw new Error("OpenRouter video API error (400): provider rejected prompt");
        }),
      }),
    });

    const failed = await waitForStatus(getJobUpdates, "failed");
    expect(String(failed.params[1])).toContain("provider rejected prompt");
  });

  const prompt = "a red fox leaping over the night skyline";
  const imageUrl = "https://cdn.example.com/brand/hero-frame.png";
  const echo = `prompt "${prompt}" with image ${imageUrl} was rejected`;
  const failWith = (message: string) =>
    mock(async () => {
      throw new Error(message);
    });
  for (const scenario of [
    {
      name: "a video submit rejection",
      status: "failed",
      job: { job_type: "video", input: { prompt, imageUrl } },
      videoClient: { submitVideoJob: failWith(`OpenRouter video API error (400): ${echo}`) },
    },
    {
      name: "a video provider expiry",
      status: "expired",
      job: {
        job_type: "video",
        model: "bytedance/seedance-2.0-fast",
        input: { prompt, referenceImageUrls: [imageUrl] },
      },
      videoClient: { pollVideoJob: failWith(`OpenRouter video generation expired: ${echo}`) },
    },
    {
      name: "an image edit rejection",
      status: "failed",
      job: { job_type: "image", input: { prompt, referenceImageUrl: imageUrl } },
      imageEdit: failWith(`Image API error (400): ${echo}`),
    },
  ] as const) {
    test(`${scenario.name}: the stored and published error never echoes the job's own prompt or image URL`, async () => {
      const published: Array<Record<string, unknown>> = [];
      const recordingRedis = {
        publish: async (_channel: string, message: string) => {
          const env = JSON.parse(message) as { type: string; payload: Record<string, unknown> };
          if (env.type === "video_job_failed") published.push(env.payload);
          return 1;
        },
      } as unknown as import("ioredis").default;
      const { pool, getJobUpdates } = makeFakePool({ job: baseJob(scenario.job) });
      const imageClient = imageClientStub();
      if ("imageEdit" in scenario && scenario.imageEdit) imageClient.editImage = scenario.imageEdit;
      started = startVideoGenerationWorker({
        pool,
        redis: recordingRedis,
        openrouterApiKey: "test-key",
        imageGenModel: "stub-image",
        videoGenModel: "stub-video",
        pollIntervalMs: 20,
        driver: makeFakeDriver(),
        imageClient,
        videoClient: videoClientStub("videoClient" in scenario ? scenario.videoClient : {}),
      });

      const stored = String((await waitForStatus(getJobUpdates, scenario.status)).params[1]);
      await waitForCondition(() => published.length > 0);
      for (const text of [stored, String(published[0]?.error)]) {
        expect(text).toContain("was rejected");
        expect(text).not.toContain(prompt);
        expect(text).not.toContain(imageUrl);
      }
    });
  }

  test("rejects a non-terminal poll result before downloading or completing", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left" } }),
    });
    const video = videoClientStub({
      pollVideoJob: mock(async () => ({
        id: "provider-job-1",
        polling_url: "videos/provider-job-1",
        status: "in_progress" as const,
      })),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    const ambiguous = await waitForStatus(getJobUpdates, "ambiguous");
    expect(String(ambiguous.params[1])).toContain("outcome is unknown");
    expect((video.downloadVideoContent as ReturnType<typeof mock>).mock.calls.length).toBe(0);
    expect(queries.some((q) => q.sql.includes("INSERT INTO video_assets"))).toBe(false);
  });

  test("fails the job when downloaded video content is empty bytes", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left" } }),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub({
        downloadVideoContent: mock(async () => new ArrayBuffer(0)),
      }),
    });

    const failed = await waitForStatus(getJobUpdates, "failed");
    expect(String(failed.params[1]).toLowerCase()).toContain("empty");
  });

  test("export fails cleanly with an actionable error when FFmpeg is missing", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "export", node_id: null, input: { graphRevision: 7 } }),
      clipSequenceConfig: { clipAssetIds: ["clip-a", "clip-b"] },
      clipAssets: [
        { id: "clip-a", storage_path: "teams/t/video-projects/p/assets/clip-a.mp4", duration_seconds: 4 },
        { id: "clip-b", storage_path: "teams/t/video-projects/p/assets/clip-b.mp4", duration_seconds: 6 },
      ],
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
      ffmpegRunner: async () => {
        throw new Error("FFmpeg is not installed on the worker — clip export is unavailable.");
      },
    });

    const failed = await waitForStatus(getJobUpdates, "failed");
    expect(String(failed.params[1])).toContain("FFmpeg is not installed");
    // export failure must reset the project off `exporting`
    expect(queries.some((q) => q.sql.includes("video_projects") && q.sql.includes("status = 'draft'"))).toBe(true);
  });

  test("export succeeds: normalizes + concats clips, sets final_export_asset_id and status=ready", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "export", node_id: null, input: { graphRevision: 7 } }),
      clipSequenceConfig: { clipAssetIds: ["clip-a", "clip-b"] },
      clipAssets: [
        { id: "clip-a", storage_path: "teams/t/video-projects/p/assets/clip-a.mp4", duration_seconds: 4 },
        { id: "clip-b", storage_path: "teams/t/video-projects/p/assets/clip-b.mp4", duration_seconds: 6 },
      ],
    });
    const ffmpegCalls: string[][] = [];
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
      ffmpegRunner: async (args) => {
        ffmpegCalls.push(args);
        // The concat step writes final.mp4 — the worker reads it back, so
        // the runner must materialize a non-empty output file.
        const outPath = args[args.length - 1];
        if (typeof outPath === "string") await Bun.write(outPath, "exported-mp4-bytes");
        return okFfmpeg();
      },
    });

    await waitForStatus(getJobUpdates, "completed");
    // 2 normalize passes + 1 concat
    expect(ffmpegCalls.length).toBe(3);
    expect(ffmpegCalls.some((a) => a.includes("concat"))).toBe(true);
    // final_export_asset_id + status=ready written on the project
    expect(queries.some((q) => q.sql.includes("final_export_asset_id") && q.sql.includes("status = 'ready'"))).toBe(
      true,
    );
    expect(queries.some((q) => q.sql.includes("INSERT INTO video_assets") && q.params.includes("final_export"))).toBe(
      true,
    );
    const finalAssetInsert = queries.find(
      (q) => q.sql.includes("INSERT INTO video_assets") && q.params.includes("final_export"),
    );
    expect(finalAssetInsert?.params[7]).toBe(10);
    const projectUpdate = queries.find(
      (q) => q.sql.includes("final_export_asset_id") && q.sql.includes("export_stale"),
    );
    expect(projectUpdate?.sql).toContain("graph_revision = $3");
    expect(projectUpdate?.params[2]).toBe(7);
    // export completion auto-enqueues a 'review' job in the same tx (Req 13.1)
    expect(queries.some((q) => q.sql.includes("INSERT INTO video_generation_jobs") && q.sql.includes("'review'"))).toBe(
      true,
    );
  });

  test("processes a review job — scores the export and persists the report on the asset metadata", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "review", node_id: null, input: { assetId: "final-1" } }),
      reviewRequiredContent: "A red shoe rotates, then exact text SHOP NOW appears.",
      reviewFacts: {
        duration_seconds: 14,
        storage_path: "teams/test/final-1.mp4",
        metadata: { clip_count: 3 },
        platform: "tiktok",
        aspect_ratio: "9:16",
        duration_target_seconds: 15,
        brand_notes: "playful",
        objective: "installs",
      },
    });
    const review = reviewClientStub("NEEDS_WORK");
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
      reviewClient: review,
      frameSampler: frameSamplerStub(),
    });

    await waitForStatus(getJobUpdates, "completed");
    expect((review.scoreVideoQuality as ReturnType<typeof mock>).mock.calls.length).toBe(1);
    expect((review.scoreVideoQuality as ReturnType<typeof mock>).mock.calls[0]?.[0]).toMatchObject({
      durationSeconds: 14,
      requiredContent: "A red shoe rotates, then exact text SHOP NOW appears.",
    });
    expect((review.scoreVideoQuality as ReturnType<typeof mock>).mock.calls[0]?.[1]).toMatchObject({
      mode: "ai",
      frames: expect.any(Array),
    });
    // The report is written onto the final_export asset's metadata.quality_report.
    const reportWrite = queries.find((q) => q.sql.includes("jsonb_set") && q.sql.includes("quality_report"));
    expect(reportWrite).toBeTruthy();
    expect(String(reportWrite?.params[1])).toContain("NEEDS_WORK");
    expect(String(reportWrite?.params[1])).toContain('"review_mode":"visual"');
    expect(String(reportWrite?.params[1])).toContain('"evidence_frames"');
  });

  test("a review that yields a FAILED verdict still completes and persists the report (Req 13.6)", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "review", node_id: null, input: { assetId: "final-1" } }),
      reviewFacts: {
        duration_seconds: 14,
        storage_path: "teams/test/final-1.mp4",
        metadata: {},
        platform: "tiktok",
        aspect_ratio: "9:16",
        duration_target_seconds: 15,
        brand_notes: null,
        objective: null,
      },
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
      reviewClient: reviewClientStub("FAILED"),
      frameSampler: frameSamplerStub(),
    });

    await waitForStatus(getJobUpdates, "completed");
    const reportWrite = queries.find((q) => q.sql.includes("quality_report"));
    expect(String(reportWrite?.params[1])).toContain("FAILED");
    // The review job completes (the FAILED is a verdict, not a job failure) — no failed write.
    expect(getJobUpdates().some((q) => q.sql.includes("status = 'failed'"))).toBe(false);
  });

  test("persists a FAILED review when visual evidence sampling is unavailable", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "review", node_id: null, input: { assetId: "final-1" } }),
      reviewRequiredContent: "The product transforms between shots.",
      reviewFacts: {
        duration_seconds: 14,
        storage_path: "teams/test/final-1.mp4",
        metadata: { clip_count: 2 },
        platform: "tiktok",
        aspect_ratio: "9:16",
        duration_target_seconds: 15,
        brand_notes: null,
        objective: "awareness",
      },
    });
    const review = reviewClientStub("PASS");
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      anthropicApiKey: "test-anthropic-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
      reviewClient: review,
      frameSampler: mock(async () => {
        throw new Error("ffmpeg unavailable");
      }),
    });

    await waitForStatus(getJobUpdates, "completed");
    expect((review.scoreVideoQuality as ReturnType<typeof mock>).mock.calls.length).toBe(0);
    const reportWrite = queries.find((q) => q.sql.includes("quality_report"));
    expect(String(reportWrite?.params[1])).toContain('"overall_verdict":"FAILED"');
    expect(String(reportWrite?.params[1])).toContain('"review_mode":"unverified"');
    expect(String(reportWrite?.params[1])).toContain("ffmpeg unavailable");
  });

  test("image job uses generateImage for text-to-image and editImage when a reference is connected", async () => {
    // text-to-image
    {
      const { pool, getJobUpdates } = makeFakePool({
        job: baseJob({
          job_type: "image",
          model: "google/gemini-3.1-flash-image",
          input: { prompt: "a red car" },
        }),
      });
      const img = imageClientStub();
      const handle = startVideoGenerationWorker({
        pool,
        redis: fakeRedis,
        openrouterApiKey: "test-key",
        imageGenModel: "stub-image",
        videoGenModel: "stub-video",
        pollIntervalMs: 20,
        driver: makeFakeDriver(),
        imageClient: img,
        videoClient: videoClientStub(),
      });
      await waitForStatus(getJobUpdates, "completed");
      expect((img.generateImage as ReturnType<typeof mock>).mock.calls.length).toBe(1);
      expect((img.editImage as ReturnType<typeof mock>).mock.calls.length).toBe(0);
      const imageConfig = (img.generateImage as ReturnType<typeof mock>).mock.calls[0]?.[1] as { model?: string };
      expect(imageConfig.model).toBe("google/gemini-3.1-flash-image");
      await handle.shutdown();
    }
    // image-to-image (reference present)
    {
      const { pool, getJobUpdates } = makeFakePool({
        job: baseJob({
          job_type: "image",
          input: { prompt: "same car, snowy scene", referenceImageUrl: "https://cdn.test/ref.png" },
        }),
      });
      const img = imageClientStub();
      started = startVideoGenerationWorker({
        pool,
        redis: fakeRedis,
        openrouterApiKey: "test-key",
        imageGenModel: "stub-image",
        videoGenModel: "stub-video",
        pollIntervalMs: 20,
        driver: makeFakeDriver(),
        imageClient: img,
        videoClient: videoClientStub(),
      });
      await waitForStatus(getJobUpdates, "completed");
      expect((img.editImage as ReturnType<typeof mock>).mock.calls.length).toBe(1);
      expect((img.generateImage as ReturnType<typeof mock>).mock.calls.length).toBe(0);
    }
  });

  test("skips a job already cancelled before processing — never submits to the provider", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left" } }),
      jobStatus: "cancelled",
    });
    const video = videoClientStub();
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    // Give the worker time to claim + bail on the pre-flight cancel check.
    await new Promise((r) => setTimeout(r, 200));
    expect((video.submitVideoJob as ReturnType<typeof mock>).mock.calls.length).toBe(0);
    // No completion and no failure write — the row stays `cancelled`.
    const updates = getJobUpdates();
    expect(updates.some((q) => q.sql.includes("status = 'completed'"))).toBe(false);
    expect(updates.some((q) => q.sql.includes("status = 'failed'"))).toBe(false);
  });

  test("stops a claimed job whose project deletion removed its job row", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left" } }),
      jobMissing: true,
    });
    const video = videoClientStub();
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((video.submitVideoJob as ReturnType<typeof mock>).mock.calls.length).toBe(0);
    expect(queries.some((query) => query.sql.includes("INSERT INTO video_assets"))).toBe(false);
    expect(getJobUpdates().some((query) => query.sql.includes("status = 'failed'"))).toBe(false);
  });

  test("stops a video job cancelled mid-poll — no completion, no failure write", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left", imageUrl: "https://cdn.test/k.png" } }),
      cancelAfterMs: 60, // node deleted ~60ms into the poll
    });
    const video = videoClientStub({
      // Poll resolves only after the watcher has had time to see 'cancelled'.
      pollVideoJob: mock(
        (): Promise<PollVideoResponse> =>
          new Promise<PollVideoResponse>((resolve) =>
            setTimeout(
              () =>
                resolve({
                  id: "provider-job-1",
                  polling_url: "videos/provider-job-1",
                  status: "completed" as const,
                  unsigned_urls: ["https://cdn.test/clip.mp4"],
                  usage: { cost: 0.5 },
                }),
              500,
            ),
          ),
      ),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    await new Promise((r) => setTimeout(r, 400));
    const updates = getJobUpdates();
    // The cancellation watcher fired — the worker never wrote a result.
    expect(updates.some((q) => q.sql.includes("status = 'completed'"))).toBe(false);
    expect(updates.some((q) => q.sql.includes("status = 'failed'"))).toBe(false);
    // No generated_clip asset was persisted for the cancelled job.
    expect(queries.some((q) => q.sql.includes("INSERT INTO video_assets"))).toBe(false);
  });

  test("keeps renewing its claim's lease while it polls the provider, so no other worker re-claims it", async () => {
    const { pool, queries, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left", imageUrl: "https://cdn.test/k.png" } }),
    });
    const video = videoClientStub({
      pollVideoJob: mock(
        (): Promise<PollVideoResponse> =>
          new Promise<PollVideoResponse>((resolve) =>
            setTimeout(
              () =>
                resolve({
                  id: "provider-job-1",
                  polling_url: "videos/provider-job-1",
                  status: "completed" as const,
                  unsigned_urls: ["https://cdn.test/clip.mp4"],
                  usage: { cost: 0.5 },
                }),
              200,
            ),
          ),
      ),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    await waitForStatus(getJobUpdates, "completed");
    const renewals = queries.filter((q) => q.sql.includes("SET lease_expires_at = NOW() + make_interval"));
    expect(renewals.length).toBeGreaterThanOrEqual(2);
    // Fenced to this claim (attempts) and renewed by the same TTL a claim gets.
    const claimTtl = queries.find((q) => q.sql.includes("UPDATE video_generation_jobs j"))?.params[0];
    expect(claimTtl).toBe(900);
    expect(renewals[0]?.params).toEqual(["job-1", 1, claimTtl]);
  });

  test("video job cancelled AT lock acquisition — SELECT FOR UPDATE sees cancelled, no asset write", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan left", imageUrl: "https://cdn.test/k.png" } }),
      cancelAtCompletion: true,
    });
    const video = videoClientStub();
    const deletedKeys: string[] = [];
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(deletedKeys),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    await waitForCondition(() => queries.some((q) => q.sql.trim() === "ROLLBACK") && deletedKeys.length === 1);

    // The poll DID win — the worker downloaded the (stub) clip bytes.
    expect((video.downloadVideoContent as ReturnType<typeof mock>).mock.calls.length).toBe(1);
    // The locked SELECT saw `cancelled` ⇒ early ROLLBACK before INSERT.
    expect(queries.some((q) => q.sql.includes("INSERT INTO video_assets"))).toBe(false);
    // Job status stays `cancelled` — no completion write, no failed regression.
    const updates = getJobUpdates();
    expect(updates.some((q) => q.sql.includes("status = 'completed'"))).toBe(false);
    expect(updates.some((q) => q.sql.includes("status = 'failed'"))).toBe(false);
    expect(queries.some((q) => q.sql.trim() === "ROLLBACK")).toBe(true);
    expect(deletedKeys).toHaveLength(1);
    expect(deletedKeys[0]).toContain("/assets/");
  });

  test("honors a cancel that lands during provider submit — submits but writes no clip", async () => {
    let submitStarted = false;
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan", imageUrl: "https://cdn.test/k.png" } }),
      cancelWhen: () => submitStarted,
    });
    const video = videoClientStub({
      submitVideoJob: mock(
        (): Promise<SubmitVideoResponse> =>
          new Promise<SubmitVideoResponse>((resolve) =>
            (() => {
              submitStarted = true;
              setTimeout(
                () => resolve({ id: "provider-job-1", polling_url: "videos/provider-job-1", status: "pending" }),
                200,
              );
            })(),
          ),
      ),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    await new Promise((r) => setTimeout(r, 500));
    expect((video.submitVideoJob as ReturnType<typeof mock>).mock.calls.length).toBe(1);
    // The cancel was honored: no poll, no clip, no completion, no failure regression.
    expect((video.pollVideoJob as ReturnType<typeof mock>).mock.calls.length).toBe(0);
    expect(queries.some((q) => q.sql.includes("INSERT INTO video_assets"))).toBe(false);
    const updates = getJobUpdates();
    expect(updates.some((q) => q.sql.includes("status = 'completed'"))).toBe(false);
    expect(updates.some((q) => q.sql.includes("status = 'failed'"))).toBe(false);
  });

  test("does not double-write a clip when the job row is already completed (re-claim guard)", async () => {
    const { pool, queries } = makeFakePool({
      job: baseJob({ job_type: "video", input: { prompt: "pan", imageUrl: "https://cdn.test/k.png" } }),
      jobStatus: "completed",
    });
    const video = videoClientStub();
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    await new Promise((r) => setTimeout(r, 300));
    expect((video.downloadVideoContent as ReturnType<typeof mock>).mock.calls.length).toBe(0);
    expect(queries.some((q) => q.sql.includes("INSERT INTO video_assets"))).toBe(false);
    expect(queries.some((q) => q.sql.trim() === "BEGIN")).toBe(false);
  });

  test("a re-claimed polling job resumes from provider_job_id without re-submitting", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({
        job_type: "video",
        input: { prompt: "pan left" },
        provider_job_id: "already-submitted-7",
        status: "polling",
      }),
    });
    const video = videoClientStub();
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    await waitForStatus(getJobUpdates, "completed");
    // restart-resume: no new submit, poll used the persisted provider id
    expect((video.submitVideoJob as ReturnType<typeof mock>).mock.calls.length).toBe(0);
    const polledWith = (video.pollVideoJob as ReturnType<typeof mock>).mock.calls[0]?.[0] as { id: string };
    expect(polledWith.id).toBe("already-submitted-7");
  });

  test("a re-claimed submission reservation never re-submits an ambiguous paid provider call", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({
        job_type: "video",
        input: { prompt: "pan left" },
        provider_job_id: "submission-reserved:job-1",
        status: "running",
      }),
    });
    const video = videoClientStub();
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    const ambiguous = await waitForStatus(getJobUpdates, "ambiguous");
    expect(String(ambiguous.params[1])).toContain("outcome is unknown");
    expect(ambiguous.sql).toContain("provider_job_id IS NOT NULL");
    expect((video.submitVideoJob as ReturnType<typeof mock>).mock.calls.length).toBe(0);
    expect((video.pollVideoJob as ReturnType<typeof mock>).mock.calls.length).toBe(0);
  });

  test("decodes a JSONB input column delivered as a JSON string", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", input: JSON.stringify({ prompt: "pan right" }) }),
    });
    const video = videoClientStub();
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    await waitForStatus(getJobUpdates, "completed");
    const submitArgs = (video.submitVideoJob as ReturnType<typeof mock>).mock.calls[0]?.[0] as { prompt: string };
    expect(submitArgs.prompt).toBe("pan right");
  });

  test("treats an unparseable JSONB input string as an empty object", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", input: "not-json-at-all" }),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
    });

    const failed = await waitForStatus(getJobUpdates, "failed");
    expect(String(failed.params[1])).toContain("no motion prompt");
  });

  test("rolls the transaction back and fails the job when the asset INSERT throws", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "image", input: { prompt: "a red car" } }),
      assetInsertError: true,
    });
    const deletedKeys: string[] = [];
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(deletedKeys),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
    });

    const failed = await waitForStatus(getJobUpdates, "failed");
    expect(String(failed.params[1])).toContain("duplicate key");
    const rollbackIndex = queries.findIndex((q) => q.sql.trim() === "ROLLBACK");
    const cleanupCommitIndex = queries.findIndex((q, index) => index > rollbackIndex && q.sql.trim() === "COMMIT");
    expect(rollbackIndex).toBeGreaterThanOrEqual(0);
    expect(queries.slice(0, rollbackIndex).some((q) => q.sql.trim() === "COMMIT")).toBe(false);
    expect(cleanupCommitIndex).toBeGreaterThan(rollbackIndex);
    expect(deletedKeys).toHaveLength(1);
  });

  test("emits only provider-generatable sizes for every project aspect ratio", () => {
    // Pinned: openrouter-video-client.ts translates these strings back into an
    // aspect ratio, so a size outside the catalog silently reframes the clip.
    expect(VIDEO_SIZE_BY_ASPECT).toEqual({
      "16:9": "1920x1080",
      "9:16": "1080x1920",
      "1:1": "1080x1080",
      "4:5": "1080x1920",
    });
    // 864x1080 was a 4:5 sentinel no model declares; portrait is what it already
    // resolved to, expressed as a real size.
    expect(Object.values(VIDEO_SIZE_BY_ASPECT)).not.toContain("864x1080");
  });

  test("submits a 4:5 project as portrait, never landscape", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", aspect_ratio: "4:5", input: { prompt: "slow zoom" } }),
    });
    const video = videoClientStub();
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: video,
    });

    await waitForStatus(getJobUpdates, "completed");
    const submitArgs = (video.submitVideoJob as ReturnType<typeof mock>).mock.calls[0]?.[0] as { size?: string };
    expect(submitArgs.size).toBe("1080x1920");
  });

  test("bills a completed video job into usage_records once", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({
        video_project_id: null,
        project_id: "project-1",
        job_type: "video",
        model: "google/veo-3.1-lite",
        task_id: "row-task",
        session_id: "row-session",
        input: { prompt: "pan left", taskId: "input-task", sessionId: "input-session" },
      }),
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
      canonicalTakeWriter: mock(async () => ({
        fileId: "billing-file",
        path: "video/assets/take.mp4",
        created: true,
        versionId: "v",
        storagePath: "k",
        sizeBytes: 1,
      })),
    });

    await waitForStatus(getJobUpdates, "completed");
    const usageWrites = queries.filter((q) => q.sql.includes("INSERT INTO usage_records"));
    expect(usageWrites).toHaveLength(1);
    expect(usageWrites[0]?.params).toEqual([
      "row-session",
      "video_gen",
      "google/veo-3.1-lite",
      0.5,
      JSON.stringify({
        video_generation_job_id: "job-1",
        project_id: "project-1",
        job_type: "video",
      }),
      "video_generation_job:job-1",
      ["row-session"],
      "job-1",
    ]);
  });

  test("refuses a queued video job whose model the team no longer allows, before any provider call", async () => {
    // The case a queue-time check cannot catch: the job was admitted under a
    // permissive policy and the owner tightened it while the job waited.
    // Typed to the real contract, and deliberately throwing: reaching it at all
    // is the failure this test is about, so it must never silently succeed.
    const submitVideoJob = mock<VideoWorkerVideoClient["submitVideoJob"]>(async () => {
      throw new Error("provider must not be reached for a forbidden model");
    });
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "video", model: "google/veo-3.1-lite", input: { prompt: "pan left" } }),
      teamMediaPolicy: { video: ["bytedance/seedance-2.5"] },
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: { ...videoClientStub(), submitVideoJob },
    });

    await waitForStatus(getJobUpdates, "failed");
    expect(submitVideoJob).not.toHaveBeenCalled();
    // Nothing was reserved either: a refused job must not consume the paid
    // submission reservation that blocks duplicate retries.
    expect(queries.some((q) => q.sql.includes("provider_job_id = $2"))).toBe(false);
    // The person is told WHICH models their owner permits — a bare "not
    // allowed" would leave them with nothing to act on.
    const failure = getJobUpdates().find((u) => u.sql.includes("status = 'failed'"));
    expect(JSON.stringify(failure?.params ?? [])).toContain("not one your team allows");
  });

  test("refuses an image job on a forbidden model without calling the provider", async () => {
    const generateImage = mock<VideoWorkerImageClient["generateImage"]>(async () => {
      throw new Error("provider must not be reached for a forbidden model");
    });
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "image", model: "google/gemini-3-pro-image", input: { prompt: "a cat" } }),
      teamMediaPolicy: { image: ["google/gemini-3.1-flash-image"] },
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: { ...imageClientStub(), generateImage },
      videoClient: videoClientStub(),
    });

    await waitForStatus(getJobUpdates, "failed");
    expect(generateImage).not.toHaveBeenCalled();
  });

  test("checks the RESOLVED default when the job named no model", async () => {
    // `resolveRevisionModel` degrades an excluded prior model to null, so a
    // null-model row is the normal revision shape — the worker's default fills
    // it in, and that default is what must be checked. Admitting it unchecked
    // would be a standing bypass of the whole control.
    // Typed to the real contract, and deliberately throwing: reaching it at all
    // is the failure this test is about, so it must never silently succeed.
    const submitVideoJob = mock<VideoWorkerVideoClient["submitVideoJob"]>(async () => {
      throw new Error("provider must not be reached for a forbidden model");
    });
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", model: null, input: { prompt: "pan left" } }),
      teamMediaPolicy: { video: ["bytedance/seedance-2.5"] },
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      // The worker default, which is what this job resolves to and what the
      // team does not allow.
      videoGenModel: "google/veo-3.1-lite",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: { ...videoClientStub(), submitVideoJob },
    });

    await waitForStatus(getJobUpdates, "failed");
    expect(submitVideoJob).not.toHaveBeenCalled();
  });

  test("an unrestricted team is unaffected — the ceiling only narrows", async () => {
    const { pool, getJobUpdates } = makeFakePool({
      job: baseJob({ job_type: "video", model: "google/veo-3.1-lite", input: { prompt: "pan left" } }),
      teamMediaPolicy: { video: null },
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
      canonicalTakeWriter: mock(async () => ({
        fileId: "f",
        path: "video/assets/take.mp4",
        created: true,
        versionId: "v",
        storagePath: "k",
        sizeBytes: 1,
      })),
    });

    await waitForStatus(getJobUpdates, "completed");
  });

  test("completes the job even when the usage write fails", async () => {
    const { pool, getJobUpdates, queries } = makeFakePool({
      job: baseJob({ job_type: "video", model: "google/veo-3.1-lite", input: { prompt: "pan left" } }),
      usageSessionIds: ["session-1"],
      usageInsertError: true,
    });
    started = startVideoGenerationWorker({
      pool,
      redis: fakeRedis,
      openrouterApiKey: "test-key",
      imageGenModel: "stub-image",
      videoGenModel: "stub-video",
      pollIntervalMs: 20,
      driver: makeFakeDriver(),
      imageClient: imageClientStub(),
      videoClient: videoClientStub(),
    });

    const done = await waitForStatus(getJobUpdates, "completed");
    expect(done.params).toContain(0.5);
    expect(queries.some((q) => q.sql.includes("status = 'failed'"))).toBe(false);
  });
});
