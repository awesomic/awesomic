import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type Redis from "ioredis";
import {
  assertMediaModelAllowedForTeam,
  loadTeamMediaPolicy,
  type MediaModelKind,
} from "@/agent/model-capabilities/team-media-allowlist.ts";
import {
  clipAssetIdsFromConfig,
  placeSceneClipInSequence,
  videoNodeOrderBySql,
} from "@/api/lib/video-clip-sequence.ts";
import type { PgPool } from "@/db/pool.ts";
import { publishProjectEvent } from "@/events/project-event-bus.ts";
import type { AspectRatio } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { buildVideoAssetKey } from "@/storage/keys.ts";
import { saveImage } from "@/tools/imagegen/image-storage.ts";
import { fitMediaJobImagesToRequest } from "@/tools/imagegen/inline-image-fit.ts";
import { editImage, generateImage } from "@/tools/imagegen/openrouter-client.ts";
import {
  downloadVideoContent,
  pollVideoJob,
  type SubmitVideoResponse,
  submitVideoJob,
} from "@/tools/imagegen/openrouter-video-client.ts";
import { getVideoModelCapabilities, supportsVideoInputMode } from "@/tools/imagegen/video-model-capabilities.ts";
import { saveVideoData } from "@/tools/imagegen/video-storage.ts";
import { failedReport, scoreVideoQuality, type VideoQualityReport } from "@/tools/video-quality.ts";
import { completeCanonicalGeneration } from "@/video-studio/canonical-generation-completion.ts";
import { type CanonicalTakeWriterInput, writeCanonicalTake } from "@/video-studio/canonical-take-writer.ts";
import { syncVideoExportToProjectFiles } from "@/video-studio/export-files-sync.ts";
import { advanceVideoGraphRevision, lockVideoGraphRevision } from "@/video-studio/graph-revision.ts";
import { buildVideoGraphUpdatedEvent } from "@/video-studio/graph-updated-event.ts";
import {
  drainVideoStorageCleanup,
  enqueueVideoStorageCleanup,
  lockVideoStorageCleanupPath,
} from "@/video-studio/video-storage-cleanup.ts";
import { composePrompt } from "./prompt-compose.ts";
import {
  type GenerationRequestInputs,
  redactGenerationError,
  sanitizeGenerationError,
} from "./video-error-messages.ts";
import { exportClips, type FfmpegRunner, probeDurationSeconds, spawnFfmpegRunner } from "./video-export.ts";
import { sampleVideoFrames } from "./video-frame-sampling.ts";
import { recordVideoJobUsage } from "./video-usage-recording.ts";

const log = createLogger("video-generation-worker");

const POLL_INTERVAL_MS = 2_000;
const DEFAULT_CONCURRENCY = 2;
const VIDEO_TIMEOUT_MS = 600_000;
const LEASE_TTL_SECONDS = 900;
const PROVIDER_SUBMISSION_RESERVATION_PREFIX = "submission-reserved:";

/**
 * Video jobs one worker process runs at once when VIDEO_GEN_CONCURRENCY is
 * unset. Every replica claims from the same table, so the fleet runs
 * replicas x this many: 2 at N=1 and N=2, but N above that (6 at N=6, 12 while
 * a release drains the old group), because a process cannot run less than one.
 * An OpenRouter 429 on submit fails the user's job outright
 * (isDefinitiveVideoSubmitRejection); a fleet-wide limit is a follow-up.
 */
export function defaultVideoGenConcurrency(workerReplicas: number): number {
  return Math.max(1, Math.ceil(DEFAULT_CONCURRENCY / Math.max(1, workerReplicas)));
}
export const VIDEO_JOB_AMBIGUOUS_EVENT_TYPE = "video_job_ambiguous";
/**
 * Project aspect ratio → the `size` carried on a video submission. Producer half
 * of a two-module contract: `buildVideoOptions` in openrouter-video-client.ts
 * translates these back into the `{aspect_ratio, resolution}` OpenRouter accepts,
 * so a value that switch does not know silently loses the project's framing.
 *
 * Every size is one the curated catalog declares. 4:5 is a Studio export ratio
 * (`aspectToResolution` → 1080x1350) that no video model generates, and it maps
 * to portrait rather than square because Veo — the default tier — declares no
 * square size, so `clampVideoParamsForModel` would drop a 1:1 request to its
 * canonical 16:9 and flip the clip to landscape.
 */
export const VIDEO_SIZE_BY_ASPECT: Readonly<Record<string, string>> = {
  "16:9": "1920x1080",
  "9:16": "1080x1920",
  "1:1": "1080x1080",
  "4:5": "1080x1920",
};

type JobType = "image" | "video" | "export" | "review";

interface ClaimedJob {
  id: string;
  attempts: number;
  video_project_id: string;
  project_id: string | null;
  task_id: string | null;
  session_id: string | null;
  node_id: string | null;
  team_id: string;
  job_type: JobType;
  model: string | null;
  provider_job_id: string | null;
  status: string;
  input: Record<string, unknown>;
  aspect_ratio: string;
  brand_notes: string | null;
  objective: string | null;
  source_video_comment_id: string | null;
}

export interface VideoWorkerImageClient {
  generateImage: typeof generateImage;
  editImage: typeof editImage;
}

export interface VideoWorkerVideoClient {
  submitVideoJob: typeof submitVideoJob;
  pollVideoJob: typeof pollVideoJob;
  downloadVideoContent: typeof downloadVideoContent;
}

export interface VideoWorkerReviewClient {
  scoreVideoQuality: typeof scoreVideoQuality;
}

export interface VideoGenerationWorkerHandle {
  shutdown(): Promise<void>;
}

