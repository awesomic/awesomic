/**
 * Model access: can this person run a model right now, and (for a platform admin)
 * which models, which server keys and which personal plans power this Studio.
 *
 * - `GET /model-access` (signed in): `{ status, can_manage }`, plus `models`, `keys`
 *   and `subscriptions` for a real platform admin.
 * - `PUT /model-access/keys/:provider` `{ key }` (real platform admin): checks the key
 *   with one call to the provider's fixed host, stores it encrypted, and answers the
 *   key row. Never echoes or logs the key.
 * - `DELETE /model-access/keys/:provider` (real platform admin): removes the stored
 *   key and answers the row as it now stands (an env key may still configure it).
 *
 * `models[].runnable` is decided by `admitTaskTurnRoute`, the same admission every
 * turn-entry door runs, for the calling person: team allowlists, their personal
 * Claude/Codex plan, managed Codex, Cursor routing and Studio's keys all agree with
 * what a Send would do.
 */

import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import { RouteUnavailableError } from "@/agent/model-capabilities/revalidate.ts";
import { admitTaskTurnRoute } from "@/api/lib/agent-turn-admission.ts";
import { requireRealAdmin } from "@/auth/require-real-admin.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  deleteInstanceProviderKey,
  type InstanceProviderKeyRow,
  maskedKeyTail,
  readInstanceProviderKeyRows,
  upsertInstanceProviderKey,
} from "@/integrations/instance-provider-keys.ts";
import { type ProviderKeyCheck, validateProviderKey } from "@/integrations/provider-key-validation.ts";
import {
  type ProviderSubscriptionFlags,
  providerSubscriptionFlags,
} from "@/integrations/provider-subscription-contract.ts";
import { isUuid } from "@/modules/projects/index.ts";
import { loadProjectAccessRoles } from "@/projects/collaboration.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import {
  isServerKeyProvider,
  SERVER_KEY_PROVIDERS,
  type ServerKeyProvider,
  type ServerKeySource,
  serverProviderKey,
  serverProviderKeySource,
  setStoredServerProviderKey,
} from "@/shared/server-provider-keys.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import type { AuthContext } from "../middleware/auth.ts";
import { createAuthMiddleware } from "../middleware/auth.ts";
import { withErrorHandler } from "../middleware/error-handler.ts";
import type { RouteEntry } from "../route-registry.ts";
import { jsonResponse, readSensitiveJsonBody } from "../utils.ts";

const log = createLogger("model-access");

export const MODEL_ACCESS_PATH = "/model-access";
export const MODEL_ACCESS_KEY_PATH = "/model-access/keys/:provider(segment)";

export const ModelAccessErrorCode = {
  /** The provider refused the key (401/403). */
  KeyInvalid: "MODEL_KEY_INVALID",
  /** Empty, too long, contains whitespace, or not this provider's prefix. */
  KeyFormat: "MODEL_KEY_FORMAT",
  /** The provider could not be reached or gave no verdict (network, timeout, 5xx). */
  KeyCheckUnavailable: "MODEL_KEY_CHECK_UNAVAILABLE",
  /** Several workers run: a stored key would change on one of them only, so keys go in env there. */
  KeysNeedEnv: "MODEL_KEYS_NEED_ENV",
} as const;

const PROVIDER_LABEL: Readonly<Record<ServerKeyProvider, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
};

export interface ModelAccessKeyRow {
  provider: ServerKeyProvider;
  configured: boolean;
  source: ServerKeySource | null;
  masked_tail: string | null;
  updated_at: string | null;
}

export interface ModelAccessModel {
  id: string;
  provider: AgentProviderId;
  runnable: boolean;
}

export interface ModelAccessResponse {
  status: "ready" | "none";
  can_manage: boolean;
  models?: ModelAccessModel[];
  keys?: ModelAccessKeyRow[];
  subscriptions?: { claude: boolean; codex: boolean };
}

/** The models a person can pick for a new turn, in catalog order. */
const SELECTABLE_MODELS: readonly { id: string; provider: AgentProviderId }[] = CAPABILITY_ROWS.filter(
  (row) => row.selectable,
).map((row) => ({ id: row.id, provider: row.provider }));

type AdmitTurn = typeof admitTaskTurnRoute;

/**
 * A refusal admission gives for a selection it will not run: a route refusal, or a
 * 4xx a turn-entry door would answer (not selectable, team allowlist, trial tier,
 * Cursor off or over its cap). Anything else — a database failure — is not a verdict
 * about the model and is rethrown.
 */
function isAdmissionRefusal(error: unknown): boolean {
  return (
    error instanceof RouteUnavailableError ||
    (error instanceof WorkerError && error.statusCode >= 400 && error.statusCode < 500)
  );
}

