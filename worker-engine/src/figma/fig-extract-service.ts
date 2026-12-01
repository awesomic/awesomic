import { randomUUID } from "node:crypto";
import { chooseAvailableFileName } from "@/api/routes/files-helpers.ts";
import { loadProjectsConfig } from "@/config/projects-config.ts";
import type { PgPool } from "@/db/pool.ts";
import { recordBootstrapSkippedRows } from "@/project-files/drive-mirror-files-store.ts";
import { openBackgroundFilesWrite } from "@/project-files/drive-write-through.ts";
import { resolveProjectFolderPath } from "@/project-files/project-file-path.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { buildFileKey } from "@/storage/index.ts";
import { buildFigArtifacts, type ExtractedAsset } from "./fig-artifacts.ts";
import { decodeFig } from "./fig-decode.ts";

const log = createLogger("fig-extract-service");
const INDEX_MIME = "text/markdown";
const STRUCTURE_MIME = "application/json";
const EXT_MIME: Record<ExtractedAsset["ext"], string> = {
  png: "image/png",
  jpg: "image/jpeg",
  bin: "application/octet-stream",
  svg: "image/svg+xml",
};

export interface FigSourceFile {
  id: string;
  projectId: string;
  teamId: string;
  name: string;
  storagePath: string;
  parentFolderId: string | null;
  uploadedBy: string | null;
}

export interface FigExtractSummary {
  indexFileId: string;
  structureFileId: string;
  assetFileIds: string[];
  nodeCount: number;
  assetCount: number;
}

interface PersistSpec {
  name: string;
  mime: string;
  bytes: Uint8Array;
  /** Names used in the folder, `name` (picked from them) included; the name actually written joins them. */
  takenNames: Set<string>;
}

/** Strip a trailing `.fig` (case-insensitive) so artifacts are named after the design. */
function figStem(name: string): string {
  return name.replace(/\.fig$/i, "").trim() || "figma";
}

async function readAll(driver: StorageDriver, key: string, maxBytes: number): Promise<Uint8Array> {
  const stream = await driver.getStream(key);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`fig file exceeds the ${maxBytes}-byte parse ceiling`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function persistArtifact(
  pool: PgPool,
  driver: StorageDriver,
  source: FigSourceFile,
  spec: PersistSpec,
  metadata: Record<string, unknown>,
): Promise<string> {
  const fileId = randomUUID();
  const versionNumber = 1;
  const key = buildFileKey({
    teamId: source.teamId,
    projectId: source.projectId,
    fileId,
    versionNumber,
    originalName: spec.name,
  });
  const stream = new Response(Buffer.from(spec.bytes)).body!;
  const { etag } = await driver.put(key, stream, {
    contentType: spec.mime,
    sizeBytes: spec.bytes.byteLength,
  });

  // A background import never wakes a sleeping VM nor fails on an unreachable Drive: it is then owed.
  await using filesWrite = await openBackgroundFilesWrite(source.projectId);

  const drive = filesWrite.drive;
  let owed = filesWrite.owed;
  let name = spec.name;
  if (drive) {
    // The name is free in Files; the Drive may still hold an agent's file Files never lists.
    const folder = source.parentFolderId
      ? await resolveProjectFolderPath(pool, source.projectId, source.parentFolderId)
      : null;
    if (source.parentFolderId && !folder) throw new Error(`project folder path unresolved: ${source.parentFolderId}`);
    name = await drive
      .writeStoredUnderFreeName(
        { fileId, storageKey: key, sizeBytes: spec.bytes.byteLength },
        { folder, name: spec.name, taken: [...spec.takenNames].filter((taken) => taken !== spec.name) },
      )
      .catch((error) => {
        log.warn("figma artifact could not reach the Drive; it stays owed", { name: spec.name, error: String(error) });
        owed = true;
        return spec.name;
      });
    spec.takenNames.add(name);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO project_files (
         id, project_id, parent_folder_id, kind, name, mime_type, size_bytes,
         storage_path, metadata, upload_status, uploaded_by
       ) VALUES ($1, $2, $3, 'file', $4, $5, $6, $7, $8::jsonb, 'active', $9)`,
      [
        fileId,
        source.projectId,
        source.parentFolderId,
        name,
        spec.mime,
        spec.bytes.byteLength,
        key,
        JSON.stringify(metadata),
        source.uploadedBy,
      ],
    );
    const versionId = randomUUID();
    await client.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [versionId, fileId, versionNumber, key, spec.bytes.byteLength, etag, source.uploadedBy],
    );
    await client.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);
    if (owed) await recordBootstrapSkippedRows(client, source.projectId, [{ fileId, versionId }]);
    await client.query("COMMIT");
    return fileId;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Decode a stored `.fig` and persist its navigable index, structure, and raster
 * assets as sibling `project_files`. Each artifact carries a
 * `figma_source_file_id` back-reference so the source `.fig` and its extracted
 * children stay linked without a schema change.
 */
export async function extractFigArtifacts(
  pool: PgPool,
  driver: StorageDriver,
  source: FigSourceFile,
): Promise<FigExtractSummary> {
  const raw = await readAll(driver, source.storagePath, loadProjectsConfig().maxUploadBytes);
  const decoded = await decodeFig(raw);
  const artifacts = buildFigArtifacts(decoded);
  const stem = figStem(source.name);
  const baseMetadata = { figma_source_file_id: source.id, figma_source_name: source.name };

  const existing = await pool.query<{ name: string }>(
    `SELECT name FROM project_files
      WHERE project_id = $1 AND parent_folder_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL`,
    [source.projectId, source.parentFolderId],
  );
  const takenNames = new Set(existing.rows.map((r) => r.name));
  const pickName = (requested: string): string => {
    const chosen = chooseAvailableFileName(requested, takenNames);
    takenNames.add(chosen);
    return chosen;
  };

  const indexFileId = await persistArtifact(
    pool,
    driver,
    source,
    {
      name: pickName(`${stem} — figma-index.md`),
      mime: INDEX_MIME,
      bytes: new TextEncoder().encode(artifacts.indexMarkdown),
      takenNames,
    },
    { ...baseMetadata, figma_artifact_kind: "index" },
  );
  const structureFileId = await persistArtifact(
    pool,
    driver,
    source,
    {
      name: pickName(`${stem} — structure.json`),
      mime: STRUCTURE_MIME,
      bytes: new TextEncoder().encode(artifacts.structureJson),
      takenNames,
    },
    { ...baseMetadata, figma_artifact_kind: "structure" },
  );

  const assetFileIds: string[] = [];
  for (const asset of artifacts.assets) {
    const id = await persistArtifact(
      pool,
      driver,
      source,
      { name: pickName(asset.fileName), mime: EXT_MIME[asset.ext], bytes: asset.bytes, takenNames },
      { ...baseMetadata, figma_artifact_kind: "asset", figma_asset_hash: asset.hash, figma_used_by: asset.usedBy },
    );
    assetFileIds.push(id);
  }

  return {
    indexFileId,
    structureFileId,
    assetFileIds,
    nodeCount: decoded.nodes.length,
    assetCount: artifacts.assets.length,
  };
}
