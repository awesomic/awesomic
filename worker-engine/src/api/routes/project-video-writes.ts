import { randomUUID } from "node:crypto";
import { maxWorkspaceFileBytes } from "@/agent/workspace-file-limits.ts";
import { CanonicalProjectFileVersionConflictError } from "@/agent/workspace-sync.ts";
import { createProjectAccessMiddleware, projectIdFromPath } from "@/api/middleware/project-access.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  parseVideoExportSourceReceipt,
  VIDEO_COMPOSITION_MAX_BYTES,
  VIDEO_COMPOSITION_PATH,
  VIDEO_SOURCE_RECEIPT_HEADER,
  writeCanonicalProjectWorkspaceFile,
} from "@/project-files/canonical-project-workspace-write.ts";
import { ValidationError, WorkerError } from "@/shared/index.ts";
import type { StorageDriver } from "@/storage/driver.ts";

export { VIDEO_COMPOSITION_MAX_BYTES, VIDEO_COMPOSITION_PATH };
export const VIDEO_EXPORT_PATH = "video/renders/final.mp4";
export const VIDEO_ASSET_UPLOADS_PATH = "video/assets/uploads";
const VIDEO_COMPOSITION_REQUEST_MAX_BYTES = VIDEO_COMPOSITION_MAX_BYTES * 4 + 1_024;
// The production edge proxy refuses browser request bodies above 100 MiB.
export const BROWSER_VIDEO_WRITE_MAX_BYTES = 100 * 1024 * 1024;
export const VIDEO_EXPORT_MAX_BYTES = BROWSER_VIDEO_WRITE_MAX_BYTES;
export const VIDEO_ASSET_MAX_BYTES = BROWSER_VIDEO_WRITE_MAX_BYTES;

const compositionPattern = /^\/projects\/([0-9a-f-]+)\/video\/composition$/i;
const exportPattern = /^\/projects\/([0-9a-f-]+)\/video\/export$/i;
const assetPattern = /^\/projects\/([0-9a-f-]+)\/video\/asset$/i;

interface ProjectVideoWriteDependencies {
  pool: PgPool;
  storage?: StorageDriver;
  writeFile?: typeof writeCanonicalProjectWorkspaceFile;
}

interface CompositionBody {
  content?: unknown;
  expected_version_id?: unknown;
}

