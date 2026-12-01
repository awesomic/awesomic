/**
 * Freeze orchestration: preflight -> materialize -> validate -> activate.
 *
 * Turns a candidate showcase (an abstract `GalleryPreflightSource` plus an
 * entry path) into an immutable, hashed, atomically-activated bundle under
 * `<publishRoot>/<galleryItemId>/`. Each gallery item gets its own proofRoot
 * — `activateFilesystemBundle` tracks one active bundle per proofRoot, which
 * maps exactly onto "one gallery item has one active publish at a time";
 * `gallery_items.active_publish_id` in Postgres remains the sole public
 * resolver authority, this module only owns getting bytes onto disk safely.
 *
 * A failed preflight or materialize step never reaches `activateFilesystemBundle`
 * — no partial or invalid bundle is ever offered for activation.
 */

import { join } from "node:path";
import {
  activateFilesystemBundle,
  type FilesystemProofActor,
  type FilesystemProofOperationResult,
  readFilesystemProofState,
} from "../sites-publish-bundle/filesystem-proof.ts";
import { snapshotGalleryMedia } from "./external-media.ts";
import type { GalleryMaterializeRejection } from "./materialize.ts";
import { materializeGalleryBundle, removeGalleryMaterializeStagingRoot } from "./materialize.ts";
import { type GalleryPreflightRejection, type GalleryPreflightSource, runGalleryPreflight } from "./preflight.ts";

export interface GalleryFreezeActivateRejection {
  code: "GALLERY_FREEZE_ACTIVATE_FAILED";
  path: string;
}

export type GalleryFreezeRejection =
  | GalleryPreflightRejection
  | GalleryMaterializeRejection
  | GalleryFreezeActivateRejection
  | { code: "GALLERY_EXTERNAL_MEDIA_UNAVAILABLE"; path: string };

export interface GalleryFreezeSuccess {
  ok: true;
  bundleDigest: string;
  entryPath: string;
  files: readonly { path: string; sizeBytes: number; sha256: string; contentType: string }[];
}

export type GalleryFreezeResult = GalleryFreezeSuccess | { ok: false; rejections: GalleryFreezeRejection[] };

export interface GalleryFreezeOptions {
  /** Root directory holding every gallery item's own proofRoot subdirectory. */
  publishRoot: string;
  galleryItemId: string;
  entryPath: string;
  /** Idempotency key — a rerun (e.g. the migration pass) with the same key against the same manifest never duplicates a copy. */
  idempotencyKey: string;
  actor: FilesystemProofActor;
}

function galleryProofRoot(publishRoot: string, galleryItemId: string): string {
  return join(publishRoot, galleryItemId);
}

/**
 * git-sha-shaped placeholder — `activateFilesystemBundle` requires 7-64 hex
 * chars to record *some* source provenance, but a user submission has no git
 * SHA. The gallery item's own id (already a lowercase-hex UUID) is a stable,
 * audit-traceable stand-in that identifies WHICH item this activation
 * belongs to — distinct from `idempotencyKey`, which must vary per attempt.
 */
export function sourceShaForGalleryItem(galleryItemId: string): string {
  return galleryItemId.replace(/-/g, "");
}

export async function freezeGalleryShowcase(
  source: GalleryPreflightSource,
  options: GalleryFreezeOptions,
): Promise<GalleryFreezeResult> {
  const preflight = await runGalleryPreflight(source, options.entryPath);
  if (!preflight.ok) {
    return { ok: false, rejections: preflight.rejections };
  }

  let snapshot: Awaited<ReturnType<typeof snapshotGalleryMedia>>;
  try {
    snapshot = await snapshotGalleryMedia(source, preflight.files);
  } catch {
    return { ok: false, rejections: [{ code: "GALLERY_EXTERNAL_MEDIA_UNAVAILABLE", path: options.entryPath }] };
  }
  const materialized = await materializeGalleryBundle(snapshot.source, snapshot.files);
  if (!materialized.ok) {
    return { ok: false, rejections: materialized.rejections };
  }

  const proofRoot = galleryProofRoot(options.publishRoot, options.galleryItemId);
  try {
    // Read the proofRoot's real current pointer rather than assume null: this
    // proofRoot's activate is called on EVERY freeze attempt for this item
    // (not just approved ones), so after the first freeze it is never null
    // again. A caller-supplied guess here previously broke every second
    // freeze of the same item with EXPECTED_ACTIVE_BUNDLE_CONFLICT.
    const currentState = await readFilesystemProofState(proofRoot);
    const activation = await activateFilesystemBundle({
      proofRoot,
      sourceRoot: materialized.sourceRoot,
      manifest: materialized.manifest,
      expectedActiveBundleId: currentState.active_bundle_id,
      actor: options.actor,
      sourceSha: sourceShaForGalleryItem(options.galleryItemId),
      runnerTime: new Date().toISOString(),
      idempotencyKey: options.idempotencyKey,
    });
    return activationToFreezeResult(activation, options.entryPath, materialized.manifest.files);
  } finally {
    await removeGalleryMaterializeStagingRoot(materialized.sourceRoot);
  }
}

function activationToFreezeResult(
  activation: FilesystemProofOperationResult,
  entryPath: string,
  manifestFiles: readonly { path: string; content_type: string; size_bytes: number; sha256: string }[],
): GalleryFreezeResult {
  if (!activation.ok) {
    return {
      ok: false,
      rejections: [{ code: "GALLERY_FREEZE_ACTIVATE_FAILED", path: entryPath }],
    };
  }
  return {
    ok: true,
    bundleDigest: activation.bundle_digest,
    entryPath,
    files: manifestFiles.map((file) => ({
      path: file.path,
      sizeBytes: file.size_bytes,
      sha256: file.sha256,
      contentType: file.content_type,
    })),
  };
}
