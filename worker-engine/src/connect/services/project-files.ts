import { z } from "zod/v4";
import {
  isWorkspacePlatformPath,
  WORKSPACE_PLATFORM_FILES,
  WORKSPACE_PROVIDER_SKILL_ROOTS,
} from "@/agent/workspace-platform-files.ts";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import {
  CONNECT_FILE_MAX_BYTES,
  CONNECT_FILE_MAX_CHARS,
  CONNECT_PAGE_DEFAULT,
  CONNECT_PAGE_MAX,
  type ConnectPage,
  type ListProjectFilesInput,
  type ReadProjectFileInput,
} from "../contracts.ts";
import type { ConnectCursor } from "../cursor.ts";
import {
  connectFileKind,
  type ProjectFileDto,
  type ProjectFileRow,
  projectFileDto,
  UNTRUSTED_CONTENT_PREAMBLE,
} from "../dto.ts";
import { ConnectError, connectNotFound } from "../errors.ts";
import type { ExternalPrincipal } from "../principal.ts";
import { scrubConnectTokenWindow } from "../scrub.ts";
import { authorizeExternalProject } from "./projects.ts";

type StoredProjectFileRow = ProjectFileRow & {
  storage_path: string | null;
  external_url: string | null;
  cursor_updated_at: string;
};

const filePositionSchema = z.object({ updated_at: z.string().datetime(), id: z.string().uuid() }).strict();
const CONNECT_TEXT_FILE_MAX_BYTES = 5 * 1024 * 1024;
const CONNECT_TOKEN_CONTEXT_CHARS = 64;

