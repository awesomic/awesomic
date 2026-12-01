/**
 * Keychain: keys a person saves once for one project (`project`), for themselves
 * (`user`) or for the whole team (`team`). Values are write-only — no response
 * ever carries one; a list shows names, a four-character tail and who saved it.
 *
 * Who may do what — anything else reads as missing (404):
 *   user    — only the person themselves, read and write.
 *   project — collaborators read; editors and team admins write.
 *   team    — any member of the caller's current team reads; team admins write.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { jsonResponse, readSensitiveJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  countSealedEntriesSharingPolicy,
  deleteKeychainEntry,
  getKeychainEntry,
  listKeychainEntries,
  upsertKeychainEntry,
} from "@/keychain/repository.ts";
import { isKeychainScopeType, type KeychainScopeType } from "@/keychain/resolve.ts";
import { canSeeTeammatesWork } from "@/projects/viewer-scope.ts";
import { revokeSealedForScope } from "@/queue/turn-sealed-policy.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { keychainNameProblem, keychainValueProblem, suggestKeychainRename } from "@/shared/keychain-name.ts";
import {
  isHeaderSafeValue,
  runtimeOwnedHostsFromEnv,
  SEALED_AUTHORIZATION_HEADER,
  validateSealedHeader,
  validateSealedHost,
} from "@/shared/keychain-sealed.ts";
import { createLogger } from "@/shared/logger.ts";
import { isTeamAdmin, requireProjectEditorOrAdmin, requireProjectReader } from "./mcp-installation-ops.ts";

const log = createLogger("keychain-routes");

/** Sealed entries one project VM's firewall policy may carry, project and team rows together. */
export const KEYCHAIN_SEALED_LIMIT = 20;
const DESCRIPTION_MAX_LENGTH = 500;
const BODY_MAX_BYTES = 16 * 1024;

/** The 400 codes the client branches on; the message is shown as written. */
export const KEYCHAIN_ERROR_MESSAGES = {
  invalid_name: "Use capital letters, digits and underscores, starting with a letter (64 at most).",
  reserved_name: "That name is reserved by the runtime.",
  engine_reserved_name: "This name is used by the agent's engine and would be overridden.",
  value_too_short: "A key must be at least 12 characters.",
  value_too_long: "A key can be at most 8 KB, and a username 256 characters.",
  sealed_requires_shared_scope: "Only project and team keys can be used without the agent seeing them.",
  invalid_sealed_host: "Enter the API host only, like api.stripe.com.",
  invalid_sealed_header: "That header can't carry a key.",
  sealed_limit_reached: `A project can use at most ${KEYCHAIN_SEALED_LIMIT} keys the agent can't see.`,
} as const;
export type KeychainErrorCode = keyof typeof KEYCHAIN_ERROR_MESSAGES;

/** The `invalid_name` message for a name valid as a personal key but missing a shared key's suffix. */
export const SHARED_KEYCHAIN_NAME_MESSAGE =
  "Shared keys must end in _KEY, _TOKEN, _SECRET, _PASSWORD, _USERNAME, _PAT, _DSN, _URL or _ID.";

function keychainError(
  code: KeychainErrorCode,
  extra: Record<string, string> = {},
  message: string = KEYCHAIN_ERROR_MESSAGES[code],
): Response {
  return jsonResponse({ error: "KeychainValidationError", code, message, statusCode: 400, ...extra }, 400);
}

function notFound(): never {
  throw new NotFoundError("keychain", "not_found");
}

/** The last `count` path segments; the router has already matched their shape. */
function trailingSegments(req: Request, count: number): string[] {
  return new URL(req.url).pathname.replace(/\/+$/, "").split("/").slice(-count);
}

/**
 * Throws 404 unless the caller may read (or write) the scope. Returns the team a
 * written entry belongs to: the caller's current team, which for a project is
 * the project's team (the project checks only admit projects in that team).
 */
