import * as v from "valibot";
import { request } from "./client";

export const ArtifactPreviewSchema = v.object({
  path: v.string(),
  bundleRoot: v.optional(v.string()),
  kind: v.picklist(["single", "page", "slide", "html"]),
  label: v.optional(v.string()),
  group: v.optional(v.string()),
  pageSlug: v.optional(v.string()),
  slideIndex: v.optional(v.number()),
  source: v.optional(v.picklist(["v2", "legacy_import"])),
});
export type ArtifactPreview = v.InferOutput<typeof ArtifactPreviewSchema>;

const ArtifactSourceSchema = v.picklist(["v2", "legacy_import"]);

export const ArtifactDownloadSchema = v.object({
  path: v.string(),
  bundleRoot: v.optional(v.string()),
  label: v.optional(v.string()),
  mimeType: v.string(),
  size: v.number(),
  source: v.optional(ArtifactSourceSchema),
  downloadUrl: v.optional(v.string()),
});
export type ArtifactDownload = v.InferOutput<typeof ArtifactDownloadSchema>;

export const ArtifactPreviewItemSchema = v.object({
  type: v.literal("preview"),
  path: v.string(),
  bundleRoot: v.optional(v.string()),
  label: v.optional(v.string()),
  mimeType: v.string(),
  size: v.number(),
  source: v.optional(ArtifactSourceSchema),
  previewKind: v.optional(v.picklist(["single", "page", "slide", "html"])),
  pageSlug: v.optional(v.string()),
  slideIndex: v.optional(v.number()),
  group: v.optional(v.string()),
});

export const ArtifactDownloadItemSchema = v.object({
  type: v.literal("download"),
  path: v.string(),
  bundleRoot: v.optional(v.string()),
  label: v.optional(v.string()),
  mimeType: v.string(),
  size: v.number(),
  source: v.optional(ArtifactSourceSchema),
  downloadUrl: v.optional(v.string()),
});

export const ArtifactItemSchema = v.variant("type", [ArtifactPreviewItemSchema, ArtifactDownloadItemSchema]);
export type ArtifactItem = v.InferOutput<typeof ArtifactItemSchema>;

export const ArtifactDiscoveryResponseSchema = v.object({
  previews: v.array(ArtifactPreviewSchema),
  downloads: v.optional(v.array(ArtifactDownloadSchema), []),
  items: v.optional(v.array(ArtifactItemSchema), []),
  preferredPath: v.nullable(v.string()),
  preferredDownloadPath: v.optional(v.nullable(v.string()), null),
  preferredItem: v.optional(v.nullable(ArtifactItemSchema), null),
  manifestPreferredPath: v.optional(v.nullable(v.string()), null),
});
export type ArtifactDiscoveryResponse = v.InferOutput<typeof ArtifactDiscoveryResponseSchema>;

export async function discoverArtifacts(sessionId: string): Promise<ArtifactDiscoveryResponse> {
  const res = await request<ArtifactDiscoveryResponse>(
    `/agent/sessions/${encodeURIComponent(sessionId)}/artifacts/discover`,
  );
  const parsed = v.safeParse(ArtifactDiscoveryResponseSchema, res);
  if (!parsed.success) {
    throw new Error(`discoverArtifacts: schema mismatch — ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  return parsed.output;
}