/** Whether a new turn on this model would be admitted for this person right now. */
export async function modelRunnableFor(
  pool: PgPool,
  ctx: Pick<AuthContext, "userId" | "teamId">,
  model: { id: string; provider: AgentProviderId },
  admit: AdmitTurn = admitTaskTurnRoute,
  projectId: string | null = null,
): Promise<boolean> {
  try {
    await admit(pool, {
      actorUserId: ctx.userId,
      teamId: ctx.teamId,
      // The project the person is about to send into: its runtime decides what can run there.
      projectId,
      requestedProvider: model.provider,
      requestedModel: model.id,
      bindingLocked: false,
      prompt: null,
    });
    return true;
  } catch (error) {
    if (isAdmissionRefusal(error)) return false;
    throw error;
  }
}

/** A real platform admin (the `requireRealAdmin` rule): the platform role, never an impersonated session. */
function canManage(ctx: AuthContext): boolean {
  return ctx.userRole === "admin" && !ctx.impersonatedByUserId;
}

function keyRow(provider: ServerKeyProvider, stored: InstanceProviderKeyRow | undefined): ModelAccessKeyRow {
  const source = serverProviderKeySource(provider);
  const effective = serverProviderKey(provider);
  return {
    provider,
    configured: source !== null,
    source,
    masked_tail:
      source === "stored" && stored ? stored.maskedTail : effective !== undefined ? maskedKeyTail(effective) : null,
    updated_at: source === "stored" && stored ? stored.updatedAt.toISOString() : null,
  };
}

export interface ModelAccessDeps {
  pool: PgPool;
  admit?: AdmitTurn;
  validateKey?: (provider: ServerKeyProvider, key: string) => Promise<ProviderKeyCheck>;
  flags?: () => ProviderSubscriptionFlags;
  /** The caller's role on projects (`projects/collaboration.ts`); injected in tests. */
  projectAccessRoles?: typeof loadProjectAccessRoles;
  /** The team a project belongs to; injected in tests. */
  projectTeamId?: (pool: PgPool, projectId: string) => Promise<string | null>;
  /** How many worker processes share this database (`WORKER_REPLICAS`). */
  workerReplicas?: () => number;
  keyStore?: {
    read: typeof readInstanceProviderKeyRows;
    upsert: typeof upsertInstanceProviderKey;
    remove: typeof deleteInstanceProviderKey;
  };
}

function providerParam(value: string | undefined): ServerKeyProvider {
  if (!isServerKeyProvider(value)) {
    throw new ValidationError("unknown provider", { provider: `must be one of: ${SERVER_KEY_PROVIDERS.join(", ")}` });
  }
  return value;
}

function keyCheckError(provider: ServerKeyProvider, reason: "format" | "invalid" | "unavailable"): WorkerError {
  const label = PROVIDER_LABEL[provider];
  switch (reason) {
    case "format":
      return new WorkerError(`That doesn't look like an ${label} key.`, ModelAccessErrorCode.KeyFormat, 400);
    case "invalid":
      return new WorkerError(`${label} didn't accept that key.`, ModelAccessErrorCode.KeyInvalid, 400);
    case "unavailable":
      return new WorkerError(
        `Couldn't reach ${label} to check the key. Try again.`,
        ModelAccessErrorCode.KeyCheckUnavailable,
        502,
      );
  }
}

async function readProjectTeamId(pool: PgPool, projectId: string): Promise<string | null> {
  const { rows } = await pool.query<{ team_id: string | null }>(
    `SELECT team_id::text AS team_id FROM projects WHERE id = $1::uuid`,
    [projectId],
  );
  return rows[0]?.team_id ?? null;
}

