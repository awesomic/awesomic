/**
 * Adapts a v2 agent-session workspace to `GalleryPreflightSource`, so the
 * closure walker and freeze step can read a submitted showcase's files
 * without a second file-access implementation.
 *
 * Reuses `agentCwd.read(...)` — the exact same authorized, sandboxed,
 * symlink-safe file-read path the live `/agent/sessions/:id/files/<rel>`
 * route uses — called in-process.
 *
 * Two readers. By default it reads anonymously, so a file it can read is
 * exactly a file an anonymous visitor to the share link could already read
 * (the migration of older public showcases and admin direct-add). A Trends
 * submission instead reads as the chat's owner (`owner`), so the page never
 * has to be made public; that reader is confined to the submitted page and
 * the styles, media and scripts a shared page may carry
 * (`isPublicIndexAssetPath`), so a copy never holds more than a share link
 * of the page would have exposed.
 *
 * No new filesystem-traversal logic is added here — `agentCwd` owns that.
 */

import type { AuthContext } from "../api/middleware/auth.ts";
import type { createAgentCwdHandler } from "../api/routes/agent-cwd.ts";
import { SHARED_PAGES_WALK_MAX_BYTES, SHARED_PAGES_WALK_MAX_FILES } from "../api/routes/agent-cwd-page-shares.ts";
import { NotFoundError, ValidationError, WorkerError } from "../shared/index.ts";
import { isPublicIndexAssetPath } from "../shared/public-page-assets.ts";
import type { GalleryPreflightSource } from "./preflight.ts";

export type AgentCwd = ReturnType<typeof createAgentCwdHandler>;

const GALLERY_FREEZE_ANON_CONTEXT: AuthContext = {
  userId: "",
  email: "",
  name: "",
  userRole: "guest",
  sessionToken: "",
  teamId: null,
  teamName: null,
  teamRole: null,
};

async function readSessionFile(
  agentCwd: AgentCwd,
  sessionId: string,
  relPath: string,
  ctx: AuthContext,
): Promise<Response | null> {
  try {
    return await agentCwd.read(
      new Request(`http://gallery-publish.internal/${encodeURIComponent(relPath)}`),
      sessionId,
      relPath,
      ctx,
    );
  } catch (err) {
    // assertReadableFile throws (not a Response) for Forbidden/NotFound/Unauthorized
    // — a private or missing file is not a preflight crash, it's "not there".
    if (err instanceof WorkerError) return null;
    throw err;
  }
}

/** Read as the chat's owner, confined to one page and the assets a shared page may carry. */
interface SessionGalleryOwnerReader {
  ctx: AuthContext;
  entryPath: string;
}

export function createSessionGalleryPreflightSource(
  agentCwd: AgentCwd,
  sessionId: string,
  owner?: SessionGalleryOwnerReader,
): GalleryPreflightSource {
  const ctx = owner?.ctx ?? GALLERY_FREEZE_ANON_CONTEXT;
  const read = (relPath: string): Promise<Response | null> =>
    owner && relPath !== owner.entryPath && !isPublicIndexAssetPath(relPath)
      ? Promise.resolve(null)
      : readSessionFile(agentCwd, sessionId, relPath, ctx);
  return {
    async readText(relPath) {
      const response = await read(relPath);
      if (!response || response.status === 404) return null;
      if (!response.ok) throw new Error(`gallery freeze: unexpected status ${response.status} reading ${relPath}`);
      return response.text();
    },
    async exists(relPath) {
      const response = await read(relPath);
      if (!response) return false;
      await response.arrayBuffer().catch(() => undefined);
      return response.ok;
    },
    async readBytes(relPath) {
      const response = await read(relPath);
      if (!response || response.status === 404) return null;
      if (!response.ok) throw new Error(`gallery freeze: unexpected status ${response.status} reading ${relPath}`);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

/**
 * The same preflight source over the agent's running machine, for the Trends
 * tool's dry run on a sandboxed turn: a page written this turn reaches the host
 * copy only when the turn ends. `read` throws NotFoundError for a missing file.
 * Each read is a round trip to that machine, so a file is read once and the walk
 * stops at the shared-page limits (`SHARED_PAGES_WALK_MAX_*`) a share link has.
 */
export function createLiveWorkspaceGalleryPreflightSource(
  read: (relPath: string) => Promise<Uint8Array>,
): GalleryPreflightSource {
  const reads = new Map<string, Promise<Uint8Array | null>>();
  let bytes = 0;
  const readOrNull = (relPath: string): Promise<Uint8Array | null> => {
    const known = reads.get(relPath);
    if (known) return known;
    if (reads.size >= SHARED_PAGES_WALK_MAX_FILES) throw liveWalkTooLarge();
    const pending = (async () => {
      try {
        const content = await read(relPath);
        bytes += content.byteLength;
        if (bytes > SHARED_PAGES_WALK_MAX_BYTES) throw liveWalkTooLarge();
        return content;
      } catch (err) {
        if (err instanceof NotFoundError) return null;
        throw err;
      }
    })();
    reads.set(relPath, pending);
    return pending;
  };
  return {
    async readText(relPath) {
      const content = await readOrNull(relPath);
      return content ? new TextDecoder().decode(content) : null;
    },
    async exists(relPath) {
      return (await readOrNull(relPath)) !== null;
    },
    readBytes: readOrNull,
  };
}

function liveWalkTooLarge(): ValidationError {
  return new ValidationError(
    `the page loads more than ${SHARED_PAGES_WALK_MAX_FILES} files or ${SHARED_PAGES_WALK_MAX_BYTES / (1024 * 1024)} MB, more than a shared page can carry`,
  );
}