async function authorizeScope(
  pool: PgPool,
  ctx: AuthContext,
  scopeType: KeychainScopeType,
  scopeId: string,
  mode: "read" | "write",
): Promise<string> {
  if (!ctx.teamId) notFound();
  switch (scopeType) {
    case "user":
      if (scopeId !== ctx.userId) notFound();
      break;
    case "project":
      await (mode === "read" ? requireProjectReader : requireProjectEditorOrAdmin)(pool, scopeId, ctx);
      break;
    case "team":
      if (scopeId !== ctx.teamId || (mode === "write" && !isTeamAdmin(ctx))) notFound();
      // Team keys are the team's shared work: a member whose group sees only
      // their own work neither reads them nor gets them in their projects.
      if (!(await canSeeTeammatesWork(pool, scopeId, ctx))) notFound();
      break;
  }
  return ctx.teamId;
}

interface PutBody {
  value?: unknown;
  description?: unknown;
  sealed?: unknown;
  sealed_host?: unknown;
  sealed_header?: unknown;
}

function parseDescription(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new ValidationError("description must be a string", { description: "string" });
  const description = raw.trim();
  if (description.length > DESCRIPTION_MAX_LENGTH) {
    throw new ValidationError(`description can be at most ${DESCRIPTION_MAX_LENGTH} characters`, {
      description: "too_long",
    });
  }
  return description || null;
}