async function readBytesBounded(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  const declaredBytes = declared === null ? null : Number.parseInt(declared, 10);
  if (declaredBytes !== null && Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
    throw new WorkerError(`Request body exceeds ${maxBytes} bytes`, "PAYLOAD_TOO_LARGE", 413);
  }
  if (!request.body) return new Uint8Array();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new WorkerError(`Request body exceeds ${maxBytes} bytes`, "PAYLOAD_TOO_LARGE", 413);
    }
    chunks.push(value);
  }
  if (declaredBytes !== null && Number.isFinite(declaredBytes) && declaredBytes !== size) {
    throw new ValidationError("Request body did not match declared Content-Length");
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function sanitizedAssetFilename(request: Request): string {
  const filename = new URL(request.url).searchParams.get("filename");
  if (filename === null || filename.trim().length === 0) throw new ValidationError("filename is required");
  const basename =
    filename
      .split(/[\\/]/)
      .at(-1)
      ?.replace(/\p{Cc}/gu, "")
      .trim() ?? "";
  if (!basename || basename === "." || basename === "..") {
    throw new ValidationError("filename must contain a valid basename");
  }
  return basename;
}

export function createProjectVideoWriteRoutes(deps: ProjectVideoWriteDependencies) {
  const { withProjectAccess } = createProjectAccessMiddleware(deps.pool);
  const writeFile = deps.writeFile ?? writeCanonicalProjectWorkspaceFile;

  const putComposition = withProjectAccess(
    projectIdFromPath(compositionPattern),
    "edit",
  )(async (request, context) => {
    const body = await readJsonBody<CompositionBody>(request, { maxBytes: VIDEO_COMPOSITION_REQUEST_MAX_BYTES });
    if (typeof body.content !== "string") throw new ValidationError("content must be a string");
    if (new TextEncoder().encode(body.content).byteLength > VIDEO_COMPOSITION_MAX_BYTES) {
      throw new WorkerError(
        `Composition content exceeds ${VIDEO_COMPOSITION_MAX_BYTES} bytes`,
        "PAYLOAD_TOO_LARGE",
        413,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.content);
    } catch {
      throw new ValidationError("content must contain valid JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ValidationError("content must contain a JSON object");
    }
    if (
      body.expected_version_id !== null &&
      (typeof body.expected_version_id !== "string" || !body.expected_version_id.trim())
    ) {
      throw new ValidationError("expected_version_id must be an explicit version string or null");
    }

    let written: Awaited<ReturnType<typeof writeCanonicalProjectWorkspaceFile>>;
    try {
      written = await writeFile(
        deps.pool,
        {
          teamId: context.projectTeamId,
          projectId: context.projectId,
          path: VIDEO_COMPOSITION_PATH,
          bytes: new TextEncoder().encode(body.content),
          mimeType: "application/json",
          expectedVersionId: body.expected_version_id,
          metadata: { source_kind: "video_studio_composition" },
        },
        deps.storage,
      );
    } catch (error) {
      if (error instanceof CanonicalProjectFileVersionConflictError) {
        throw new WorkerError("The video composition changed elsewhere", "VIDEO_COMPOSITION_VERSION_CONFLICT", 409);
      }
      throw error;
    }
    return jsonResponse({ file_id: written.fileId, version_id: written.versionId });
  });

  const postExport = withProjectAccess(
    projectIdFromPath(exportPattern),
    "edit",
  )(async (request, context) => {
    if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "video/mp4") {
      throw new ValidationError("Content-Type must be video/mp4");
    }
    const sourceReceipt = parseVideoExportSourceReceipt(request.headers.get(VIDEO_SOURCE_RECEIPT_HEADER));
    const bytes = await readBytesBounded(request, VIDEO_EXPORT_MAX_BYTES);
    if (bytes.byteLength === 0) throw new ValidationError("Rendered export is empty");
    let written: Awaited<ReturnType<typeof writeCanonicalProjectWorkspaceFile>>;
    try {
      written = await writeFile(
        deps.pool,
        {
          teamId: context.projectTeamId,
          projectId: context.projectId,
          path: VIDEO_EXPORT_PATH,
          expectedVersionId: sourceReceipt.expected_version_id,
          sourceReceipt,
          bytes,
          mimeType: "video/mp4",
          metadata: { source_kind: "video_studio_export" },
        },
        deps.storage,
      );
    } catch (error) {
      if (error instanceof CanonicalProjectFileVersionConflictError)
        throw new WorkerError(
          "The composition, media, or final export changed; render the current saved timeline again",
          "VIDEO_EXPORT_VERSION_CONFLICT",
          409,
        );
      throw error;
    }
    return jsonResponse({ file_id: written.fileId, path: written.path, version_id: written.versionId });
  });

  const postAsset = withProjectAccess(
    projectIdFromPath(assetPattern),
    "edit",
  )(async (request, context) => {
    const mimeType = request.headers.get("content-type")?.trim() ?? "";
    const normalizedMimeType = mimeType.toLowerCase();
    if (
      !normalizedMimeType.startsWith("video/") &&
      !normalizedMimeType.startsWith("image/") &&
      !normalizedMimeType.startsWith("audio/")
    ) {
      throw new ValidationError("Content-Type must be video/*, image/*, or audio/*");
    }
    const filename = `${randomUUID().slice(0, 8)}-${sanitizedAssetFilename(request)}`;
    if (Buffer.byteLength(filename, "utf8") > 255)
      throw new ValidationError("filename must fit within 255 UTF-8 bytes including its upload prefix");
    const bytes = await readBytesBounded(
      request,
      Math.min(VIDEO_ASSET_MAX_BYTES, maxWorkspaceFileBytes({ path: filename, mimeType: normalizedMimeType })),
    );
    if (bytes.byteLength === 0) throw new ValidationError("Uploaded asset is empty");
    const path = `${VIDEO_ASSET_UPLOADS_PATH}/${filename}`;
    const written = await writeFile(
      deps.pool,
      {
        teamId: context.projectTeamId,
        projectId: context.projectId,
        path,
        expectedVersionId: null,
        bytes,
        mimeType: normalizedMimeType,
        metadata: { source_kind: "video_studio_upload" },
      },
      deps.storage,
    );
    return jsonResponse({
      file_id: written.fileId,
      path: written.path,
      storage_path: written.storagePath,
      version_id: written.versionId,
    });
  });

  return { putComposition, postExport, postAsset };
}
