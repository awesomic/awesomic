/**
 * Ties the freeze pipeline to gallery item lifecycle: insert a pending
 * publish row, freeze, and record the result. Shared by submission and
 * admin direct-add — "Admin direct-add uses the same path" per the plan.
 */

import type { PgPool } from "../db/pool.ts";
import type { FilesystemProofActor } from "../sites-publish-bundle/filesystem-proof.ts";
import { freezeGalleryShowcase, type GalleryFreezeResult } from "./freeze.ts";
import type { GalleryPreflightSource } from "./preflight.ts";
import { runGalleryPreflight } from "./preflight.ts";
import {
  activateGalleryPublish,
  type GalleryPublishProvenance,
  insertPendingGalleryPublish,
  markGalleryPublishFailed,
  markGalleryPublishReady,
} from "./store.ts";

export interface FreezeAndRecordArgs {
  pool: PgPool;
  source: GalleryPreflightSource;
  publishRoot: string;
  galleryItemId: string;
  entryPath: string;
  provenance: GalleryPublishProvenance;
  sourceRunId?: string | null;
  sourceUrl?: string | null;
  createdBy?: string | null;
  actor: FilesystemProofActor;
  /** Activate the publish immediately once ready (admin direct-add). Submissions leave it for review. */
  activateOnReady?: boolean;
}

export interface FreezeAndRecordResult {
  publishId: string;
  freeze: GalleryFreezeResult;
  activated: boolean;
}

/**
 * Preflight-only check, no DB writes, no bytes copied. Used to validate a
 * submission BEFORE creating its gallery_items row, so a bad source is
 * rejected with a specific reason instead of creating an item that can
 * never pass review.
 */
export async function preflightGalleryCandidate(source: GalleryPreflightSource, entryPath: string) {
  return runGalleryPreflight(source, entryPath);
}

/**
 * Create the pending publish row, freeze, and record ready/failed. Callers
 * that want immediate activation (admin direct-add) pass `activateOnReady`;
 * ordinary submissions leave activation for the reviewer.
 */
export async function freezeAndRecordGalleryPublish(args: FreezeAndRecordArgs): Promise<FreezeAndRecordResult> {
  const pending = await insertPendingGalleryPublish(args.pool, {
    galleryItemId: args.galleryItemId,
    provenance: args.provenance,
    entryPath: args.entryPath,
    sourceRunId: args.sourceRunId,
    sourceUrl: args.sourceUrl,
    createdBy: args.createdBy,
  });

  const freeze = await freezeGalleryShowcase(args.source, {
    publishRoot: args.publishRoot,
    galleryItemId: args.galleryItemId,
    entryPath: args.entryPath,
    idempotencyKey: pending.id,
    actor: args.actor,
  });

  if (!freeze.ok) {
    await markGalleryPublishFailed(args.pool, { publishId: pending.id, rejections: freeze.rejections });
    return { publishId: pending.id, freeze, activated: false };
  }

  // The ready transition atomically reuses the winner of a concurrent
  // same-item/same-hash freeze, so reruns never duplicate or strand a row.
  const readyPublishId = await markGalleryPublishReady(args.pool, {
    publishId: pending.id,
    storagePrefix: freeze.bundleDigest,
    manifestHash: freeze.bundleDigest,
    files: freeze.files.map((file) => ({
      path: file.path,
      storageKey: file.path,
      mimeType: file.contentType,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
    })),
  });

  let activated = false;
  if (args.activateOnReady) {
    const result = await activateGalleryPublish(args.pool, {
      galleryItemId: args.galleryItemId,
      publishId: readyPublishId,
    });
    activated = result.activated;
  }

  return { publishId: readyPublishId, freeze, activated };
}
