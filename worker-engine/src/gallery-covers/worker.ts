import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { drainGalleryCoverCleanup } from "./cleanup.ts";
import { drainInitialGalleryCoverAdmission } from "./initial-admission.ts";
import {
  claimNextGalleryCoverRender,
  completeGalleryCoverRender,
  failGalleryCoverRender,
  markExpiredGalleryCoverRendersAmbiguous,
  markGalleryCoverRenderAmbiguous,
  renewGalleryCoverRenderLease,
  stageGalleryCoverOutput,
  supersedeGalleryCoverRender,
} from "./lifecycle.ts";
import { GALLERY_COVER_PROFILE, parseGalleryCoverProbe } from "./profile.ts";
import { GalleryCoverRenderError, type GalleryCoverRenderer } from "./renderer.ts";
import { buildGalleryCoverStorageKey, digestGalleryCoverBytes } from "./storage.ts";
import {
  GALLERY_COVER_LEASE_RENEW_INTERVAL_MS,
  GALLERY_COVER_LEASE_SECONDS,
  type GalleryCoverSourceFile,
} from "./types.ts";

const log = createLogger("gallery-cover-worker");

export async function runNextGalleryCover(args: {
  pool: PgPool;
  storage: StorageDriver;
  renderer: GalleryCoverRenderer;
  resolveSource(job: NonNullable<Awaited<ReturnType<typeof claimNextGalleryCoverRender>>>): Promise<{
    frozenContentDir: string;
    entryPath: string;
    files: GalleryCoverSourceFile[];
  }>;
}): Promise<"idle" | "ready" | "superseded" | "failed" | "ambiguous"> {
  const leaseToken = randomUUID();
  const job = await claimNextGalleryCoverRender(args.pool, {
    leaseToken,
    leaseDurationSeconds: GALLERY_COVER_LEASE_SECONDS,
  });
  if (!job) return "idle";
  let leaseFailure: unknown;
  let renewal = Promise.resolve();
  const renew = () => {
    renewal = renewal
      .then(async () => {
        if (
          !(await renewGalleryCoverRenderLease(args.pool, {
            renderId: job.id,
            leaseToken,
            leaseDurationSeconds: GALLERY_COVER_LEASE_SECONDS,
          }))
        ) {
          throw new GalleryCoverRenderError("completion_indeterminate");
        }
      })
      .catch((error) => {
        leaseFailure = error;
      });
    return renewal;
  };
  const heartbeat = setInterval(() => void renew(), GALLERY_COVER_LEASE_RENEW_INTERVAL_MS);
  heartbeat.unref();
  const checkpoint = async () => {
    await renew();
    if (leaseFailure) throw new GalleryCoverRenderError("completion_indeterminate", leaseFailure);
  };
  let completing = false;
  try {
    await checkpoint();
    const source = await args.resolveSource(job);
    await checkpoint();
    const media = await args.renderer.render({
      job,
      frozenContentDir: source.frozenContentDir,
      entryPath: source.entryPath,
      files: source.files,
      timeoutMs: GALLERY_COVER_PROFILE.maxRenderMs,
    });
    await checkpoint();
    let probe: ReturnType<typeof parseGalleryCoverProbe>;
    try {
      probe = parseGalleryCoverProbe(media.probe);
    } catch (error) {
      throw new GalleryCoverRenderError("probe_rejected", error);
    }
    if (
      !media.video.byteLength ||
      !media.poster.byteLength ||
      media.video.byteLength !== probe.videoBytes ||
      media.poster.byteLength !== probe.posterBytes
    )
      throw new GalleryCoverRenderError("media_invalid");
    const videoSha256 = digestGalleryCoverBytes(media.video);
    const posterSha256 = digestGalleryCoverBytes(media.poster);
    const videoStorageKey = buildGalleryCoverStorageKey({
      renderId: job.id,
      sourcePublishId: job.sourcePublishId,
      manifestHash: job.manifestHash,
      renderSpecVersion: job.renderSpecVersion,
      digest: videoSha256,
      kind: "video",
    });
    const posterStorageKey = buildGalleryCoverStorageKey({
      renderId: job.id,
      sourcePublishId: job.sourcePublishId,
      manifestHash: job.manifestHash,
      renderSpecVersion: job.renderSpecVersion,
      digest: posterSha256,
      kind: "poster",
    });
    await stageGalleryCoverOutput(args.pool, {
      renderId: job.id,
      leaseToken,
      kind: "video",
      storageKey: videoStorageKey,
      sha256: videoSha256,
      bytes: media.video.byteLength,
    });
    const videoPut = await args.storage.put(
      videoStorageKey,
      new Response(media.video as BodyInit).body as ReadableStream,
      {
        contentType: "video/mp4",
        sizeBytes: media.video.byteLength,
        idempotencyKey: job.id,
      },
    );
    await verifyStoredOutput(args.storage, videoStorageKey, videoSha256, media.video.byteLength, videoPut.etag);
    await checkpoint();
    await stageGalleryCoverOutput(args.pool, {
      renderId: job.id,
      leaseToken,
      kind: "poster",
      storageKey: posterStorageKey,
      sha256: posterSha256,
      bytes: media.poster.byteLength,
    });
    const posterPut = await args.storage.put(
      posterStorageKey,
      new Response(media.poster as BodyInit).body as ReadableStream,
      {
        contentType: "image/jpeg",
        sizeBytes: media.poster.byteLength,
        idempotencyKey: job.id,
      },
    );
    await verifyStoredOutput(args.storage, posterStorageKey, posterSha256, media.poster.byteLength, posterPut.etag);
    await checkpoint();
    completing = true;
    const completion = await completeGalleryCoverRender(args.pool, {
      renderId: job.id,
      leaseToken,
      videoStorageKey,
      posterStorageKey,
      videoSha256,
      posterSha256,
      videoBytes: media.video.byteLength,
      posterBytes: media.poster.byteLength,
      renderDurationMs: probe.renderDurationMs,
    });
    return completion.outcome === "activated" ? "ready" : "superseded";
  } catch (error) {
    if (error instanceof GalleryCoverRenderError && error.code === "source_superseded") {
      const settlement = await supersedeGalleryCoverRender(args.pool, { renderId: job.id, leaseToken });
      if (!settlement.settled) throw new GalleryCoverRenderError("completion_indeterminate", error);
      return "superseded";
    }
    const code =
      completing || leaseFailure
        ? "completion_indeterminate"
        : error instanceof GalleryCoverRenderError
          ? error.code
          : "render_failed";
    if (code === "completion_indeterminate") {
      const settlement = await markGalleryCoverRenderAmbiguous(args.pool, {
        renderId: job.id,
        leaseToken,
        errorCode: code,
      });
      if (!settlement.settled) throw new GalleryCoverRenderError("completion_indeterminate", error);
      return "ambiguous";
    }
    const settlement = await failGalleryCoverRender(args.pool, { renderId: job.id, leaseToken, errorCode: code });
    if (!settlement.settled) throw new GalleryCoverRenderError("completion_indeterminate", error);
    return "failed";
  } finally {
    clearInterval(heartbeat);
    await renewal;
  }
}

