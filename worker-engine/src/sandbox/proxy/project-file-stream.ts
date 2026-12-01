// Read-only broker action on the sandbox file proxy (L3 item 6): streams one
// stored file into the project VM so the worker never buffers a large upload.
// The VM sends a short-lived token minted by the worker for exactly one project,
// file and storage object; it never sees storage credentials or other keys.

import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import type { IdentifyBrokerRequest } from "./broker-request-log.ts";
import { type ProxyRateLimiter, proxyRateLimiter, proxyRateLimitKey } from "./rate-limit.ts";
import {
  isSandboxTokenRevoked,
  issueSandboxToken,
  SANDBOX_TOKEN_AUDIENCE_PROJECT_FILE_STREAM,
  validateSandboxTokenWithScope,
} from "./tokens.ts";

export const PROJECT_FILE_STREAM_ACTION = "stream_file_version";
export const PROJECT_FILE_STREAM_TOKEN_TTL_MS = 5 * 60 * 1000;

export interface ProjectFileStreamScope {
  projectId: string;
  fileId: string;
  storageKey: string;
  sizeBytes: number;
}

/** The token's subject: the project's one VM (one VM per project). */
function streamSubject(projectId: string): string {
  return `project-vm:${projectId}`;
}

export function issueProjectFileStreamToken(scope: ProjectFileStreamScope): string {
  return issueSandboxToken(
    streamSubject(scope.projectId),
    JSON.stringify(scope),
    SANDBOX_TOKEN_AUDIENCE_PROJECT_FILE_STREAM,
    "",
    0,
    "",
    PROJECT_FILE_STREAM_TOKEN_TTL_MS,
  );
}

function parseScope(raw: string): ProjectFileStreamScope | null {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof value.projectId !== "string" ||
      typeof value.fileId !== "string" ||
      typeof value.storageKey !== "string" ||
      value.storageKey.length === 0 ||
      typeof value.sizeBytes !== "number" ||
      !Number.isSafeInteger(value.sizeBytes) ||
      value.sizeBytes < 0
    ) {
      return null;
    }
    return {
      projectId: value.projectId,
      fileId: value.fileId,
      storageKey: value.storageKey,
      sizeBytes: value.sizeBytes,
    };
  } catch {
    return null;
  }
}

function deny(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } });
}

export async function handleProjectFileStream(
  token: string | null,
  deps: {
    pool: Pick<PgPool, "query">;
    storage?: StorageDriver;
    rateLimiter?: ProxyRateLimiter;
    identifyRequest?: IdentifyBrokerRequest;
  },
): Promise<Response> {
  if (!token) return deny(401, "missing token");
  const validated = validateSandboxTokenWithScope(token, SANDBOX_TOKEN_AUDIENCE_PROJECT_FILE_STREAM);
  const scope = validated ? parseScope(validated.runScope) : null;
  if (!validated || !scope || validated.sandboxName !== streamSubject(scope.projectId)) {
    return deny(401, "invalid token");
  }
  // The same bounds as every other broker action: a token revoked on another
  // worker is refused, and one project VM cannot hammer storage.
  if (await isSandboxTokenRevoked(token)) return deny(401, "token revoked");
  // A file-stream token is scoped to one project file, not to a session or turn.
  deps.identifyRequest?.({ action: PROJECT_FILE_STREAM_ACTION, sandbox: validated.sandboxName });
  const decision = await (deps.rateLimiter ?? proxyRateLimiter).check(proxyRateLimitKey(validated.sandboxName, null));
  if (!decision.allowed) {
    return new Response(JSON.stringify({ error: "rate limit exceeded" }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": String(Math.ceil(decision.retryAfterMs / 1000)) },
    });
  }
  // A version key names its project and file; an upload candidate or an older
  // key is accepted only for a Files row of this project.
  const keyed = scope.storageKey.includes(`/projects/${scope.projectId}/files/${scope.fileId}/`);
  // A direct-message file is never a sandbox's to read, whatever its key looks like.
  const owned = keyed
    ? (
        await deps.pool.query(`SELECT 1 FROM project_files WHERE id = $1 AND private_chat_id IS NOT NULL`, [
          scope.fileId,
        ])
      ).rows.length === 0
    : (
        await deps.pool.query(
          `SELECT 1 FROM project_files WHERE id = $1 AND project_id = $2 AND private_chat_id IS NULL`,
          [scope.fileId, scope.projectId],
        )
      ).rows.length > 0;
  if (!owned) return deny(404, "file not found");
  const storage = deps.storage ?? getStorageDriver();
  const head = await storage.head(scope.storageKey);
  if (!head || head.size !== scope.sizeBytes) return deny(409, "stored size mismatch");
  // Piped straight through: the worker holds one chunk at a time, never the file.
  return new Response(await storage.getStream(scope.storageKey), {
    status: 200,
    headers: { "Content-Type": "application/octet-stream", "Content-Length": String(scope.sizeBytes) },
  });
}