export function createModelAccessHandlers(deps: ModelAccessDeps) {
  const admit = deps.admit ?? admitTaskTurnRoute;
  const validateKey = deps.validateKey ?? ((provider, key) => validateProviderKey(provider, key));
  const flags = deps.flags ?? providerSubscriptionFlags;
  const projectAccessRoles = deps.projectAccessRoles ?? loadProjectAccessRoles;
  const projectTeamId = deps.projectTeamId ?? readProjectTeamId;
  const workerReplicas = deps.workerReplicas ?? (() => loadConfigSafe().workerReplicas ?? 1);

  /**
   * Stored keys are a per-process snapshot refreshed only by the worker that saved them, so with
   * several workers a save or a removal would reach one of them: a removed leaked key would keep
   * working elsewhere. The self-host compose runs one worker; a multi-worker deployment sets keys in env.
   */
  function assertSingleWorker(): void {
    const replicas = workerReplicas();
    if (replicas > 1) {
      throw new WorkerError(
        `This Studio runs ${replicas} workers, so model keys are set on the server for all of them, not here.`,
        ModelAccessErrorCode.KeysNeedEnv,
        409,
      );
    }
  }
  const keyStore = deps.keyStore ?? {
    read: readInstanceProviderKeyRows,
    upsert: upsertInstanceProviderKey,
    remove: deleteInstanceProviderKey,
  };

  /**
   * `?project_id=`: judge readiness in that project (its runtime can run models the instance default
   * cannot). Only a project the caller can see; any other id is a 404, so nothing is learned from it.
   */
  async function projectScope(
    req: Request,
    ctx: AuthContext,
  ): Promise<{ projectId: string | null; teamId: string | null }> {
    const projectId = new URL(req.url).searchParams.get("project_id");
    if (projectId === null || projectId === "") return { projectId: null, teamId: ctx.teamId };
    if (!isUuid(projectId)) {
      throw new ValidationError("project_id must be a UUID", { project_id: "must be a UUID" });
    }
    const roles = await projectAccessRoles(deps.pool, [projectId], ctx);
    if ((roles.get(projectId) ?? "none") === "none") throw new NotFoundError("Project", projectId);
    // A turn in the project runs under the project's team (its model policy), as task creation does.
    return { projectId, teamId: await projectTeamId(deps.pool, projectId) };
  }

  async function get(req: Request, ctx: AuthContext): Promise<Response> {
    const scope = await projectScope(req, ctx);
    const projectId = scope.projectId;
    const admissionCtx = { userId: ctx.userId, teamId: scope.teamId };
    if (!canManage(ctx)) {
      // One runnable model is enough to answer; stop at the first.
      let ready = false;
      for (const model of SELECTABLE_MODELS) {
        if (await modelRunnableFor(deps.pool, admissionCtx, model, admit, projectId)) {
          ready = true;
          break;
        }
      }
      const body: ModelAccessResponse = { status: ready ? "ready" : "none", can_manage: false };
      return jsonResponse(body);
    }
    const models: ModelAccessModel[] = [];
    for (const model of SELECTABLE_MODELS) {
      models.push({ ...model, runnable: await modelRunnableFor(deps.pool, admissionCtx, model, admit, projectId) });
    }
    const stored = await keyStore.read(deps.pool);
    const subscriptionFlags = flags();
    const body: ModelAccessResponse = {
      status: models.some((model) => model.runnable) ? "ready" : "none",
      can_manage: true,
      models,
      keys: SERVER_KEY_PROVIDERS.map((provider) =>
        keyRow(
          provider,
          stored.find((row) => row.provider === provider),
        ),
      ),
      subscriptions: {
        claude: subscriptionFlags.accountsEnabled && subscriptionFlags.claudeEnabled,
        codex: subscriptionFlags.accountsEnabled && subscriptionFlags.codexEnabled,
      },
    };
    return jsonResponse(body);
  }

  async function put(req: Request, ctx: AuthContext, providerValue: string | undefined): Promise<Response> {
    requireRealAdmin(ctx, "Impersonated sessions cannot change model keys");
    assertSingleWorker();
    const provider = providerParam(providerValue);
    const body = await readSensitiveJsonBody<{ key?: unknown }>(req);
    const key = typeof body.key === "string" ? body.key.trim() : "";
    const check = await validateKey(provider, key);
    if (!check.ok) throw keyCheckError(provider, check.reason);
    const saved = await keyStore.upsert(deps.pool, { provider, key, updatedBy: ctx.userId });
    setStoredServerProviderKey(provider, key);
    // Which provider and who, never the key.
    log.info("model key saved", { provider, updated_by: ctx.userId });
    return jsonResponse(keyRow(provider, saved));
  }

  async function remove(_req: Request, ctx: AuthContext, providerValue: string | undefined): Promise<Response> {
    requireRealAdmin(ctx, "Impersonated sessions cannot change model keys");
    assertSingleWorker();
    const provider = providerParam(providerValue);
    await keyStore.remove(deps.pool, provider);
    setStoredServerProviderKey(provider, null);
    log.info("model key removed", { provider, updated_by: ctx.userId });
    // No stored row is left; an env key may still configure the provider.
    return jsonResponse(keyRow(provider, undefined));
  }

  return { get, put, remove };
}

export function buildModelAccessRouteEntries(pool: PgPool): RouteEntry<AuthContext>[] {
  const handlers = createModelAccessHandlers({ pool });
  const { withAuth } = createAuthMiddleware(pool);
  return [
    {
      id: "model-access.get",
      method: "GET",
      path: MODEL_ACCESS_PATH,
      access: "auth",
      handler: withErrorHandler(withAuth(handlers.get)),
    },
    {
      id: "model-access.keys.put",
      method: "PUT",
      path: MODEL_ACCESS_KEY_PATH,
      access: "auth",
      handler: (req, routeCtx) =>
        withErrorHandler(withAuth((authedReq, ctx) => handlers.put(authedReq, ctx, routeCtx.params.provider)))(req),
    },
    {
      id: "model-access.keys.delete",
      method: "DELETE",
      path: MODEL_ACCESS_KEY_PATH,
      access: "auth",
      handler: (req, routeCtx) =>
        withErrorHandler(withAuth((authedReq, ctx) => handlers.remove(authedReq, ctx, routeCtx.params.provider)))(req),
    },
  ];
}
