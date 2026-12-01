/**
 * Consistency assets API wrapper. Mirrors backend
 * `worker-engine/src/api/routes/consistency-assets.ts` (commit 375c62ed).
 *
 * Pattern parity (AGENTS.md): Valibot schema at the boundary, paired
 * `__tests__/consistency-assets.test.ts`, request via `api/client.ts`.
 *
 * Snake↔camel happens automatically in `client.ts request()`. Types here are
 * camelCase end-to-end; the wire format on the worker is snake_case.
 *
 * Backend errors of interest:
 *  - 409 `slug_taken` — POST /consistency-assets when (team, slug) collides.
 *  - 409 `no_current_version` — POST /:id/publish before any version exists.
 *  - 409 `must_be_published` — POST /:id/set-default on a non-published asset.
 *  - 403 ForbiddenError — non-admin tried publish / set-default.
 */

import * as v from "valibot";
import { ApiError, request } from "./client";

const AssetStatusSchema = v.picklist(["draft", "ready", "published", "archived", "failed"]);
const PurposeSchema = v.picklist(["prompt_context", "reference", "generated_from"]);

export const ConsistencyAssetSchema = v.object({
  id: v.string(),
  teamId: v.string(),
  name: v.string(),
  slug: v.string(),
  status: AssetStatusSchema,
  isDefault: v.boolean(),
  currentVersionId: v.nullable(v.string()),
  sourceRunId: v.nullable(v.string()),
  createdBy: v.nullable(v.string()),
  metadata: v.record(v.string(), v.unknown()),
  deletedAt: v.nullable(v.string()),
  createdAt: v.string(),
  updatedAt: v.string(),
});

export const ConsistencyAssetVersionSchema = v.object({
  id: v.string(),
  assetId: v.string(),
  versionNumber: v.number(),
  designMdFileId: v.nullable(v.string()),
  manifestFileId: v.nullable(v.string()),
  bundleFolderId: v.nullable(v.string()),
  manifest: v.record(v.string(), v.unknown()),
  checksumSha256: v.nullable(v.string()),
  createdBy: v.nullable(v.string()),
  createdAt: v.string(),
});

const ConsistencyAssetListSchema = v.object({ assets: v.array(ConsistencyAssetSchema) });
const ConsistencyAssetSingleSchema = v.object({ asset: ConsistencyAssetSchema });
const ConsistencyAssetDetailSchema = v.object({
  asset: ConsistencyAssetSchema,
  versions: v.array(ConsistencyAssetVersionSchema),
});
const ConsistencyAssetVersionSingleSchema = v.object({ version: ConsistencyAssetVersionSchema });
const ConsistencyAssetUsageSchema = v.object({
  usage: v.array(
    v.object({
      assetVersionId: v.string(),
      versionNumber: v.number(),
      purpose: PurposeSchema,
      runCount: v.number(),
    }),
  ),
  purposes: v.array(PurposeSchema),
});

export type ConsistencyAsset = v.InferOutput<typeof ConsistencyAssetSchema>;
export type ConsistencyAssetVersion = v.InferOutput<typeof ConsistencyAssetVersionSchema>;
export type ConsistencyAssetUsage = v.InferOutput<typeof ConsistencyAssetUsageSchema>["usage"][number];
export type ConsistencyAssetStatus = v.InferOutput<typeof AssetStatusSchema>;
export type ConsistencyAssetPurpose = v.InferOutput<typeof PurposeSchema>;

export interface CreateAssetInput {
  name: string;
  slug: string;
  metadata?: Record<string, unknown>;
  sourceRunId?: string | null;
}

export interface UpdateAssetInput {
  name?: string;
  metadata?: Record<string, unknown>;
}

export interface CreateVersionInput {
  designMdFileId?: string | null;
  manifestFileId?: string | null;
  bundleFolderId?: string | null;
  manifest?: Record<string, unknown>;
  checksumSha256?: string | null;
}