export function connectVisibleProjectPathSql(pathExpression: string): string {
  const exact = [".studio", ...WORKSPACE_PLATFORM_FILES].map(sqlString).join(", ");
  const roots = [".studio", ...WORKSPACE_PROVIDER_SKILL_ROOTS];
  return `${pathExpression} NOT IN (${exact}) AND ${roots
    .map((root) => `${pathExpression} NOT LIKE ${sqlString(`${root}/%`)}`)
    .join(" AND ")}`;
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

const FILE_ROWS_CTE = `WITH RECURSIVE folder_paths AS (
  SELECT id, parent_folder_id, name::text AS path
    FROM project_folders
   WHERE project_id = $1 AND parent_folder_id IS NULL AND deleted_at IS NULL
  UNION ALL
  SELECT child.id, child.parent_folder_id, (parent.path || '/' || child.name)::text
    FROM project_folders child
    JOIN folder_paths parent ON parent.id = child.parent_folder_id
   WHERE child.project_id = $1 AND child.deleted_at IS NULL
), file_rows AS (
  SELECT pf.id::text,
         pf.project_id::text,
         pf.kind AS persisted_kind,
         pf.name,
         CASE WHEN folders.path IS NULL THEN pf.name ELSE folders.path || '/' || pf.name END AS path,
         folders.path AS folder_path,
         pf.mime_type,
         pf.size_bytes,
         pf.storage_path,
         pf.external_url,
         pf.updated_at,
         to_char(pf.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at
    FROM project_files pf
    LEFT JOIN folder_paths folders ON folders.id = pf.parent_folder_id
   WHERE pf.project_id = $1 AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
)`;

export class ProjectFilesService {
  private readonly storage: StorageDriver;

  constructor(
    private readonly pool: PgPool,
    private readonly cursors: ConnectCursor,
    storage?: StorageDriver,
  ) {
    this.storage = storage ?? getStorageDriver();
  }

  async listProjectFiles(
    principal: ExternalPrincipal,
    input: ListProjectFilesInput,
  ): Promise<ConnectPage<ProjectFileDto>> {
    await authorizeExternalProject(this.pool, principal, input.project_id);
    const limit = Math.min(input.limit ?? CONNECT_PAGE_DEFAULT, CONNECT_PAGE_MAX);
    const folder = input.folder ? normalizeFolder(input.folder) : null;
    const folderPrefix = folder ? `${escapeLike(folder)}/%` : null;
    const filters = { folder, kind: input.kind ?? null, query: input.query ?? null };
    const position = input.cursor
      ? this.cursors.decode(
          input.cursor,
          { principal, tool: "list_project_files", resource: input.project_id, filters },
          filePositionSchema,
        )
      : undefined;
    const query = input.query ? `%${escapeLike(input.query.toLowerCase())}%` : null;
    const result = await this.pool.query<StoredProjectFileRow>(
      `${FILE_ROWS_CTE}
       SELECT * FROM file_rows
        WHERE ${connectVisibleProjectPathSql("path")}
          AND ($2::text IS NULL OR folder_path = $2 OR folder_path LIKE $3 ESCAPE '\\')
          AND ($4::text IS NULL OR lower(name) LIKE $4 ESCAPE '\\' OR lower(path) LIKE $4 ESCAPE '\\')
          AND ($5::text IS NULL OR ${externalKindSql()} = $5)
          AND ($6::timestamptz IS NULL OR (updated_at, id::uuid) < ($6::timestamptz, $7::uuid))
        ORDER BY updated_at DESC, id DESC
        LIMIT $8`,
      [
        input.project_id,
        folder,
        folderPrefix,
        query,
        input.kind ?? null,
        position?.updated_at ?? null,
        position?.id ?? null,
        limit + 1,
      ],
    );
    const hasMore = result.rows.length > limit;
    const retained = result.rows.slice(0, limit);
    const tail = retained.at(-1);
    return {
      items: retained.map(projectFileDto),
      has_more: hasMore,
      next_cursor:
        hasMore && tail
          ? this.cursors.encode({
              principal,
              tool: "list_project_files",
              resource: input.project_id,
              filters,
              position: { updated_at: tail.cursor_updated_at, id: tail.id },
            })
          : null,
    };
  }

  async readProjectFile(principal: ExternalPrincipal, input: ReadProjectFileInput) {
    await authorizeExternalProject(this.pool, principal, input.project_id);
    const row = await this.loadFile(input.project_id, input.file_id);
    if (!row.storage_path || isWorkspacePlatformPath(row.path)) throw connectNotFound();
    const head = await this.storage.head(row.storage_path);
    if (!head) throw connectNotFound();
    if (input.file_version && input.file_version !== head.etag) {
      throw new ConnectError("file_version_conflict", "File changed; restart reading from offset 0.");
    }

    const file = projectFileDto(row);
    const offset = input.offset ?? 0;
    const limit = Math.min(input.limit ?? CONNECT_FILE_MAX_CHARS, CONNECT_FILE_MAX_CHARS);
    const textFile = isTextFile(row, head.contentType);

    if (textFile && input.encoding === "base64") {
      throw new ConnectError("content_too_large", "Text files must be read as text so credentials can be scrubbed.");
    }
    if (textFile && head.size > CONNECT_TEXT_FILE_MAX_BYTES) {
      throw new ConnectError("content_too_large", "Text file is larger than the 5 MB read limit.");
    }
    if (offset > 0 && offset >= head.size) {
      throw new ConnectError("content_too_large", "Offset is outside the file; restart reading from offset 0.");
    }

    if (!textFile && input.encoding !== "base64") {
      return {
        file,
        encoding: "binary" as const,
        content: null,
        untrusted: true as const,
        preamble: UNTRUSTED_CONTENT_PREAMBLE,
        offset,
        next_offset: null,
        truncated: false,
        eof: true,
        file_version: head.etag,
      };
    }

    if (input.encoding === "base64") {
      if (head.size > CONNECT_FILE_MAX_BYTES) {
        throw new ConnectError("content_too_large", "Binary file is larger than the 256 KB base64 read limit.");
      }
      const bytes = new Uint8Array(await new Response(await this.storage.getStream(row.storage_path)).arrayBuffer());
      const encoded = Buffer.from(bytes).toString("base64");
      if (offset > 0 && offset >= encoded.length) {
        throw new ConnectError("content_too_large", "Offset is outside the file; restart reading from offset 0.");
      }
      const content = encoded.slice(offset, offset + limit);
      const nextOffset = offset + content.length;
      return {
        file,
        encoding: "base64" as const,
        content,
        untrusted: true as const,
        preamble: UNTRUSTED_CONTENT_PREAMBLE,
        offset,
        next_offset: nextOffset,
        truncated: nextOffset < encoded.length,
        eof: nextOffset >= encoded.length,
        file_version: head.etag,
      };
    }

    const contextStart = Math.max(0, offset - CONNECT_TOKEN_CONTEXT_CHARS);
    const requestedStart = offset - contextStart;
    const window = await readCharacterWindow(
      await this.storage.getStream(row.storage_path),
      contextStart,
      requestedStart + limit + CONNECT_TOKEN_CONTEXT_CHARS,
    );
    if (offset > 0 && window.totalCharacters <= requestedStart) {
      throw new ConnectError("content_too_large", "Offset is outside the file; restart reading from offset 0.");
    }
    const requestedLength = Math.min(limit, Math.max(0, window.totalCharacters - requestedStart));
    const nextOffset = offset + requestedLength;
    const eof = window.eof && requestedStart + requestedLength >= window.totalCharacters;
    return {
      file,
      encoding: "text" as const,
      content: scrubConnectTokenWindow(window.content, requestedStart, requestedLength),
      untrusted: true as const,
      preamble: UNTRUSTED_CONTENT_PREAMBLE,
      offset,
      next_offset: nextOffset,
      truncated: !eof,
      eof,
      file_version: head.etag,
    };
  }

  private async loadFile(projectId: string, fileId: string): Promise<StoredProjectFileRow> {
    const result = await this.pool.query<StoredProjectFileRow>(
      `${FILE_ROWS_CTE}
       SELECT * FROM file_rows
        WHERE id = $2 AND ${connectVisibleProjectPathSql("path")}`,
      [projectId, fileId],
    );
    const row = result.rows[0];
    if (!row) throw connectNotFound();
    return row;
  }
}

async function readCharacterWindow(
  stream: ReadableStream<Uint8Array>,
  offset: number,
  limit: number,
): Promise<{ content: string; totalCharacters: number; eof: boolean }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const needed = offset + limit + 1;
  const retained: string[] = [];
  let characterCount = 0;
  let ended = false;
  try {
    while (characterCount < needed) {
      const chunk = await reader.read();
      if (chunk.done) {
        ended = true;
        retainDecoded(decoder.decode());
        break;
      }
      retainDecoded(decoder.decode(chunk.value, { stream: true }));
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return {
    content: retained.join(""),
    totalCharacters: characterCount - offset,
    eof: ended,
  };

  function retainDecoded(decoded: string): void {
    for (const character of decoded) {
      if (characterCount >= offset && characterCount < offset + limit) retained.push(character);
      characterCount += 1;
      if (characterCount >= needed) break;
    }
  }
}

function normalizeFolder(value: string): string {
  return value.replace(/^\/+|\/+$/g, "");
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function isTextFile(row: StoredProjectFileRow, storageContentType: string): boolean {
  const kind = connectFileKind(row);
  const contentType = (row.mime_type ?? storageContentType).toLowerCase();
  return kind === "html" || kind === "code" || contentType.startsWith("text/");
}

function externalKindSql(): string {
  return `CASE
    WHEN lower(COALESCE(mime_type, '')) = 'text/html' OR lower(name) ~ '\\.(html?|HTML?)$' THEN 'html'
    WHEN lower(COALESCE(mime_type, '')) LIKE 'image/%' THEN 'image'
    WHEN lower(COALESCE(mime_type, '')) LIKE 'video/%' OR persisted_kind = 'video' THEN 'video'
    WHEN lower(COALESCE(mime_type, '')) = 'application/pdf'
      OR lower(COALESCE(mime_type, '')) LIKE '%word%'
      OR lower(COALESCE(mime_type, '')) LIKE '%presentation%'
      OR lower(COALESCE(mime_type, '')) LIKE '%spreadsheet%'
      OR lower(name) ~ '\\.(pdf|docx?|pptx?|xlsx?)$' THEN 'document'
    WHEN lower(COALESCE(mime_type, '')) LIKE 'text/%'
      OR lower(COALESCE(mime_type, '')) LIKE '%json%'
      OR lower(COALESCE(mime_type, '')) LIKE '%javascript%'
      OR lower(COALESCE(mime_type, '')) LIKE '%xml%'
      OR lower(name) ~ '\\.(css|jsx?|json|md|py|rb|rs|sh|sql|tsx?|toml|ya?ml)$' THEN 'code'
    ELSE 'other'
  END`;
}
