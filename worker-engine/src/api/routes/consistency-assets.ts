/**
 * Consistency assets routes — Feature 09 §2.8, Phase 3.2.
 *
 *   GET   /api/consistency-assets
 *   POST  /api/consistency-assets
 *   GET   /api/consistency-assets/:id
 *   PATCH /api/consistency-assets/:id
 *   POST  /api/consistency-assets/:id/publish
 *   POST  /api/consistency-assets/:id/set-default
 *   POST  /api/consistency-assets/:id/versions
 *   GET   /api/consistency-assets/:id/versions/:version_id/bundle
 *   GET   /api/consistency-assets/:id/usage
 *
 * Team is derived from `AuthContext` — never accept `org_id`/`team_id`
 * in the body (§2.8). Assets are immutable past publish: editing
 * `name`/`metadata` is allowed, content lives in `consistency_asset_versions`.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import {
  ASSET_STATUSES,
  type AssetStatus,
  CONSISTENCY_ASSET_PURPOSES,
  type ConsistencyAsset,
  type ConsistencyAssetPurpose,
  type ConsistencyAssetVersion,
} from "@/shared/types/consistency.ts";

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const UUID_RE = /^[a-f0-9-]{36}$/;
const ID_PATTERN = /^\/consistency-assets\/([a-f0-9-]{36})(?:\/|$)/;
const VERSION_BUNDLE_PATTERN = /^\/consistency-assets\/([a-f0-9-]{36})\/versions\/([a-f0-9-]{36})\/bundle$/;
const VERSIONS_PATTERN = /^\/consistency-assets\/([a-f0-9-]{36})\/versions$/;
const PUBLISH_PATTERN = /^\/consistency-assets\/([a-f0-9-]{36})\/publish$/;
const SET_DEFAULT_PATTERN = /^\/consistency-assets\/([a-f0-9-]{36})\/set-default$/;
const USAGE_PATTERN = /^\/consistency-assets\/([a-f0-9-]{36})\/usage$/;

interface AssetRow {
  id: string;
  team_id: string;
  name: string;
  slug: string;
  status: AssetStatus;
  is_default: boolean;
  current_version_id: string | null;
  source_run_id: string | null;
  created_by: string | null;
  metadata: unknown;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface VersionRow {
  id: string;
  asset_id: string;
  version_number: number;
  design_md_file_id: string | null;
  manifest_file_id: string | null;
  bundle_folder_id: string | null;
  manifest: unknown;
  checksum_sha256: string | null;
  created_by: string | null;
  created_at: Date;
}

function requireTeamId(ctx: AuthContext): string {
  if (!ctx.teamId) throw new NotFoundError("consistency_asset", "no_team");
  return ctx.teamId;
}

function requireTeamOwnerOrAdmin(ctx: AuthContext): void {
  if (ctx.teamRole !== "owner" && ctx.teamRole !== "admin") {
    throw new ForbiddenError("team owner/admin required for this consistency-asset operation");
  }
}

function readBody(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") throw new ValidationError("body must be a JSON object");
  return raw as Record<string, unknown>;
}

function validateName(raw: unknown): string {
  if (typeof raw !== "string") throw new ValidationError("name must be a string");
  const trimmed = raw.trim();
  if (!trimmed) throw new ValidationError("name must be non-empty");
  if (trimmed.length > 240) throw new ValidationError("name must be ≤240 characters");
  return trimmed;
}

function validateSlug(raw: unknown): string {
  if (typeof raw !== "string") throw new ValidationError("slug must be a string");
  const trimmed = raw.trim().toLowerCase();
  if (!SLUG_RE.test(trimmed)) {
    throw new ValidationError("slug must match [a-z0-9-]{1,64} (start/end alphanumeric)");
  }
  return trimmed;
}

function validateOptionalUuid(raw: unknown, field: string): string | null {
  if (raw == null) return null;
  if (typeof raw !== "string" || !UUID_RE.test(raw)) {
    throw new ValidationError(`${field} must be a UUID`);
  }
  return raw;
}

function validateMetadata(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("metadata must be a JSON object");
  }
  return raw as Record<string, unknown>;
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  return {};
}

function mapAsset(row: AssetRow): ConsistencyAsset {
  return {
    id: row.id,
    team_id: row.team_id,
    name: row.name,
    slug: row.slug,
    status: row.status,
    is_default: row.is_default,
    current_version_id: row.current_version_id,
    source_run_id: row.source_run_id,
    created_by: row.created_by,
    metadata: parseJsonObject(row.metadata),
    deleted_at: row.deleted_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mapVersion(row: VersionRow): ConsistencyAssetVersion {
  return {
    id: row.id,
    asset_id: row.asset_id,
    version_number: row.version_number,
    design_md_file_id: row.design_md_file_id,
    manifest_file_id: row.manifest_file_id,
    bundle_folder_id: row.bundle_folder_id,
    manifest: parseJsonObject(row.manifest),
    checksum_sha256: row.checksum_sha256,
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

function extractAssetIdFromPath(req: Request, pattern: RegExp): string {
  const m = new URL(req.url).pathname.match(pattern);
  const id = m?.[1];
  if (!id) throw new NotFoundError("consistency_asset", "");
  return id;
}

async function loadAsset(pool: PgPool, teamId: string, assetId: string): Promise<AssetRow> {
  const r = await pool.query<AssetRow>(
    `SELECT id, team_id, name, slug, status, is_default, current_version_id, source_run_id,
            created_by, metadata, deleted_at, created_at, updated_at
       FROM consistency_assets
      WHERE id = $1 AND team_id = $2 AND deleted_at IS NULL`,
    [assetId, teamId],
  );
  const row = r.rows[0];
  if (!row) throw new NotFoundError("consistency_asset", assetId);
  return row;
}

export function createConsistencyAssetsRoutes(pool: PgPool) {
  // ── GET /consistency-assets ────────────────────────────────────────
  async function listAssets(req: Request, ctx: AuthContext): Promise<Response> {
    const teamId = requireTeamId(ctx);
    const url = new URL(req.url);
    const statusFilter = url.searchParams.get("status");
    const params: unknown[] = [teamId];
    const where = ["team_id = $1", "deleted_at IS NULL"];
    if (statusFilter) {
      if (!(ASSET_STATUSES as readonly string[]).includes(statusFilter)) {
        return jsonResponse({ error: "invalid_status", allowed: ASSET_STATUSES }, 400);
      }
      params.push(statusFilter);
      where.push(`status = $${params.length}`);
    }
    const r = await pool.query<AssetRow>(
      `SELECT id, team_id, name, slug, status, is_default, current_version_id, source_run_id,
              created_by, metadata, deleted_at, created_at, updated_at
         FROM consistency_assets
        WHERE ${where.join(" AND ")}
        ORDER BY updated_at DESC
        LIMIT 200`,
      params,
    );
    return jsonResponse({ assets: r.rows.map(mapAsset) });
  }

  // ── POST /consistency-assets ───────────────────────────────────────
  async function createAsset(req: Request, ctx: AuthContext): Promise<Response> {
    const teamId = requireTeamId(ctx);
    const body = readBody(await req.json().catch(() => null));
    const name = validateName(body.name);
    const slug = validateSlug(body.slug);
    const metadata = validateMetadata(body.metadata);
    const sourceRunId = validateOptionalUuid(body.source_run_id, "source_run_id");

    const insert = await pool.query<AssetRow>(
      `INSERT INTO consistency_assets (team_id, name, slug, status, source_run_id, created_by, metadata)
       VALUES ($1, $2, $3, 'draft', $4, $5, $6::jsonb)
       ON CONFLICT (team_id, slug) WHERE deleted_at IS NULL DO NOTHING
       RETURNING id, team_id, name, slug, status, is_default, current_version_id, source_run_id,
                 created_by, metadata, deleted_at, created_at, updated_at`,
      [teamId, name, slug, sourceRunId, ctx.userId || null, JSON.stringify(metadata)],
    );
    const row = insert.rows[0];
    if (!row) {
      // Slug collision — surface 409 with the existing asset id so the
      // client can decide to PATCH or pick a fresh slug.
      const existing = await pool.query<{ id: string }>(
        `SELECT id FROM consistency_assets WHERE team_id = $1 AND slug = $2 AND deleted_at IS NULL`,
        [teamId, slug],
      );
      return jsonResponse({ error: "slug_taken", existing_id: existing.rows[0]?.id ?? null }, 409);
    }
    return jsonResponse({ asset: mapAsset(row) }, 201);
  }

  // ── GET /consistency-assets/:id ────────────────────────────────────
  async function getAsset(req: Request, ctx: AuthContext): Promise<Response> {
    const teamId = requireTeamId(ctx);
    const id = extractAssetIdFromPath(req, ID_PATTERN);
    const asset = await loadAsset(pool, teamId, id);
    const versions = await pool.query<VersionRow>(
      `SELECT id, asset_id, version_number, design_md_file_id, manifest_file_id, bundle_folder_id,
              manifest, checksum_sha256, created_by, created_at
         FROM consistency_asset_versions
        WHERE asset_id = $1
        ORDER BY version_number DESC
        LIMIT 50`,
      [id],
    );
    return jsonResponse({ asset: mapAsset(asset), versions: versions.rows.map(mapVersion) });
  }

  // ── PATCH /consistency-assets/:id ─────────────────────────────────
  async function updateAsset(req: Request, ctx: AuthContext): Promise<Response> {
    const teamId = requireTeamId(ctx);
    const id = extractAssetIdFromPath(req, ID_PATTERN);
    await loadAsset(pool, teamId, id);
    const body = readBody(await req.json().catch(() => null));
    const sets: string[] = [];
    const params: unknown[] = [];
    if (body.name !== undefined) {
      params.push(validateName(body.name));
      sets.push(`name = $${params.length}`);
    }
    if (body.metadata !== undefined) {
      params.push(JSON.stringify(validateMetadata(body.metadata)));
      sets.push(`metadata = $${params.length}::jsonb`);
    }
    if (sets.length === 0) throw new ValidationError("at least one field required");
    params.push(id, teamId);
    const r = await pool.query<AssetRow>(
      `UPDATE consistency_assets SET ${sets.join(", ")}, updated_at = now()
        WHERE id = $${params.length - 1} AND team_id = $${params.length} AND deleted_at IS NULL
        RETURNING id, team_id, name, slug, status, is_default, current_version_id, source_run_id,
                  created_by, metadata, deleted_at, created_at, updated_at`,
      params,
    );
    const row = r.rows[0];
    if (!row) throw new NotFoundError("consistency_asset", id);
    return jsonResponse({ asset: mapAsset(row) });
  }

  // ── POST /consistency-assets/:id/publish ──────────────────────────
  async function publishAsset(req: Request, ctx: AuthContext): Promise<Response> {
    const teamId = requireTeamId(ctx);
    requireTeamOwnerOrAdmin(ctx);
    const id = extractAssetIdFromPath(req, PUBLISH_PATTERN);
    const asset = await loadAsset(pool, teamId, id);
    if (!asset.current_version_id) {
      return jsonResponse({ error: "no_current_version" }, 409);
    }
    const r = await pool.query<AssetRow>(
      `UPDATE consistency_assets SET status = 'published', updated_at = now()
        WHERE id = $1 AND team_id = $2 AND deleted_at IS NULL
        RETURNING id, team_id, name, slug, status, is_default, current_version_id, source_run_id,
                  created_by, metadata, deleted_at, created_at, updated_at`,
      [id, teamId],
    );
    return jsonResponse({ asset: mapAsset(r.rows[0]!) });
  }

  // ── POST /consistency-assets/:id/set-default ──────────────────────
  // Req 6.3: atomic flip. Route ships v1 (admin UI is v2) so the schema
  // is exercised end-to-end before any consumer surface.
  async function setDefaultAsset(req: Request, ctx: AuthContext): Promise<Response> {
    const teamId = requireTeamId(ctx);
    requireTeamOwnerOrAdmin(ctx);
    const id = extractAssetIdFromPath(req, SET_DEFAULT_PATTERN);
    const asset = await loadAsset(pool, teamId, id);
    if (asset.status !== "published") {
      return jsonResponse({ error: "must_be_published" }, 409);
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE consistency_assets SET is_default = false, updated_at = now()
          WHERE team_id = $1 AND is_default = true AND deleted_at IS NULL AND id <> $2`,
        [teamId, id],
      );
      const updated = await client.query<AssetRow>(
        `UPDATE consistency_assets SET is_default = true, updated_at = now()
          WHERE id = $1 AND team_id = $2 AND deleted_at IS NULL
          RETURNING id, team_id, name, slug, status, is_default, current_version_id, source_run_id,
                    created_by, metadata, deleted_at, created_at, updated_at`,
        [id, teamId],
      );
      await client.query("COMMIT");
      return jsonResponse({ asset: mapAsset(updated.rows[0]!) });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  // ── POST /consistency-assets/:id/versions ─────────────────────────
  async function createVersion(req: Request, ctx: AuthContext): Promise<Response> {
    const teamId = requireTeamId(ctx);
    const id = extractAssetIdFromPath(req, VERSIONS_PATTERN);
    await loadAsset(pool, teamId, id);
    const body = readBody(await req.json().catch(() => null));
    const designMdFileId = validateOptionalUuid(body.design_md_file_id, "design_md_file_id");
    const manifestFileId = validateOptionalUuid(body.manifest_file_id, "manifest_file_id");
    const bundleFolderId = validateOptionalUuid(body.bundle_folder_id, "bundle_folder_id");
    const manifest = validateMetadata(body.manifest);
    const checksum = body.checksum_sha256 == null ? null : String(body.checksum_sha256);
    if (checksum != null && !/^[a-f0-9]{64}$/i.test(checksum)) {
      throw new ValidationError("checksum_sha256 must be a hex SHA-256");
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT id FROM consistency_assets WHERE id = $1 AND team_id = $2 FOR UPDATE`, [id, teamId]);
      const next = await client.query<{ v: number }>(
        `SELECT COALESCE(MAX(version_number), 0) + 1 AS v FROM consistency_asset_versions WHERE asset_id = $1`,
        [id],
      );
      const versionNumber = next.rows[0]?.v ?? 1;
      const inserted = await client.query<VersionRow>(
        `INSERT INTO consistency_asset_versions
           (asset_id, version_number, design_md_file_id, manifest_file_id, bundle_folder_id, manifest, checksum_sha256, created_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
         RETURNING id, asset_id, version_number, design_md_file_id, manifest_file_id, bundle_folder_id,
                   manifest, checksum_sha256, created_by, created_at`,
        [
          id,
          versionNumber,
          designMdFileId,
          manifestFileId,
          bundleFolderId,
          JSON.stringify(manifest),
          checksum,
          ctx.userId || null,
        ],
      );
      const versionRow = inserted.rows[0]!;
      await client.query(
        `UPDATE consistency_assets SET current_version_id = $1, status = CASE
           WHEN status = 'draft' THEN 'ready'::text ELSE status END, updated_at = now()
         WHERE id = $2`,
        [versionRow.id, id],
      );
      await client.query("COMMIT");
      return jsonResponse({ version: mapVersion(versionRow) }, 201);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  // ── GET /consistency-assets/:id/versions/:version_id/bundle ───────
  async function getVersionBundle(req: Request, ctx: AuthContext): Promise<Response> {
    const teamId = requireTeamId(ctx);
    const m = new URL(req.url).pathname.match(VERSION_BUNDLE_PATTERN);
    if (!m) throw new NotFoundError("consistency_asset_version", "");
    const [, assetId, versionId] = m;
    await loadAsset(pool, teamId, assetId!);
    const r = await pool.query<VersionRow>(
      `SELECT id, asset_id, version_number, design_md_file_id, manifest_file_id, bundle_folder_id,
              manifest, checksum_sha256, created_by, created_at
         FROM consistency_asset_versions WHERE id = $1 AND asset_id = $2`,
      [versionId, assetId],
    );
    const row = r.rows[0];
    if (!row) throw new NotFoundError("consistency_asset_version", versionId!);
    return jsonResponse({ version: mapVersion(row) });
  }

  // ── GET /consistency-assets/:id/usage ─────────────────────────────
  async function getUsage(req: Request, ctx: AuthContext): Promise<Response> {
    const teamId = requireTeamId(ctx);
    const id = extractAssetIdFromPath(req, USAGE_PATTERN);
    await loadAsset(pool, teamId, id);
    const url = new URL(req.url);
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    const params: unknown[] = [id];
    const conditions: string[] = ["rca.asset_id = $1"];
    if (from && !Number.isNaN(Date.parse(from))) {
      params.push(from);
      conditions.push(`rca.created_at >= $${params.length}::timestamptz`);
    }
    if (to && !Number.isNaN(Date.parse(to))) {
      params.push(to);
      conditions.push(`rca.created_at <= $${params.length}::timestamptz`);
    }
    const r = await pool.query<{
      asset_version_id: string;
      version_number: number;
      purpose: ConsistencyAssetPurpose;
      run_count: string | number;
    }>(
      `SELECT rca.asset_version_id, cav.version_number, rca.purpose, COUNT(DISTINCT rca.run_id) AS run_count
         FROM run_consistency_assets rca
         JOIN consistency_asset_versions cav ON cav.id = rca.asset_version_id
        WHERE ${conditions.join(" AND ")}
        GROUP BY rca.asset_version_id, cav.version_number, rca.purpose
        ORDER BY cav.version_number DESC, rca.purpose ASC`,
      params,
    );
    const usage = r.rows.map((row) => ({
      asset_version_id: row.asset_version_id,
      version_number: row.version_number,
      purpose: row.purpose,
      run_count: typeof row.run_count === "number" ? row.run_count : Number.parseInt(String(row.run_count), 10),
    }));
    return jsonResponse({ usage, purposes: CONSISTENCY_ASSET_PURPOSES });
  }

  return {
    listAssets,
    createAsset,
    getAsset,
    updateAsset,
    publishAsset,
    setDefaultAsset,
    createVersion,
    getVersionBundle,
    getUsage,
  };
}