export function startVideoGenerationWorker(args: {
  pool: PgPool;
  redis: Redis;
  /** A function is read per use, so a key saved in Settings after boot applies to the next job. */
  openrouterApiKey?: string | (() => string | undefined);
  anthropicApiKey?: string | (() => string | undefined);
  imageGenModel: string;
  videoGenModel: string;
  concurrency?: number;
  pollIntervalMs?: number;
  imageClient?: VideoWorkerImageClient;
  videoClient?: VideoWorkerVideoClient;
  reviewClient?: VideoWorkerReviewClient;
  frameSampler?: typeof sampleVideoFrames;
  ffmpegRunner?: FfmpegRunner;
  driver?: StorageDriver;
  canonicalTakeWriter?: typeof writeCanonicalTake;
}): VideoGenerationWorkerHandle {
  const concurrency = args.concurrency ?? DEFAULT_CONCURRENCY;
  const pollIntervalMs = args.pollIntervalMs ?? POLL_INTERVAL_MS;
  const driver = args.driver ?? getStorageDriver();
  const imageClient: VideoWorkerImageClient = args.imageClient ?? { generateImage, editImage };
  const videoClient: VideoWorkerVideoClient = args.videoClient ?? {
    // A paid async submission is never retried automatically: a timeout can
    // mean the provider accepted the job but its response was lost.
    submitVideoJob,
    pollVideoJob,
    downloadVideoContent,
  };
  const reviewClient: VideoWorkerReviewClient = args.reviewClient ?? { scoreVideoQuality };
  const frameSampler = args.frameSampler ?? sampleVideoFrames;
  const ffmpegRunner = args.ffmpegRunner ?? spawnFfmpegRunner;

  const deps: ProcessDeps = {
    pool: args.pool,
    redis: args.redis,
    driver,
    imageClient,
    videoClient,
    reviewClient,
    frameSampler,
    ffmpegRunner,
    get openrouterApiKey() {
      return (typeof args.openrouterApiKey === "function" ? args.openrouterApiKey() : args.openrouterApiKey) ?? "";
    },
    get anthropicApiKey() {
      return (typeof args.anthropicApiKey === "function" ? args.anthropicApiKey() : args.anthropicApiKey) ?? "";
    },
    imageGenModel: args.imageGenModel,
    videoGenModel: args.videoGenModel,
    pollIntervalMs,
    canonicalTakeWriter: args.canonicalTakeWriter ?? writeCanonicalTake,
  };

  let stopped = false;
  let claiming = false;
  const inflight = new Set<Promise<void>>();
  let cleanupDrain: Promise<void> | null = null;

  function scheduleCleanupDrain(): void {
    if (cleanupDrain) return;
    const scheduled = drainVideoStorageCleanup({ pool: args.pool, driver, limit: 1 })
      .then((result) => {
        if (result.deleted > 0 || result.retired > 0) {
          log.info("video storage cleanup drained", {
            claimed: result.claimed,
            deleted: result.deleted,
            retired: result.retired,
            retried: result.retried,
          });
        }
      })
      // Cleanup is independent maintenance. A transient DB/storage failure must
      // not prevent this tick from claiming user generation work.
      .catch((error) => log.warn("video storage cleanup drain failed", { error: String(error) }))
      .finally(() => {
        if (cleanupDrain === scheduled) cleanupDrain = null;
      });
    cleanupDrain = scheduled;
  }

  async function tick(): Promise<void> {
    if (stopped) return;
    scheduleCleanupDrain();
    if (claiming) return;
    if (inflight.size >= concurrency) return;
    // A claim that waits on a saturated pool outlives the poll interval; letting
    // ticks overlap queues more pool waiters than the pool can ever serve.
    claiming = true;
    try {
      const row = await claimNext(args.pool);
      if (!row) return;
      const job = handleJob(deps, row).finally(() => inflight.delete(job));
      inflight.add(job);
    } finally {
      claiming = false;
    }
  }

  const timer = setInterval(() => {
    void tick().catch((err) => log.error("video-worker tick failed", { error: String(err) }));
  }, pollIntervalMs);

  return {
    async shutdown(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      if (cleanupDrain) await cleanupDrain;
      await Promise.allSettled([...inflight]);
    },
  };
}

interface ProcessDeps {
  pool: PgPool;
  redis: Redis;
  driver: StorageDriver;
  imageClient: VideoWorkerImageClient;
  videoClient: VideoWorkerVideoClient;
  reviewClient: VideoWorkerReviewClient;
  frameSampler: typeof sampleVideoFrames;
  ffmpegRunner: FfmpegRunner;
  openrouterApiKey: string;
  anthropicApiKey: string;
  imageGenModel: string;
  videoGenModel: string;
  pollIntervalMs: number;
  canonicalTakeWriter: typeof writeCanonicalTake;
}

async function claimNext(pool: PgPool): Promise<ClaimedJob | null> {
  const r = await pool.query<ClaimedJob>(
    `WITH next AS (
       SELECT j.id, j.video_project_id, j.project_id, j.task_id, j.session_id, j.status AS prior_status
         FROM video_generation_jobs j
        WHERE j.status = 'queued'
           OR (j.status IN ('running', 'polling')
               AND (j.lease_expires_at IS NULL OR j.lease_expires_at < NOW()))
        ORDER BY j.created_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
     UPDATE video_generation_jobs j
        SET status = 'running', attempts = j.attempts + 1, updated_at = NOW(),
            lease_expires_at = NOW() + make_interval(secs => $1)
       FROM next
       LEFT JOIN video_projects p ON p.id = next.video_project_id
       LEFT JOIN projects cp ON cp.id = next.project_id
      WHERE j.id = next.id AND (p.id IS NOT NULL OR cp.id IS NOT NULL)
     RETURNING j.id, j.attempts, j.video_project_id, j.project_id, j.task_id, j.session_id, j.node_id,
               COALESCE(p.team_id, cp.team_id) AS team_id, j.job_type,
               j.model, j.provider_job_id, next.prior_status AS status,
               j.input, COALESCE(p.aspect_ratio, j.input->>'aspect_ratio', '9:16') AS aspect_ratio,
               COALESCE(p.brand_notes, j.input->>'brand_notes') AS brand_notes,
               COALESCE(p.objective, j.input->>'objective') AS objective, j.source_video_comment_id`,
    [LEASE_TTL_SECONDS],
  );
  return r.rows[0] ?? null;
}

function asRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

class JobCancelledError extends Error {
  constructor(jobId: string) {
    super(`video job ${jobId} was cancelled`);
    this.name = "JobCancelledError";
  }
}

class AmbiguousProviderOutcomeError extends Error {
  constructor(jobId: string) {
    super(
      `Video provider outcome is unknown for job ${jobId}; automatic retry is blocked to prevent a duplicate charge.`,
    );
    this.name = "AmbiguousProviderOutcomeError";
  }
}

class ExpiredProviderJobError extends Error {
  constructor(jobId: string, message: string) {
    super(message || `Video provider job expired for job ${jobId}.`);
    this.name = "ExpiredProviderJobError";
  }
}

async function isJobCancelled(pool: PgPool, row: ClaimedJob): Promise<boolean> {
  const r = await pool.query<{ status: string; attempts: number }>(
    `SELECT status, attempts FROM video_generation_jobs WHERE id = $1`,
    [row.id],
  );
  const current = r.rows[0];
  return (
    !current || current.attempts !== row.attempts || (current.status !== "running" && current.status !== "polling")
  );
}

/**
 * One poll-loop heartbeat: extend this claim's lease and report whether the job
 * was cancelled (or re-claimed). Without the renewal a poll that outlives the
 * lease lets another worker (e.g. the new one during a release) claim the same
 * job and poll — or submit — it a second time.
 */
async function renewLeaseUnlessCancelled(pool: PgPool, row: ClaimedJob): Promise<boolean> {
  const r = await pool.query(
    `UPDATE video_generation_jobs SET lease_expires_at = NOW() + make_interval(secs => $3)
      WHERE id = $1 AND attempts = $2 AND status IN ('running', 'polling')
      RETURNING id`,
    [row.id, row.attempts, LEASE_TTL_SECONDS],
  );
  return r.rows.length === 0;
}

async function assertNotCancelled(pool: PgPool, row: ClaimedJob): Promise<void> {
  if (await isJobCancelled(pool, row)) throw new JobCancelledError(row.id);
}

async function resolveAssetToDataUrl(
  deps: ProcessDeps,
  videoProjectId: string,
  rawAssetId: unknown,
): Promise<string | undefined> {
  if (typeof rawAssetId !== "string" || rawAssetId.length === 0) return undefined;
  const r = await deps.pool.query<{ storage_path: string; mime_type: string }>(
    `SELECT storage_path, mime_type FROM video_assets WHERE id = $1 AND video_project_id = $2`,
    [rawAssetId, videoProjectId],
  );
  const row = r.rows[0];
  if (!row) return undefined;
  const stream = await deps.driver.getStream(row.storage_path);
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  return `data:${row.mime_type};base64,${Buffer.from(bytes).toString("base64")}`;
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is string => typeof value === "string" && value.length > 0);
}

function hasStringInput(input: Record<string, unknown>, key: string): boolean {
  return typeof input[key] === "string" && input[key].length > 0;
}