async function verifyStoredOutput(
  storage: StorageDriver,
  storageKey: string,
  expectedSha256: string,
  expectedBytes: number,
  putEtag: string,
): Promise<void> {
  if (putEtag !== expectedSha256) throw new GalleryCoverRenderError("media_invalid");
  const head = await storage.head(storageKey);
  if (!head || head.etag !== expectedSha256 || head.size !== expectedBytes) {
    throw new GalleryCoverRenderError("media_invalid");
  }
}

export interface GalleryCoverWorkerHandle {
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<void>;
}

export function createGalleryCoverWorker(args: {
  pool: PgPool;
  storage: StorageDriver;
  renderer: GalleryCoverRenderer;
  resolveSource: Parameters<typeof runNextGalleryCover>[0]["resolveSource"];
  intervalMs?: number;
}): GalleryCoverWorkerHandle {
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<void> | null = null;
  let stopping = false;

  async function runTick(): Promise<void> {
    await markExpiredGalleryCoverRendersAmbiguous(args.pool);
    await drainInitialGalleryCoverAdmission(args.pool);
    await drainGalleryCoverCleanup(args.pool, args.storage);
    await runNextGalleryCover(args);
  }

  async function tick(): Promise<void> {
    if (stopping || running) return;
    running = runTick()
      .catch((error) => log.error("gallery cover worker tick failed", { error: String(error) }))
      .finally(() => {
        running = null;
      });
    await running;
  }

  return {
    start() {
      if (timer || stopping) return;
      timer = setInterval(() => void tick(), args.intervalMs ?? 5_000);
      timer.unref();
      void tick();
    },
    async stop() {
      stopping = true;
      if (timer) clearInterval(timer);
      timer = null;
      await running;
    },
    tick,
  };
}