export function createKeychainHandlers(deps: { pool: PgPool; runtimeHosts?: readonly string[] }) {
  const { pool } = deps;
  const runtimeHosts = deps.runtimeHosts ?? runtimeOwnedHostsFromEnv(process.env);

  async function list(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const scopeType = url.searchParams.get("scope_type");
    const scopeId = url.searchParams.get("scope_id") ?? "";
    if (!isKeychainScopeType(scopeType) || !isValidUUID(scopeId)) {
      throw new ValidationError("scope_type and scope_id are required", { scope_type: "required", scope_id: "uuid" });
    }
    if (scopeType === "team" && scopeId === ctx.teamId && !(await canSeeTeammatesWork(pool, scopeId, ctx))) {
      return jsonResponse({ entries: [] });
    }
    await authorizeScope(pool, ctx, scopeType, scopeId, "read");
    return jsonResponse({ entries: await listKeychainEntries(pool, scopeType, scopeId) });
  }

  async function put(req: Request, ctx: AuthContext): Promise<Response> {
    const [scopeType, scopeId = "", name = ""] = trailingSegments(req, 3);
    if (!isKeychainScopeType(scopeType) || !isValidUUID(scopeId)) notFound();
    const teamId = await authorizeScope(pool, ctx, scopeType, scopeId, "write");

    const nameProblem = keychainNameProblem(name, scopeType);
    if (nameProblem === "engine_reserved_name") {
      return keychainError(nameProblem, { suggested_name: suggestKeychainRename(name) });
    }
    if (nameProblem === "invalid_name" && keychainNameProblem(name, "user") === null) {
      return keychainError(nameProblem, {}, SHARED_KEYCHAIN_NAME_MESSAGE);
    }
    if (nameProblem) return keychainError(nameProblem);

    const body = await readSensitiveJsonBody<PutBody>(req, { maxBytes: BODY_MAX_BYTES });
    if (typeof body.value !== "string") throw new ValidationError("value must be a string", { value: "string" });
    const value = body.value;
    const valueProblem = keychainValueProblem(name, value);
    if (valueProblem === "invalid_value") {
      throw new ValidationError("The key contains a character it cannot carry", { value: "invalid" });
    }
    if (valueProblem) return keychainError(valueProblem);
    const description = parseDescription(body.description);
    if (body.sealed !== undefined && typeof body.sealed !== "boolean") {
      throw new ValidationError("sealed must be a boolean", { sealed: "boolean" });
    }
    const sealed = body.sealed === true;

    let sealedHost: string | null = null;
    let sealedHeader: string | null = null;
    if (sealed) {
      if (scopeType === "user") return keychainError("sealed_requires_shared_scope");
      const host = validateSealedHost(body.sealed_host, runtimeHosts);
      if (!host.ok) return keychainError("invalid_sealed_host");
      const header = validateSealedHeader(body.sealed_header ?? SEALED_AUTHORIZATION_HEADER);
      if (!header.ok) return keychainError("invalid_sealed_header");
      if (!isHeaderSafeValue(value)) {
        throw new ValidationError("A key the agent can't see must fit in one header line", { value: "invalid" });
      }
      sealedHost = host.host;
      sealedHeader = header.header;
    } else if ((body.sealed_host ?? null) !== null || (body.sealed_header ?? null) !== null) {
      throw new ValidationError("sealed_host and sealed_header need sealed: true", { sealed: "required" });
    }

    let replacedSealed = false;
    let saved: Awaited<ReturnType<typeof getKeychainEntry>> = null;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (sealed) {
        // One writer per team at a time, so two saves cannot both take the last sealed slot.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`keychain-sealed:${teamId}`]);
        const sharing = await countSealedEntriesSharingPolicy(client, {
          teamId,
          scopeType: scopeType as "project" | "team",
          scopeId,
          name,
        });
        if (sharing + 1 > KEYCHAIN_SEALED_LIMIT) {
          await client.query("ROLLBACK");
          return keychainError("sealed_limit_reached");
        }
      }
      const wasSealed = await client.query<{ sealed: boolean }>(
        "SELECT sealed FROM keychain_entries WHERE scope_type = $1 AND scope_id = $2 AND name = $3",
        [scopeType, scopeId, name],
      );
      const id = await upsertKeychainEntry(client, {
        teamId,
        scopeType,
        scopeId,
        name,
        value,
        description,
        sealed,
        sealedHost,
        sealedHeader,
        updatedBy: ctx.userId,
      });
      const entry = await getKeychainEntry(client, id);
      await client.query("COMMIT");
      replacedSealed = scopeType !== "user" && wasSealed.rows[0]?.sealed === true;
      saved = entry;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    // A replaced sealed key stops signing on a running project VM now, not at its next turn.
    if (replacedSealed) await revokeSealedForScope(pool, { scopeType: scopeType as "project" | "team", scopeId }, log);
    return jsonResponse({ entry: saved });
  }

  async function remove(req: Request, ctx: AuthContext): Promise<Response> {
    const [id = ""] = trailingSegments(req, 1);
    if (!isValidUUID(id)) notFound();
    const entry = await getKeychainEntry(pool, id);
    if (!entry) notFound();
    await authorizeScope(pool, ctx, entry.scope_type, entry.scope_id, "write");
    if (!(await deleteKeychainEntry(pool, id))) notFound();
    if (entry.sealed && entry.scope_type !== "user") {
      await revokeSealedForScope(pool, { scopeType: entry.scope_type, scopeId: entry.scope_id }, log);
    }
    return new Response(null, { status: 204 });
  }

  return { list, put, remove };
}

/** The keychain route family; `server.ts` mounts it ahead of the central registry. */
export function buildKeychainRouteEntries(pool: PgPool): RouteEntry<AuthContext>[] {
  const handlers = createKeychainHandlers({ pool });
  const { withAuth } = createAuthMiddleware(pool);
  return [
    {
      id: "keychain.list",
      method: "GET",
      path: "/keychain",
      access: "auth",
      handler: withErrorHandler(withAuth(handlers.list)),
    },
    {
      id: "keychain.put",
      method: "PUT",
      path: "/keychain/:scopeType(segment)/:scopeId(uuid)/:name(segment)",
      access: "auth",
      handler: withErrorHandler(withAuth(handlers.put)),
    },
    {
      id: "keychain.delete",
      method: "DELETE",
      path: "/keychain/:id(uuid)",
      access: "auth",
      handler: withErrorHandler(withAuth(handlers.remove)),
    },
  ];
}
