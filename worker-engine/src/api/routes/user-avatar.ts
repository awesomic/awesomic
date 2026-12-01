// User avatar routes — POST/DELETE /auth/me/avatar (auth) + GET /users/:user_id/avatar (public).
// Body is the raw WebP blob (not multipart); client resizes via resize-image.ts.

import type { AuthContext } from "@/api/middleware/auth.ts";
import { buildUserPayload, USER_PAYLOAD_SQL_COLUMNS } from "@/api/routes/user-payload.ts";
import { jsonResponse } from "@/api/utils.ts";
import { accountWriteEligibleUserSql } from "@/db/account-write-eligibility.ts";
import type { PgPool } from "@/db/pool.ts";
import { canSendTalentTasks } from "@/marketplace/brief-seat.ts";
import { NotFoundError, UnauthorizedError, ValidationError } from "@/shared/index.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { buildUserAvatarKey } from "@/storage/keys.ts";

// Only WebP — client always converts to it and the GET handler hardcodes the
// content-type. Accepting other formats here would mean serving a mismatched
// MIME on read (driver `head()` doesn't roundtrip content-type for the local
// disk backend).
const ALLOWED_CONTENT_TYPE = "image/webp";
const MAX_AVATAR_BYTES = 1_000_000;
const UUID_REGEX = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

type AvatarStorage = Pick<StorageDriver, "put" | "delete" | "head" | "getStream">;

export function createUserAvatarHandlers(pool: PgPool, storage: AvatarStorage = getStorageDriver()) {
  async function handleUploadAvatar(req: Request, ctx: AuthContext): Promise<Response> {
    const contentType = req.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (contentType !== ALLOWED_CONTENT_TYPE) {
      throw new ValidationError(`Avatar must be ${ALLOWED_CONTENT_TYPE}`, {
        contentType: "unsupported media type",
      });
    }

    const declaredLength = Number(req.headers.get("Content-Length") ?? 0);
    if (declaredLength > MAX_AVATAR_BYTES) {
      return jsonResponse({ error: "payload_too_large", maxBytes: MAX_AVATAR_BYTES }, 413);
    }

    if (!req.body) {
      throw new ValidationError("Request body required");
    }

    const driver = storage;
    const key = buildUserAvatarKey(ctx.userId);

    try {
      await driver.put(key, req.body, { contentType, sizeBytes: MAX_AVATAR_BYTES });
    } catch (err) {
      if (err instanceof Error && /exceeds declared size_bytes/.test(err.message)) {
        return jsonResponse({ error: "payload_too_large", maxBytes: MAX_AVATAR_BYTES }, 413);
      }
      throw err;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const active = await client.query(accountWriteEligibleUserSql("$1", "update"), [ctx.userId]);
      if (!active.rows[0]) throw new UnauthorizedError("User not found");
      const avatarUrl = `/api/users/${ctx.userId}/avatar?v=${Date.now()}`;
      const result = await client.query<{
        id: string;
        email: string;
        name: string;
        role: string;
        avatar_url: string | null;
        profile_public: boolean;
        agent_model_toggles: unknown;
      }>(
        `UPDATE users SET avatar_url = $1 WHERE id = $2 AND disabled = FALSE
       RETURNING ${USER_PAYLOAD_SQL_COLUMNS}`,
        [avatarUrl, ctx.userId],
      );
      const user = result.rows[0];
      if (!user) throw new UnauthorizedError("User not found");
      await client.query("COMMIT");

      return jsonResponse({
        user: buildUserPayload(user, {
          teamId: ctx.teamId,
          teamName: ctx.teamName,
          teamRole: ctx.teamRole,
          // The client replaces its whole user on an avatar change, so the seat flag travels too.
          canSendTalentTasks: await canSendTalentTasks(pool, ctx.userId, ctx.teamId),
        }),
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (err instanceof UnauthorizedError) {
        try {
          await driver.delete(key);
        } catch (cleanupError) {
          throw new AggregateError([err, cleanupError], "rejected avatar upload cleanup failed");
        }
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async function handleDeleteAvatar(_req: Request, ctx: AuthContext): Promise<Response> {
    // Clear DB pointer FIRST. If storage delete throws after, the orphan blob
    // is harmless (next upload overwrites the same key) — but the inverse
    // ordering would leave `avatar_url` pointing at deleted bytes → broken
    // images in the UI until the user retries.
    const result = await pool.query<{
      id: string;
      email: string;
      name: string;
      role: string;
      avatar_url: string | null;
      profile_public: boolean;
      agent_model_toggles: unknown;
    }>(
      `UPDATE users SET avatar_url = NULL WHERE id = $1
       RETURNING ${USER_PAYLOAD_SQL_COLUMNS}`,
      [ctx.userId],
    );
    const user = result.rows[0];
    if (!user) throw new UnauthorizedError("User not found");

    const driver = storage;
    const key = buildUserAvatarKey(ctx.userId);
    await driver.delete(key);

    return jsonResponse({
      user: buildUserPayload(user, {
        teamId: ctx.teamId,
        teamName: ctx.teamName,
        teamRole: ctx.teamRole,
        canSendTalentTasks: await canSendTalentTasks(pool, ctx.userId, ctx.teamId),
      }),
    });
  }

  async function handleGetAvatar(req: Request): Promise<Response> {
    const url = new URL(req.url);
    // path: /users/:user_id/avatar
    const match = url.pathname.match(/^\/users\/([^/]+)\/avatar$/);
    const userId = match?.[1];
    if (!userId || !UUID_REGEX.test(userId)) {
      throw new ValidationError("Invalid user id");
    }

    const driver = storage;
    const key = buildUserAvatarKey(userId);
    const head = await driver.head(key);
    if (!head) throw new NotFoundError("avatar", userId);

    const stream = await driver.getStream(key);
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "image/webp",
        "Content-Length": String(head.size),
        // Keep the public cache short: account deletion removes the canonical
        // key, so a day-long cache would keep the deleted avatar visible.
        "Cache-Control": "public, max-age=300, must-revalidate",
      },
    });
  }

  return { handleUploadAvatar, handleDeleteAvatar, handleGetAvatar };
}
