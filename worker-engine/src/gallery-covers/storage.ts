import { createHash } from "node:crypto";
import { isValidUUID, ValidationError } from "@/shared/index.ts";
import { GALLERY_COVER_RENDER_SPEC_VERSION } from "./types.ts";

const SHA256 = /^[0-9a-f]{64}$/;

export type GalleryCoverMediaKind = "video" | "poster";

export function buildGalleryCoverStorageKey(args: {
  renderId: string;
  sourcePublishId: string;
  manifestHash: string;
  renderSpecVersion: string;
  digest: string;
  kind: GalleryCoverMediaKind;
}): string {
  if (
    !isValidUUID(args.renderId) ||
    !isValidUUID(args.sourcePublishId) ||
    !SHA256.test(args.manifestHash) ||
    args.renderSpecVersion !== GALLERY_COVER_RENDER_SPEC_VERSION ||
    !SHA256.test(args.digest)
  ) {
    throw new ValidationError("Invalid gallery cover storage identity");
  }
  const ext = args.kind === "video" ? "mp4" : "jpg";
  return `gallery-covers/${args.renderId}/${args.sourcePublishId}/${args.renderSpecVersion}/${args.manifestHash}/${args.digest}/cover.${ext}`;
}

export function validateGalleryCoverStorageOwnership(args: {
  key: string;
  renderId: string;
  sourcePublishId: string;
  manifestHash: string;
  renderSpecVersion: string;
  digest: string;
  kind: GalleryCoverMediaKind;
}): void {
  if (args.key !== buildGalleryCoverStorageKey(args))
    throw new ValidationError("Invalid gallery cover storage ownership");
}

export function digestGalleryCoverBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export type GalleryCoverPublicPath = { renderId: string; kind: GalleryCoverMediaKind };

export function parseGalleryCoverPublicPath(relPath: string): GalleryCoverPublicPath | null {
  if (relPath.includes("\0") || relPath.includes("\\") || relPath.includes("..")) return null;
  const match = /^gallery-covers\/([0-9a-f-]+)\/(cover\.mp4|poster\.jpg)$/.exec(relPath);
  if (!match || !isValidUUID(match[1] ?? "")) return null;
  return { renderId: match[1] as string, kind: match[2] === "cover.mp4" ? "video" : "poster" };
}