function assertVideoInputSupported(model: string, input: Record<string, unknown>): void {
  const support = supportsVideoInputMode(model, {
    firstFrame:
      hasStringInput(input, "imageAssetId") ||
      hasStringInput(input, "imageUrl") ||
      hasStringInput(input, "firstFrameAssetId") ||
      hasStringInput(input, "firstFrameUrl"),
    lastFrame: hasStringInput(input, "lastFrameAssetId") || hasStringInput(input, "lastFrameUrl"),
    references:
      asStringArray(input.referenceImageAssetIds).length > 0 || asStringArray(input.referenceImageUrls).length > 0,
  });
  if (!support.ok) throw new Error(`UNSUPPORTED_VIDEO_MODEL_INPUT: ${support.reason}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isDefinitiveVideoSubmitRejection(error: unknown): boolean {
  const msg = errorMessage(error);
  return msg.includes("OpenRouter video rate limit exceeded") || /OpenRouter video API error \(4\d\d\)/.test(msg);
}

function isProviderTerminalFailure(error: unknown): boolean {
  return /OpenRouter video generation (failed|cancelled):/.test(errorMessage(error));
}

function isProviderTerminalExpiry(error: unknown): boolean {
  return /OpenRouter video generation expired:/.test(errorMessage(error));
}

async function resolveAssetIdsToDataUrls(
  deps: ProcessDeps,
  videoProjectId: string,
  rawAssetIds: unknown,
): Promise<string[]> {
  const urls = await Promise.all(
    asStringArray(rawAssetIds).map((id) => resolveAssetToDataUrl(deps, videoProjectId, id)),
  );
  return urls.filter((url): url is string => Boolean(url));
}

async function raceWithCancellation<T>(
  pool: PgPool,
  row: ClaimedJob,
  intervalMs: number,
  work: Promise<T>,
): Promise<T> {
  let done = false;
  const watcher = (async (): Promise<never> => {
    while (!done) {
      await new Promise((r) => setTimeout(r, intervalMs));
      if (done) break;
      if (await renewLeaseUnlessCancelled(pool, row)) throw new JobCancelledError(row.id);
    }
    return await new Promise<never>(() => {});
  })();
  try {
    return await Promise.race([work, watcher]);
  } finally {
    done = true;
  }
}

async function handleJob(deps: ProcessDeps, row: ClaimedJob): Promise<void> {
  const input = asRecord(row.input);
  log.info("video job start", {
    job_id: row.id,
    job_type: row.job_type,
    node_id: row.node_id ?? "",
    resumed: row.status === "polling",
  });
  try {
    if (row.job_type === "image") {
      await processImageJob(deps, row, input);
    } else if (row.job_type === "video") {
      await processVideoJob(deps, row, input);
    } else if (row.job_type === "review") {
      await processReviewJob(deps, row, input);
    } else {
      await processExportJob(deps, row, input);
    }
  } catch (err) {
    if (err instanceof JobCancelledError) {
      log.info("video job cancelled — stopped", { job_id: row.id, job_type: row.job_type });
      return;
    }
    if (err instanceof ExpiredProviderJobError) {
      await expireJob(deps, row, err.message);
      return;
    }
    if (err instanceof AmbiguousProviderOutcomeError) {
      await markJobAmbiguous(deps, row, err.message);
      return;
    }
    await failJob(deps, row, errorMessage(err));
  }
}

/**
 * Enforce the team's media allowlist against the model that will actually reach
 * the provider.
 *
 * This is the LAST point where the effective model is knowable. Every enqueue
 * path can persist `model = NULL` — `resolveRevisionModel` deliberately degrades
 * an excluded or retired prior model to null, and the canonical/MCP path may
 * never have named one — so the worker default fills it in here, after every
 * earlier check has already run. A queue-time check alone therefore cannot see
 * the model this job actually spends on.
 *
 * It is also the point that makes an owner's policy change effective on work
 * already queued: policy is re-read per job rather than captured at enqueue, so
 * tightening the allowlist stops jobs still waiting in the queue.
 *
 * Refusing here fails the job before the provider call and before the paid
 * reservation, which is the whole point of a spend control.
 */
async function assertTeamAllowsMediaModel(
  deps: ProcessDeps,
  row: ClaimedJob,
  kind: MediaModelKind,
  model: string,
): Promise<void> {
  const policy = await loadTeamMediaPolicy(deps.pool, row.team_id);
  assertMediaModelAllowedForTeam(kind, kind === "image" ? policy.image : policy.video, model);
}

async function processImageJob(deps: ProcessDeps, row: ClaimedJob, input: Record<string, unknown>): Promise<void> {
  await assertNotCancelled(deps.pool, row);
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  if (!prompt) throw new Error("Image job has no prompt");
  const guidedPrompt = composePrompt({ basePrompt: prompt, brandNotes: row.brand_notes, objective: row.objective });
  // The route writes `imageAssetId` (UUID) for both `image` and `reference`
  // target handles; the worker disambiguates by job_type — image jobs map
  // the upstream asset to the editImage reference input.
  const resolvedReferenceUrl = await resolveAssetToDataUrl(deps, row.video_project_id, input.imageAssetId);
  const requestedReferenceUrl =
    resolvedReferenceUrl ?? (typeof input.referenceImageUrl === "string" ? input.referenceImageUrl : undefined);
  const model = row.model ?? deps.imageGenModel;
  await assertTeamAllowsMediaModel(deps, row, "image", model);
  // An uploaded asset is inlined at full size; send a smaller copy when it cannot fit one request.
  const [referenceUrl] = await fitMediaJobImagesToRequest([requestedReferenceUrl]);
  await assertNotCancelled(deps.pool, row);
  const config = { apiKey: deps.openrouterApiKey, model, timeoutMs: 45_000, baseUrl: "https://openrouter.ai/api/v1" };

  const result = referenceUrl
    ? await deps.imageClient.editImage({ image_url: referenceUrl, instruction: guidedPrompt }, config)
    : await deps.imageClient.generateImage(
        { prompt: guidedPrompt, aspect_ratio: row.aspect_ratio as AspectRatio },
        config,
      );

  const stored = await saveImage(result.image_data);
  const bytes = await Bun.file(stored.path).arrayBuffer();
  if (row.project_id) {
    await completeJobWithFile(
      deps,
      row,
      result.cost_usd,
      {
        shotId: typeof input.shotId === "string" ? input.shotId : (row.node_id ?? row.id),
        bytes,
        mimeType: stored.mime_type,
        extension: stored.extension,
      },
      model,
    );
    return;
  }
  // Upload the bytes, then commit the row + completion atomically: a cancel
  // landing before the commit leaves zero video_assets rows (Req 8.3).
  const uploaded = await uploadAssetBytes(deps, {
    videoProjectId: row.video_project_id,
    teamId: row.team_id,
    name: `keyframe.${stored.extension}`,
    bytes,
    mimeType: stored.mime_type,
  });
  await completeJobWithAsset(deps, row, result.cost_usd, {
    upload: uploaded,
    nodeId: row.node_id,
    kind: "generated_image",
    mimeType: stored.mime_type,
    sizeBytes: bytes.byteLength,
    metadata: { model, mode: referenceUrl ? "image_to_image" : "text_to_image" },
  });
}

async function processVideoJob(deps: ProcessDeps, row: ClaimedJob, input: Record<string, unknown>): Promise<void> {
  await assertNotCancelled(deps.pool, row);
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  if (!prompt) throw new Error("Video job has no motion prompt");
  // Fold the project's brand/objective rules into the motion prompt (they
  // otherwise only reach the reviewer, not the generator).
  const guidedPrompt = composePrompt({ basePrompt: prompt, brandNotes: row.brand_notes, objective: row.objective });
  // Same pattern as processImageJob: the route stores the upstream image
  // input as an asset UUID; for video jobs that resolves to the image-to-video
  // input. A pre-resolved `imageUrl` (tests, future callers) still wins.
  const model = row.model ?? deps.videoGenModel;
  assertVideoInputSupported(model, input);
  const capabilities = getVideoModelCapabilities(model);
  const supportsFirstFrame = capabilities.frameImages.includes("first_frame");
  const supportsLastFrame = capabilities.frameImages.includes("last_frame");
  const resolvedImageUrl = supportsFirstFrame
    ? await resolveAssetToDataUrl(deps, row.video_project_id, input.imageAssetId)
    : undefined;
  const resolvedFirstFrameUrl = supportsFirstFrame
    ? await resolveAssetToDataUrl(deps, row.video_project_id, input.firstFrameAssetId)
    : undefined;
  const resolvedLastFrameUrl = supportsLastFrame
    ? await resolveAssetToDataUrl(deps, row.video_project_id, input.lastFrameAssetId)
    : undefined;
  const resolvedReferenceImageUrls = capabilities.inputReferences
    ? await resolveAssetIdsToDataUrls(deps, row.video_project_id, input.referenceImageAssetIds)
    : [];
  const imageUrl = supportsFirstFrame
    ? (resolvedImageUrl ?? (typeof input.imageUrl === "string" ? input.imageUrl : undefined))
    : undefined;
  const firstFrameUrl = supportsFirstFrame
    ? (resolvedFirstFrameUrl ?? (typeof input.firstFrameUrl === "string" ? input.firstFrameUrl : undefined) ?? imageUrl)
    : undefined;
  const lastFrameUrl = supportsLastFrame
    ? (resolvedLastFrameUrl ?? (typeof input.lastFrameUrl === "string" ? input.lastFrameUrl : undefined))
    : undefined;
  const referenceImageUrls = capabilities.inputReferences
    ? [...resolvedReferenceImageUrls, ...asStringArray(input.referenceImageUrls)]
    : [];
  const seconds = typeof input.seconds === "number" ? input.seconds : undefined;
  // Carry the project aspect to the provider so a 9:16 Reel isn't generated as
  // 16:9 then cropped — the framing must be right at the source.
  const size = VIDEO_SIZE_BY_ASPECT[row.aspect_ratio];
  const config = {
    apiKey: deps.openrouterApiKey,
    model,
    timeoutMs: VIDEO_TIMEOUT_MS,
    baseUrl: "https://openrouter.ai/api/v1",
  };
  const startedAt = Date.now();

  let submitResult: SubmitVideoResponse;
  if (row.provider_job_id) {
    if (row.provider_job_id.startsWith(PROVIDER_SUBMISSION_RESERVATION_PREFIX)) {
      throw new AmbiguousProviderOutcomeError(row.id);
    }
    submitResult = {
      id: row.provider_job_id,
      polling_url: `videos/${row.provider_job_id}`,
      status: "in_progress",
    };
  } else {
    // Only on the branch that actually submits. A job resuming from a provider
    // job id above has already been paid for: refusing it there would strand a
    // running generation the team has been charged for without stopping any
    // spend, and the owner's intent is to prevent new spend, not to abandon
    // work already bought.
    await assertTeamAllowsMediaModel(deps, row, "video", model);
    // Frames and references share one request body, so they share one budget.
    // Fitted before the reservation, so a request that cannot fit costs nothing.
    const [fittedFirstFrameUrl, fittedLastFrameUrl, ...fittedReferenceImageUrls] = await fitMediaJobImagesToRequest([
      firstFrameUrl,
      lastFrameUrl,
      ...referenceImageUrls,
    ]);
    await assertNotCancelled(deps.pool, row);
    const reservation = `${PROVIDER_SUBMISSION_RESERVATION_PREFIX}${row.id}`;
    const reserved = await deps.pool.query(
      `UPDATE video_generation_jobs
          SET provider_job_id = $2, updated_at = NOW()
        WHERE id = $1 AND provider_job_id IS NULL AND attempts = $3 AND status IN ('running', 'polling')
        RETURNING provider_job_id`,
      [row.id, reservation, row.attempts],
    );
    if (reserved.rowCount === 0) throw new JobCancelledError(row.id);
    try {
      submitResult = await deps.videoClient.submitVideoJob(
        {
          prompt: guidedPrompt,
          // Sent only when there is no first frame, and the first frame falls back to it.
          imageUrl,
          firstFrameUrl: fittedFirstFrameUrl,
          lastFrameUrl: fittedLastFrameUrl,
          referenceImageUrls: fittedReferenceImageUrls.filter((url): url is string => url !== undefined),
          seconds,
          size,
        },
        config,
      );
    } catch (error) {
      if (isDefinitiveVideoSubmitRejection(error)) throw error;
      throw new AmbiguousProviderOutcomeError(row.id);
    }
  }
  // Stamp `polling` + persist provider id before the poll so a crash
  // mid-poll leaves a re-claimable row. Only the exact active attempt may
  // advance state; cancellation or reclaim during submit stops this worker.
  const stamped = await deps.pool
    .query(
      `UPDATE video_generation_jobs SET status = 'polling', provider_job_id = $2, updated_at = NOW()
        WHERE id = $1 AND provider_job_id = $3 AND attempts = $4 AND status IN ('running', 'polling')`,
      [
        row.id,
        submitResult.id,
        row.provider_job_id ?? `${PROVIDER_SUBMISSION_RESERVATION_PREFIX}${row.id}`,
        row.attempts,
      ],
    )
    .catch(() => {
      throw new AmbiguousProviderOutcomeError(row.id);
    });
  if (stamped.rowCount === 0) {
    // Preserve a late submission receipt for explicit recovery, without giving
    // its old attempt permission to poll, publish, or change terminal state.
    await deps.pool.query(
      `UPDATE video_generation_jobs SET provider_job_id = $2, updated_at = NOW()
        WHERE id = $1 AND provider_job_id = $3`,
      [row.id, submitResult.id, `${PROVIDER_SUBMISSION_RESERVATION_PREFIX}${row.id}`],
    );
    throw new JobCancelledError(row.id);
  }

  let completed: Awaited<ReturnType<VideoWorkerVideoClient["pollVideoJob"]>>;
  try {
    completed = await raceWithCancellation(
      deps.pool,
      row,
      deps.pollIntervalMs,
      deps.videoClient.pollVideoJob(submitResult, config, startedAt),
    );
  } catch (error) {
    if (error instanceof JobCancelledError) throw error;
    if (isProviderTerminalExpiry(error)) throw new ExpiredProviderJobError(row.id, errorMessage(error));
    if (isProviderTerminalFailure(error)) throw error;
    throw new AmbiguousProviderOutcomeError(row.id);
  }
  if (completed.status === "expired") {
    throw new ExpiredProviderJobError(
      row.id,
      `OpenRouter video generation expired: ${completed.error ?? "no error detail"}`,
    );
  }
  if (completed.status !== "completed") {
    throw new AmbiguousProviderOutcomeError(row.id);
  }
  const contentUrl = completed.unsigned_urls?.[0] ?? `${config.baseUrl}/videos/${completed.id}/content?index=0`;
  const videoData = await deps.videoClient.downloadVideoContent(contentUrl, config);
  if (videoData.byteLength === 0) throw new Error("Generated video content was empty");

  if (row.project_id) {
    await completeJobWithFile(
      deps,
      row,
      completed.usage?.cost,
      {
        shotId: typeof input.shotId === "string" ? input.shotId : (row.node_id ?? row.id),
        bytes: videoData,
        mimeType: "video/mp4",
        extension: "mp4",
      },
      model,
    );
    return;
  }

  const stored = await saveVideoData(videoData, contentUrl);
  const bytes = await Bun.file(stored.path).arrayBuffer();
  // The provider echoes the requested length (not the actual clip duration) and
  // the route sets no `seconds`, so probe the real duration from the file. This
  // keeps export clip_times (timecode→clip mapping for scene revision) accurate.
  const probedDuration = await probeDurationSeconds(stored.path, deps.ffmpegRunner);
  const uploaded = await uploadAssetBytes(deps, {
    videoProjectId: row.video_project_id,
    teamId: row.team_id,
    name: "clip.mp4",
    bytes,
    mimeType: "video/mp4",
  });
  await completeJobWithAsset(deps, row, completed.usage?.cost, {
    upload: uploaded,
    nodeId: row.node_id,
    kind: "generated_clip",
    mimeType: "video/mp4",
    sizeBytes: bytes.byteLength,
    durationSeconds: probedDuration ?? seconds,
    metadata: {
      model,
      mode:
        firstFrameUrl || lastFrameUrl
          ? "image_to_video"
          : referenceImageUrls.length > 0
            ? "reference_to_video"
            : "text_to_video",
      prompt: guidedPrompt,
      providerJobId: completed.id,
      costUsd: completed.usage?.cost,
      firstFrameAssetId:
        typeof input.firstFrameAssetId === "string"
          ? input.firstFrameAssetId
          : typeof input.imageAssetId === "string"
            ? input.imageAssetId
            : undefined,
      lastFrameAssetId: typeof input.lastFrameAssetId === "string" ? input.lastFrameAssetId : undefined,
      referenceImageAssetIds: asStringArray(input.referenceImageAssetIds),
    },
    afterInsert:
      row.node_id && !row.source_video_comment_id
        ? (client) =>
            appendAssetToWiredClipSequences(client, row.video_project_id, row.node_id as string, uploaded.assetId)
        : undefined,
  });
}

/**
 * Place the just-completed `assetId` into every `clip_sequence` wired downstream
 * of `sourceNodeId` (edge `target_handle='clip'`), SCENE-KEYED: it replaces the
 * producing node's existing take rather than blindly appending — re-running a
 * scene must not add a second entry (which played the scene twice in the export).
 * Marks the sequence `clipsCurated` so a later stale full-graph autosave can't
 * revert authoritative membership. Read-modify-write inside the caller's tx.
 */
export async function appendAssetToWiredClipSequences(
  client: import("pg").PoolClient,
  videoProjectId: string,
  sourceNodeId: string,
  assetId: string,
): Promise<boolean> {
  const wired = await client.query<{ id: string; config: unknown; source_node_ids: string[] }>(
    `SELECT seq.id, seq.config,
            ARRAY(
              SELECT edge.source_node_id
                FROM video_graph_edges edge
                JOIN video_graph_nodes source ON source.id = edge.source_node_id
               WHERE edge.video_project_id = $1
                 AND edge.target_node_id = seq.id
                 AND edge.target_handle = 'clip'
                 AND source.node_type = 'video_generation'
               ORDER BY ${videoNodeOrderBySql("source")}
            ) AS source_node_ids
       FROM video_graph_nodes seq
      WHERE seq.video_project_id = $1
        AND seq.node_type = 'clip_sequence'
        AND EXISTS (
          SELECT 1 FROM video_graph_edges edge
           WHERE edge.video_project_id = $1
             AND edge.source_node_id = $2
             AND edge.target_node_id = seq.id
             AND edge.target_handle = 'clip'
        )`,
    [videoProjectId, sourceNodeId],
  );

  let changed = false;
  for (const seq of wired.rows) {
    const assetRows = await client.query<{ id: string; node_id: string }>(
      `SELECT id, node_id FROM video_assets
        WHERE video_project_id = $1
          AND node_id = ANY($2::uuid[])
          AND kind = 'generated_clip'`,
      [videoProjectId, seq.source_node_ids],
    );
    const assetNodeIdByAssetId = new Map(assetRows.rows.map((asset) => [asset.id, asset.node_id]));
    const sceneAssetIds = new Set(
      assetRows.rows.filter((asset) => asset.node_id === sourceNodeId).map((asset) => asset.id),
    );
    const current = clipAssetIdsFromConfig(seq.config);
    const next = placeSceneClipInSequence({
      clipAssetIds: current,
      sceneAssetIds,
      newAssetId: assetId,
      sceneNodeId: sourceNodeId,
      videoNodeOrder: seq.source_node_ids,
      assetNodeIdByAssetId,
    });
    if (next.length === current.length && next.every((id, i) => id === current[i])) continue;
    await client.query(
      `UPDATE video_graph_nodes
          SET config = jsonb_set(
                jsonb_set(config - 'clip_asset_ids', '{clipAssetIds}', $3::jsonb),
                '{clipsCurated}', 'true'::jsonb
              ),
              updated_at = NOW()
        WHERE id = $2 AND video_project_id = $1`,
      [videoProjectId, seq.id, JSON.stringify(next)],
    );
    changed = true;
  }
  return changed;
}

async function processExportJob(deps: ProcessDeps, row: ClaimedJob, input: Record<string, unknown>): Promise<void> {
  await assertNotCancelled(deps.pool, row);
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    await lockVideoGraphRevision(client, row.video_project_id);
    const claim = await client.query(
      `SELECT id FROM video_generation_jobs WHERE id = $1 AND attempts = $2
        AND status IN ('running', 'polling') FOR UPDATE`,
      [row.id, row.attempts],
    );
    if (claim.rowCount === 0) throw new JobCancelledError(row.id);
    await client.query(`UPDATE video_projects SET status = 'exporting' WHERE id = $1`, [row.video_project_id]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  const clipAssetIds = await readClipSequence(deps.pool, row.video_project_id);
  if (clipAssetIds.length === 0) throw new Error("Clip sequence has no clips to export");

  const clips = await resolveClipAssets(deps.pool, row.video_project_id, clipAssetIds);
  let timeCursor = 0;
  const clipTimes = clips.map((c) => {
    const startSec = timeCursor;
    timeCursor += c.duration_seconds == null ? 0 : Number(c.duration_seconds);
    return { clip_asset_id: c.id, start_sec: startSec, end_sec: timeCursor };
  });
  const result = await exportClips({
    clips,
    aspectRatio: row.aspect_ratio,
    driver: deps.driver,
    runFfmpeg: deps.ffmpegRunner,
    workDir: join(process.cwd(), "artifacts", "videos", `export-${row.id}`),
  });

  const uploaded = await uploadAssetBytes(deps, {
    videoProjectId: row.video_project_id,
    teamId: row.team_id,
    name: "final.mp4",
    bytes: result.bytes,
    mimeType: "video/mp4",
  });
  const accepted = await completeJobWithAsset(deps, row, undefined, {
    upload: uploaded,
    nodeId: null,
    kind: "final_export",
    mimeType: "video/mp4",
    sizeBytes: result.bytes.byteLength,
    durationSeconds: timeCursor,
    metadata: { clip_count: clipAssetIds.length, clip_times: clipTimes },
    afterInsert: async (client) => {
      const graphRevision =
        typeof input.graphRevision === "number" && Number.isSafeInteger(input.graphRevision) && input.graphRevision >= 0
          ? input.graphRevision
          : null;
      await client.query(
        `UPDATE video_projects
            SET final_export_asset_id = $2,
                status = 'ready',
                export_stale = CASE
                  WHEN $3::bigint IS NOT NULL AND graph_revision = $3 THEN false
                  ELSE true
                END
          WHERE id = $1`,
        [row.video_project_id, uploaded.assetId, graphRevision],
      );
      await client.query(
        `INSERT INTO video_generation_jobs (video_project_id, node_id, job_type, status, input)
         VALUES ($1, NULL, 'review', 'queued', $2::jsonb)`,
        [row.video_project_id, JSON.stringify({ assetId: uploaded.assetId })],
      );
      return false;
    },
  });

  if (!accepted) return;

  // Mirror the finished MP4 into the project's Files tab (best-effort, fail-open
  // §4 #27): the export already succeeded above, so a Files-sync failure must
  // never fail the turn. syncVideoExportToProjectFiles swallows its own errors;
  // this guard only covers an unexpected throw before it can (e.g. pool.connect).
  try {
    const sync = await syncVideoExportToProjectFiles(
      { pool: deps.pool, driver: deps.driver },
      {
        videoProjectId: row.video_project_id,
        bytes: result.bytes,
        sizeBytes: result.bytes.byteLength,
        mimeType: "video/mp4",
      },
    );
    if (!sync.registered) {
      log.info("video export not mirrored to project files", {
        job_id: row.id,
        video_project_id: row.video_project_id,
        reason: sync.reason,
      });
    }
  } catch (err) {
    log.warn("video export files sync threw", { job_id: row.id, error: String(err) });
  }
}

async function processReviewJob(deps: ProcessDeps, row: ClaimedJob, input: Record<string, unknown>): Promise<void> {
  await assertNotCancelled(deps.pool, row);
  const assetId = typeof input.assetId === "string" ? input.assetId : null;
  if (!assetId) throw new Error("Review job has no target assetId");

  const factsRes = await deps.pool.query<{
    duration_seconds: string | number | null;
    storage_path: string;
    metadata: unknown;
    platform: string;
    aspect_ratio: string;
    duration_target_seconds: number;
    brand_notes: string | null;
    objective: string | null;
  }>(
    `SELECT a.duration_seconds, a.storage_path, a.metadata, p.platform, p.aspect_ratio,
            p.duration_target_seconds, p.brand_notes, p.objective
       FROM video_assets a JOIN video_projects p ON p.id = a.video_project_id
      WHERE a.id = $1 AND a.video_project_id = $2`,
    [assetId, row.video_project_id],
  );
  const facts = factsRes.rows[0];
  if (!facts) throw new Error(`Review target asset ${assetId} not found`);
  const meta = asRecord(facts.metadata);
  const requiredContent = await readReviewRequiredContent(deps.pool, assetId, row.video_project_id);
  const clipCount = typeof meta.clip_count === "number" ? meta.clip_count : 0;
  const durationSeconds = facts.duration_seconds == null ? null : Number(facts.duration_seconds);
  const reviewInput = {
    platform: facts.platform,
    aspectRatio: facts.aspect_ratio,
    durationSeconds,
    targetDurationSeconds: facts.duration_target_seconds,
    clipCount,
    brandNotes: facts.brand_notes,
    objective: facts.objective,
    requiredContent,
  };
  let report: VideoQualityReport;
  try {
    if (durationSeconds === null) throw new Error("Visual review target has no measured duration");
    const frames = await deps.frameSampler({
      driver: deps.driver,
      storageKey: facts.storage_path,
      durationSeconds,
      runFfmpeg: deps.ffmpegRunner,
      workDir: join(process.cwd(), "artifacts", "videos", `review-${row.id}`),
    });
    report = await deps.reviewClient.scoreVideoQuality(reviewInput, {
      apiKey: deps.anthropicApiKey,
      mode: "ai",
      frames,
    });
  } catch (error) {
    report = failedReport(`Visual review unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }

  const client = await deps.pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    const lock = await client.query<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM video_generation_jobs WHERE id = $1 FOR UPDATE`,
      [row.id],
    );
    const current = lock.rows[0]?.status;
    if (lock.rows[0]?.attempts !== row.attempts || (current !== "running" && current !== "polling")) {
      await client.query("ROLLBACK");
      return;
    }
    await client.query(
      `UPDATE video_assets
          SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{quality_report}', $2::jsonb)
        WHERE id = $1 AND video_project_id = $3`,
      [assetId, JSON.stringify(report), row.video_project_id],
    );
    await client.query(
      `UPDATE video_generation_jobs SET status = 'completed', result_asset_id = $2, error = NULL, updated_at = NOW()
        WHERE id = $1`,
      [row.id, assetId],
    );
    await client.query("COMMIT");
    committed = true;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (!committed) return;
  await publishProjectEvent(deps.redis, row.video_project_id, {
    type: "video_review_completed",
    payload: {
      video_project_id: row.video_project_id,
      job_id: row.id,
      asset_id: assetId,
      report,
    },
  });
  log.info("video review completed", { job_id: row.id, asset_id: assetId, verdict: report.overall_verdict });
}

async function readReviewRequiredContent(
  pool: PgPool,
  assetId: string,
  videoProjectId: string,
): Promise<string | null> {
  const res = await pool.query<{ required_content: string | null }>(
    `WITH target_asset AS (
        SELECT id, kind, metadata
          FROM video_assets
         WHERE id = $1 AND video_project_id = $2
      ),
      clip_times AS (
        SELECT clip.value->>'clip_asset_id' AS clip_asset_id, clip.ordinality::int AS ordinality
          FROM target_asset a,
               LATERAL jsonb_array_elements(
                 CASE
                   WHEN jsonb_typeof(COALESCE(a.metadata, '{}'::jsonb)->'clip_times') = 'array'
                   THEN COALESCE(a.metadata, '{}'::jsonb)->'clip_times'
                   ELSE '[]'::jsonb
                 END
               ) WITH ORDINALITY AS clip(value, ordinality)
      ),
      target_clips AS (
        SELECT clip_asset_id, ordinality
          FROM clip_times
         WHERE clip_asset_id IS NOT NULL
        UNION ALL
        SELECT id::text, 1
          FROM target_asset
         WHERE kind = 'generated_clip' AND NOT EXISTS (SELECT 1 FROM clip_times)
      ),
      video_clips AS (
        SELECT target_clips.ordinality, clip.id, clip.node_id
          FROM target_clips
          JOIN video_assets clip
            ON clip.id::text = target_clips.clip_asset_id
           AND clip.video_project_id = $2
           AND clip.kind = 'generated_clip'
      ),
      lineage AS (
        SELECT vc.ordinality, 0 AS rank, job.input->>'prompt' AS prompt
          FROM video_clips vc
          JOIN video_generation_jobs job ON job.result_asset_id = vc.id
        UNION ALL
        SELECT vc.ordinality, 1 AS rank, source.config->>'prompt' AS prompt
          FROM video_clips vc
          JOIN video_graph_edges edge
            ON edge.video_project_id = $2
           AND edge.target_node_id = vc.node_id
           AND edge.target_handle = 'prompt'
          JOIN video_graph_nodes source
            ON source.id = edge.source_node_id
           AND source.video_project_id = $2
           AND source.node_type = 'text_input'
        UNION ALL
        SELECT vc.ordinality, 2 AS rank, image_job.input->>'prompt' AS prompt
          FROM video_clips vc
          JOIN video_graph_edges edge
            ON edge.video_project_id = $2
           AND edge.target_node_id = vc.node_id
           AND edge.target_handle IN ('image', 'first_frame', 'last_frame', 'reference')
          JOIN video_graph_nodes image_node
            ON image_node.id = edge.source_node_id
           AND image_node.video_project_id = $2
           AND image_node.node_type = 'image_generation'
          JOIN video_generation_jobs image_job
            ON image_job.node_id = image_node.id
           AND image_job.result_asset_id IS NOT NULL
        UNION ALL
        SELECT vc.ordinality, 3 AS rank, text_node.config->>'prompt' AS prompt
          FROM video_clips vc
          JOIN video_graph_edges edge
            ON edge.video_project_id = $2
           AND edge.target_node_id = vc.node_id
           AND edge.target_handle IN ('image', 'first_frame', 'last_frame', 'reference')
          JOIN video_graph_nodes image_node
            ON image_node.id = edge.source_node_id
           AND image_node.video_project_id = $2
           AND image_node.node_type = 'image_generation'
          JOIN video_graph_edges image_prompt
            ON image_prompt.video_project_id = $2
           AND image_prompt.target_node_id = image_node.id
           AND image_prompt.target_handle = 'prompt'
          JOIN video_graph_nodes text_node
            ON text_node.id = image_prompt.source_node_id
           AND text_node.video_project_id = $2
           AND text_node.node_type = 'text_input'
      )
      SELECT string_agg(prompt, E'\n' ORDER BY ordinality, rank, prompt) AS required_content
        FROM (
          SELECT DISTINCT ordinality, rank, btrim(prompt) AS prompt
            FROM lineage
           WHERE prompt IS NOT NULL AND btrim(prompt) <> ''
        ) deduped`,
    [assetId, videoProjectId],
  );
  return res.rows[0]?.required_content ?? null;
}

async function readClipSequence(pool: PgPool, videoProjectId: string): Promise<string[]> {
  const r = await pool.query<{ config: unknown }>(
    `SELECT config FROM video_graph_nodes
      WHERE video_project_id = $1 AND node_type = 'clip_sequence'
      ORDER BY created_at ASC LIMIT 1`,
    [videoProjectId],
  );
  const config = asRecord(r.rows[0]?.config);
  return clipAssetIdsFromConfig(config);
}

interface ClipAsset {
  id: string;
  storage_path: string;
  duration_seconds: string | number | null;
}

async function resolveClipAssets(pool: PgPool, videoProjectId: string, clipAssetIds: string[]): Promise<ClipAsset[]> {
  const r = await pool.query<ClipAsset>(
    `SELECT id, storage_path, duration_seconds FROM video_assets
      WHERE video_project_id = $1 AND id = ANY($2)`,
    [videoProjectId, clipAssetIds],
  );
  const byId = new Map(r.rows.map((row) => [row.id, row]));
  const ordered: ClipAsset[] = [];
  for (const id of clipAssetIds) {
    const asset = byId.get(id);
    if (!asset) throw new Error(`Clip asset ${id} not found`);
    ordered.push(asset);
  }
  return ordered;
}

interface UploadedAsset {
  assetId: string;
  key: string;
}

async function uploadAssetBytes(
  deps: ProcessDeps,
  a: { videoProjectId: string; teamId: string; name: string; bytes: ArrayBuffer; mimeType: string },
): Promise<UploadedAsset> {
  if (a.bytes.byteLength === 0) throw new Error("Generated asset content was empty");
  const assetId = randomUUID();
  const key = buildVideoAssetKey({
    teamId: a.teamId,
    videoProjectId: a.videoProjectId,
    assetId,
    originalName: a.name,
  });
  const stream = new Response(Buffer.from(a.bytes)).body as ReadableStream;
  // Register cleanup before uploading. Completion removes this outbox row in
  // the same transaction that makes the asset authoritative; a crash or
  // rollback therefore leaves durable cleanup work instead of an orphan.
  await enqueueVideoStorageCleanup(deps.pool, [key]);
  await deps.driver.put(key, stream, { contentType: a.mimeType, sizeBytes: a.bytes.byteLength });
  return { assetId, key };
}

async function drainUploadedAssetCleanup(deps: ProcessDeps, upload: UploadedAsset): Promise<void> {
  await drainVideoStorageCleanup({ pool: deps.pool, driver: deps.driver, limit: 1 }).catch((error) => {
    log.error("unable to drain uploaded asset cleanup", {
      asset_id: upload.assetId,
      storage_path: upload.key,
      error: String(error),
    });
  });
}

interface CompleteAssetArgs {
  upload: UploadedAsset;
  nodeId: string | null;
  kind: "generated_image" | "generated_clip" | "final_export";
  mimeType: string;
  sizeBytes: number;
  durationSeconds?: number;
  metadata: Record<string, unknown>;
  afterInsert?: (client: import("pg").PoolClient) => Promise<boolean>;
}

async function completeJobWithFile(
  deps: ProcessDeps,
  row: ClaimedJob,
  costUsd: number | undefined,
  output: Pick<CanonicalTakeWriterInput, "shotId" | "bytes" | "mimeType" | "extension">,
  model: string | null,
): Promise<void> {
  const take = await completeCanonicalGeneration(
    { pool: deps.pool, storage: deps.driver, writeTake: deps.canonicalTakeWriter },
    row,
    { ...output, costUsd, model },
  );
  if (!take) return;
  const fileId = take.fileId;
  await recordVideoJobUsage(deps.pool, {
    jobId: row.id,
    videoProjectId: null,
    projectId: row.project_id,
    taskId: row.task_id,
    sessionId: row.session_id,
    jobType: row.job_type,
    model,
    costUsd,
  });
  if (row.project_id) {
    await publishProjectEvent(deps.redis, row.project_id, {
      type: "video_job_completed",
      payload: {
        project_id: row.project_id,
        job_id: row.id,
        node_id: row.node_id,
        job_type: row.job_type,
        result_file_id: fileId,
        model,
        cost_usd: costUsd ?? null,
      },
    });
  }
  log.info("canonical video job completed", { job_id: row.id, result_file_id: fileId });
}

/**
 * Commit the result `video_assets` row and the job-completion flip in one
 * transaction. The completion `UPDATE` runs first and is guarded against a
 * mid-flight cancellation: 0 rows ⇒ cancelled ⇒ ROLLBACK, so a cancelled
 * job never leaves an orphaned asset row.
 */
async function completeJobWithAsset(
  deps: ProcessDeps,
  row: ClaimedJob,
  costUsd: number | undefined,
  a: CompleteAssetArgs,
): Promise<boolean> {
  const client = await deps.pool.connect();
  const effectiveModel = typeof a.metadata.model === "string" && a.metadata.model ? a.metadata.model : row.model;
  let completed = false;
  let graphRevision: number | null = null;
  try {
    await client.query("BEGIN");
    await lockVideoGraphRevision(client, row.video_project_id);
    await lockVideoStorageCleanupPath(client, a.upload.key);
    const lock = await client.query<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM video_generation_jobs WHERE id = $1 FOR UPDATE`,
      [row.id],
    );
    const current = lock.rows[0]?.status;
    if (lock.rows[0]?.attempts !== row.attempts || (current !== "running" && current !== "polling")) {
      await client.query("ROLLBACK");
      log.info("video job not completable — asset write discarded", { job_id: row.id, status: current ?? "missing" });
      return false;
    }
    await client.query(
      `INSERT INTO video_assets (id, video_project_id, node_id, kind, storage_path, mime_type, size_bytes, duration_seconds, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
      [
        a.upload.assetId,
        row.video_project_id,
        a.nodeId,
        a.kind,
        a.upload.key,
        a.mimeType,
        a.sizeBytes,
        a.durationSeconds ?? null,
        JSON.stringify(a.metadata),
      ],
    );
    await client.query(`DELETE FROM video_storage_cleanup_jobs WHERE storage_path = $1`, [a.upload.key]);
    await client.query(
      `UPDATE video_generation_jobs
          SET status = 'completed', result_asset_id = $2, cost_usd = $3,
              model = COALESCE(model, $4), error = NULL, updated_at = NOW()
        WHERE id = $1`,
      [row.id, a.upload.assetId, costUsd ?? null, effectiveModel],
    );
    if (a.afterInsert && (await a.afterInsert(client))) {
      graphRevision = await advanceVideoGraphRevision(client, row.video_project_id, { markExportStale: true });
    }
    await client.query("COMMIT");
    completed = true;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
    if (!completed) await drainUploadedAssetCleanup(deps, a.upload);
  }
  // Event + log only after the commit made the asset row visible.
  if (!completed) return false;
  // The provider has already charged for this asset, so billing is recorded
  // outside the completion transaction and never fails the job.
  await recordVideoJobUsage(deps.pool, {
    jobId: row.id,
    videoProjectId: row.video_project_id,
    jobType: row.job_type,
    model: effectiveModel,
    costUsd,
  });
  await publishProjectEvent(deps.redis, row.video_project_id, {
    type: "video_job_completed",
    payload: {
      video_project_id: row.video_project_id,
      job_id: row.id,
      node_id: row.node_id,
      job_type: row.job_type,
      result_asset_id: a.upload.assetId,
      source_video_comment_id: row.source_video_comment_id,
      model: effectiveModel,
      cost_usd: costUsd ?? null,
    },
  });
  if (graphRevision !== null) {
    await publishProjectEvent(
      deps.redis,
      row.video_project_id,
      // Server-originated: no client save to echo, so the origin id stays null
      // and the client keeps treating this as a remote change.
      buildVideoGraphUpdatedEvent({
        videoProjectId: row.video_project_id,
        currentRevision: graphRevision,
        focusShotId: row.node_id,
        originClientMutationId: null,
      }),
    );
  }
  log.info("video job completed", { job_id: row.id, job_type: row.job_type, result_asset_id: a.upload.assetId });
  return true;
}

/**
 * The text the job sent the provider (prompt, brand notes, objective, image
 * URLs). A provider body can echo it, so every failure text the job stores,
 * publishes or logs has it redacted.
 */
function jobRequestInputs(row: ClaimedJob): GenerationRequestInputs {
  const input = row.input ?? {};
  return [
    input.prompt,
    row.brand_notes,
    row.objective,
    input.referenceImageUrl,
    input.imageUrl,
    input.firstFrameUrl,
    input.lastFrameUrl,
    input.referenceImageUrls,
  ];
}

/** A failure message for the worker log: the provider's words without the job's own inputs or echoed secrets. */
function logSafeJobError(row: ClaimedJob, message: string): string {
  return redactGenerationError(message, jobRequestInputs(row));
}

async function markJobAmbiguous(deps: ProcessDeps, row: ClaimedJob, message: string): Promise<void> {
  const eventProjectId = row.project_id ?? row.video_project_id;
  const userMessage = sanitizeGenerationError(message, row.job_type, jobRequestInputs(row));
  log.error("video job provider outcome ambiguous", {
    job_id: row.id,
    job_type: row.job_type,
    error: logSafeJobError(row, message),
  });
  const updated = await deps.pool.query(
    `UPDATE video_generation_jobs
        SET status = 'ambiguous', error = $2, lease_expires_at = NULL, updated_at = NOW()
      WHERE id = $1
        AND attempts = $3 AND provider_job_id IS NOT NULL
        AND status IN ('running', 'polling')
      RETURNING id`,
    [row.id, userMessage, row.attempts],
  );
  if (updated.rowCount === 0) return;
  await publishProjectEvent(deps.redis, eventProjectId, {
    type: VIDEO_JOB_AMBIGUOUS_EVENT_TYPE,
    payload: {
      video_project_id: row.video_project_id,
      project_id: row.project_id,
      job_id: row.id,
      node_id: row.node_id,
      job_type: row.job_type,
      model: row.model,
      cost_usd: null,
      error: userMessage,
    },
  });
}

async function expireJob(deps: ProcessDeps, row: ClaimedJob, message: string): Promise<void> {
  const eventProjectId = row.project_id ?? row.video_project_id;
  const userMessage = sanitizeGenerationError(message, row.job_type, jobRequestInputs(row));
  log.error("video provider job expired", {
    job_id: row.id,
    job_type: row.job_type,
    error: logSafeJobError(row, message),
  });
  const updated = await deps.pool.query(
    `UPDATE video_generation_jobs SET status = 'expired', error = $2, updated_at = NOW()
      WHERE id = $1 AND attempts = $3 AND status IN ('running', 'polling')`,
    [row.id, userMessage, row.attempts],
  );
  if (updated.rowCount === 0) return;
  await publishProjectEvent(deps.redis, eventProjectId, {
    type: "video_job_failed",
    payload: {
      video_project_id: row.video_project_id,
      project_id: row.project_id,
      job_id: row.id,
      node_id: row.node_id,
      job_type: row.job_type,
      status: "expired",
      error: userMessage,
    },
  });
}

async function failJob(deps: ProcessDeps, row: ClaimedJob, message: string): Promise<void> {
  const eventProjectId = row.project_id ?? row.video_project_id;
  const userMessage = sanitizeGenerationError(message, row.job_type, jobRequestInputs(row));
  log.error("video job failed", { job_id: row.id, job_type: row.job_type, error: logSafeJobError(row, message) });
  const client = await deps.pool.connect();
  try {
    await client.query("BEGIN");
    if (row.job_type === "export") await lockVideoGraphRevision(client, row.video_project_id);
    const updated = await client.query(
      `UPDATE video_generation_jobs
          SET status = 'failed', error = $2,
              provider_job_id = CASE WHEN provider_job_id LIKE $3 THEN NULL ELSE provider_job_id END,
              updated_at = NOW()
        WHERE id = $1 AND attempts = $4 AND status IN ('running', 'polling')`,
      [row.id, userMessage, `${PROVIDER_SUBMISSION_RESERVATION_PREFIX}%`, row.attempts],
    );
    if (updated.rowCount === 0) {
      await client.query("ROLLBACK");
      return;
    }
    if (row.job_type === "export") {
      await client.query(`UPDATE video_projects SET status = 'draft' WHERE id = $1 AND status = 'exporting'`, [
        row.video_project_id,
      ]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  await publishProjectEvent(deps.redis, eventProjectId, {
    type: "video_job_failed",
    payload: {
      video_project_id: row.video_project_id,
      project_id: row.project_id,
      job_id: row.id,
      node_id: row.node_id,
      job_type: row.job_type,
      status: "failed",
      error: userMessage,
    },
  });
}