export function buildListAssetsPath(status?: ConsistencyAssetStatus): string {
  if (!status) return "/consistency-assets";
  const qs = new URLSearchParams({ status }).toString();
  return `/consistency-assets?${qs}`;
}

export function buildUsagePath(assetId: string, range?: { from?: string; to?: string }): string {
  const params = new URLSearchParams();
  if (range?.from) params.set("from", range.from);
  if (range?.to) params.set("to", range.to);
  const qs = params.toString();
  return qs ? `/consistency-assets/${assetId}/usage?${qs}` : `/consistency-assets/${assetId}/usage`;
}

export async function listConsistencyAssets(status?: ConsistencyAssetStatus): Promise<ConsistencyAsset[]> {
  const { assets } = await request<{ assets: ConsistencyAsset[] }>(buildListAssetsPath(status), {
    schema: ConsistencyAssetListSchema,
  });
  return assets;
}

export async function getConsistencyAsset(
  assetId: string,
): Promise<{ asset: ConsistencyAsset; versions: ConsistencyAssetVersion[] }> {
  return await request<{ asset: ConsistencyAsset; versions: ConsistencyAssetVersion[] }>(
    `/consistency-assets/${assetId}`,
    { schema: ConsistencyAssetDetailSchema },
  );
}

// pattern-skip: `body` cast matches existing pattern in folders.ts / files.ts.
// Cleanest fix is widening RequestOptions.body in api/client.ts to accept
// `object`, but that's a cross-cutting refactor outside this PR's scope.
export async function createConsistencyAsset(input: CreateAssetInput): Promise<ConsistencyAsset> {
  const { asset } = await request<{ asset: ConsistencyAsset }>("/consistency-assets", {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    schema: ConsistencyAssetSingleSchema,
  });
  return asset;
}

export async function updateConsistencyAsset(assetId: string, patch: UpdateAssetInput): Promise<ConsistencyAsset> {
  const { asset } = await request<{ asset: ConsistencyAsset }>(`/consistency-assets/${assetId}`, {
    method: "PATCH",
    body: patch as unknown as Record<string, unknown>,
    schema: ConsistencyAssetSingleSchema,
  });
  return asset;
}

export async function publishConsistencyAsset(assetId: string): Promise<ConsistencyAsset> {
  const { asset } = await request<{ asset: ConsistencyAsset }>(`/consistency-assets/${assetId}/publish`, {
    method: "POST",
    schema: ConsistencyAssetSingleSchema,
  });
  return asset;
}

export async function createConsistencyAssetVersion(
  assetId: string,
  input: CreateVersionInput,
): Promise<ConsistencyAssetVersion> {
  const { version } = await request<{ version: ConsistencyAssetVersion }>(`/consistency-assets/${assetId}/versions`, {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    schema: ConsistencyAssetVersionSingleSchema,
  });
  return version;
}

export async function getConsistencyAssetVersionBundle(
  assetId: string,
  versionId: string,
): Promise<ConsistencyAssetVersion> {
  const { version } = await request<{ version: ConsistencyAssetVersion }>(
    `/consistency-assets/${assetId}/versions/${versionId}/bundle`,
    { schema: ConsistencyAssetVersionSingleSchema },
  );
  return version;
}

export async function getConsistencyAssetUsage(
  assetId: string,
  range?: { from?: string; to?: string },
): Promise<ConsistencyAssetUsage[]> {
  const { usage } = await request<{ usage: ConsistencyAssetUsage[] }>(buildUsagePath(assetId, range), {
    schema: ConsistencyAssetUsageSchema,
  });
  return usage;
}

/** Type guard: backend returned 409 `slug_taken` from POST /consistency-assets. */
export function isSlugTakenError(err: unknown): err is ApiError & { body: { existing_id: string | null } } {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  const body = err.body as { error?: string } | null;
  return body?.error === "slug_taken";
}

/** Type guard: 409 `must_be_published` (set-default) or `no_current_version` (publish). */
export function isPublishStateError(err: unknown): err is ApiError {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  const body = err.body as { error?: string } | null;
  return body?.error === "must_be_published" || body?.error === "no_current_version";
}
