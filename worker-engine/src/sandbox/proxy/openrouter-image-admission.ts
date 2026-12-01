import {
  type AgentMessageExecutionContext,
  parseAgentMessageExecutionContext,
} from "@/agent/message-execution-context.ts";
import {
  isMediaModelAllowedForTeam,
  loadTeamMediaPolicy,
  type MediaModelKind,
  type TeamMediaAllowlist,
  type TeamMediaPolicy,
} from "@/agent/model-capabilities/team-media-allowlist.ts";
import { quotaExceededMessage } from "@/api/routes/agent-compact-policy.ts";
import type { QuotaResult } from "@/billing/billing-service.ts";
import { resolveTurnPayerTeamId } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { isProjectChatDeliveryInput } from "@/projects/project-chat-delivery-input.ts";
import { SANDBOX_PROVIDER_ADMISSION_MESSAGE_TYPES } from "@/queue/sandbox-turn-provider-admission.ts";
import { isSandboxVmNameOwnedBy } from "@/sandbox/project-vm-name.ts";
import { IMAGE_GEN_MODEL_IDS, VIDEO_GEN_MODEL_IDS } from "@/tools/imagegen/model-catalog.ts";
import type { OpenRouterImageAdmissionHook, ResolveOpenRouterMediaPolicy } from "./handler.ts";
import { CURRENT_USER_MESSAGE_PREDICATE_SQL } from "./runtime-session-authority.ts";

interface MediaAuthorityRow {
  provider: string;
  task_id: string;
  task_created_by: string | null;
  team_id: string | null;
  project_id: string | null;
  message_id: string | null;
  content: Record<string, unknown> | string | null;
  admitted: boolean;
  current_turn: boolean;
}

/**
 * A media request Studio refused or could not check. `message` is for the
 * worker log; `agentReason` is what the agent reads in its tool result: the
 * real cause in plain words, whether a retry can help, and what the person can
 * do. Without it the agent saw a bare code and tried every other model.
 */
export class OpenRouterMediaPolicyError extends Error {
  constructor(
    readonly status: 403 | 503,
    message: string,
    readonly agentReason: string,
  ) {
    super(message);
    this.name = "OpenRouterMediaPolicyError";
  }
}

const NO_RETRY = "Retrying or switching models will not help.";
const SEND_NEW_MESSAGE = `${NO_RETRY} Tell the person; their next message in this chat can try again.`;

/** How many permitted models a team refusal names, so the reason fits the tool error's length cap. */
const TEAM_REFUSAL_MODEL_SAMPLE = 3;

function namePermitted(allowlist: TeamMediaAllowlist): string {
  const permitted = allowlist ?? [];
  const named = permitted.slice(0, TEAM_REFUSAL_MODEL_SAMPLE).join(", ");
  const rest = permitted.length - Math.min(permitted.length, TEAM_REFUSAL_MODEL_SAMPLE);
  return rest > 0 ? `${named}, and ${rest} more` : named;
}

/** Agent-facing reasons, one per refusal the resolver can return. */
export const MEDIA_POLICY_REASONS = {
  checkUnavailable:
    "Studio could not check this request's media permission just now. Try the same call again in a minute.",
  turnIdentityMissing: `This media tool started without its chat turn identity, so Studio cannot admit paid media. ${SEND_NEW_MESSAGE}`,
  modelNotOffered: (kind: MediaModelKind, model: string | undefined) =>
    `${model ?? "This model"} is not ${kind === "image" ? "an image" : "a video"} model Studio offers. Use a model id listed in the tool description.`,
  lookupWithModel: "A media status lookup must not name a model. Call it again without `model`.",
  turnNotCurrent: `This request does not come from the chat's current turn, so Studio will not start paid media for it. ${SEND_NEW_MESSAGE}`,
  workspaceMismatch: `Studio could not match this workspace to the chat's project, so it refused the paid request. ${SEND_NEW_MESSAGE}`,
  projectChatPost: `The chat that sent this post started its turn without the credit check paid images and video need, so this turn has none either. ${SEND_NEW_MESSAGE}`,
  noMediaEntitlement: `This turn started without the credit check that paid images and video need. ${SEND_NEW_MESSAGE}`,
  providerChanged: `This chat's agent changed after the turn started, so the turn cannot spend credits on media. ${SEND_NEW_MESSAGE}`,
  teamModel: (kind: MediaModelKind, allowlist: TeamMediaAllowlist) =>
    `Your team's owner allows only some ${kind} models; use one of them, others are refused too: ${namePermitted(allowlist)}.`,
  payerUnknown: `Studio could not tell who pays for this turn's media. ${SEND_NEW_MESSAGE}`,
  balance: (quota: QuotaResult) =>
    `${quotaExceededMessage(quota)} Images and video cannot be generated until then. ${NO_RETRY}`,
  providerNotAllowed: `This chat's agent cannot generate Studio images or video. ${NO_RETRY}`,
} as const;

function unavailable(message: string): never {
  throw new OpenRouterMediaPolicyError(503, message, MEDIA_POLICY_REASONS.checkUnavailable);
}

function denied(message: string, agentReason: string): never {
  throw new OpenRouterMediaPolicyError(403, message, agentReason);
}

/**
 * The payer's admission verdict, read at the moment media is created. The same
 * derivation that admits a turn (`checkQuota`), so "exhausted" means the same
 * thing in both places.
 */
export type ReadMediaPayerQuota = (userId: string, teamId: string | null) => Promise<QuotaResult>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Who pays for this turn's media: the person who sent the message, else the chat's creator. */
function mediaPayerUserId(content: Record<string, unknown>, taskCreatedBy: string | null): string | null {
  const author = content.author && typeof content.author === "object" ? (content.author as { id?: unknown }) : null;
  return typeof author?.id === "string" && UUID_PATTERN.test(author.id) ? author.id : taskCreatedBy;
}

/**
 * Resolve the signed broker session against durable provider authority without
 * mutating quota state. The separate reservation hook runs after replay admission.
 */
export function createOpenRouterMediaPolicyResolver(
  pool: Pick<PgPool, "query">,
  readPayerQuota: ReadMediaPayerQuota | undefined,
  allowedModelIds: Readonly<{ image: readonly string[]; video: readonly string[] }> = {
    image: IMAGE_GEN_MODEL_IDS,
    video: VIDEO_GEN_MODEL_IDS,
  },
): ResolveOpenRouterMediaPolicy {
  return async (input) => {
    if (!input.sessionId || !input.turnId) {
      denied("image admission turn authority missing", MEDIA_POLICY_REASONS.turnIdentityMissing);
    }
    if (input.operation === "image_create" && (!input.model || !allowedModelIds.image.includes(input.model))) {
      denied("image admission model authority denied", MEDIA_POLICY_REASONS.modelNotOffered("image", input.model));
    }
    if (input.operation === "video_create" && (!input.model || !allowedModelIds.video.includes(input.model))) {
      denied("video admission model authority denied", MEDIA_POLICY_REASONS.modelNotOffered("video", input.model));
    }
    if ((input.operation === "video_read" || input.operation === "generation_lookup") && input.model) {
      denied("media lookup model authority denied", MEDIA_POLICY_REASONS.lookupWithModel);
    }
    let rows: MediaAuthorityRow[];
    try {
      const result = await pool.query<MediaAuthorityRow>(
        `SELECT s.provider,
                s.task_id,
                t.created_by AS task_created_by,
                t.team_id,
                t.project_id,
                m.id AS message_id,
                m.content,
                COALESCE(a.admitted_at IS NOT NULL, FALSE) AS admitted,
                COALESCE(${CURRENT_USER_MESSAGE_PREDICATE_SQL}, FALSE) AS current_turn
           FROM agent_sessions s
           JOIN tasks t ON t.id = s.task_id
      LEFT JOIN agent_messages m
             ON m.id = $2::uuid
            AND m.session_id = s.id
            AND m.role = 'user'
            AND m.message_type = ANY($3::text[])
      LEFT JOIN sandbox_turn_admissions a
             ON a.session_id = s.id
            AND a.turn_id = m.id
          WHERE s.id = $1::uuid
          LIMIT 1`,
        [input.sessionId, input.turnId, SANDBOX_PROVIDER_ADMISSION_MESSAGE_TYPES],
      );
      rows = result.rows;
    } catch {
      unavailable("image admission durable authority unavailable");
    }
    const row = rows[0];
    if (!row) denied("image admission session authority missing", MEDIA_POLICY_REASONS.turnIdentityMissing);
    if (!row.task_id || !row.team_id || row.message_id !== input.turnId || !row.admitted || !row.current_turn) {
      denied("image admission turn authority denied", MEDIA_POLICY_REASONS.turnNotCurrent);
    }
    if (input.runtimeTeamId) {
      if (row.team_id !== input.runtimeTeamId || row.project_id !== input.runtimeProjectId) {
        denied("image admission runtime scope denied", MEDIA_POLICY_REASONS.workspaceMismatch);
      }
    } else if (!isSandboxVmNameOwnedBy(input.sandboxName, { taskId: row.task_id, projectId: row.project_id })) {
      denied("image admission sandbox scope denied", MEDIA_POLICY_REASONS.workspaceMismatch);
    }
    let content: Record<string, unknown>;
    try {
      content =
        typeof row.content === "string" ? (JSON.parse(row.content) as Record<string, unknown>) : (row.content ?? {});
    } catch {
      denied("image admission message authority denied", MEDIA_POLICY_REASONS.noMediaEntitlement);
    }
    let executionContext: AgentMessageExecutionContext | undefined;
    try {
      executionContext = parseAgentMessageExecutionContext(content);
    } catch {
      denied("image admission message authority denied", MEDIA_POLICY_REASONS.noMediaEntitlement);
    }
    if (executionContext?.studioMediaPolicy?.kind !== "standard") {
      denied(
        "image admission Studio media entitlement denied",
        isProjectChatDeliveryInput(content)
          ? MEDIA_POLICY_REASONS.projectChatPost
          : MEDIA_POLICY_REASONS.noMediaEntitlement,
      );
    }
    if (executionContext.provider !== row.provider) {
      denied("image admission provider authority denied", MEDIA_POLICY_REASONS.providerChanged);
    }
    // The team's media ceiling, checked here because this is the sandboxed
    // agent's only way to reach a paid image or video model. The catalog check
    // above asks "is this a model Studio offers"; this asks "is it one THIS
    // team's owner permits". A read failure denies rather than allows: the
    // policy module reports an unreadable team instead of inventing a
    // permissive one, and turning a database blip into a bypass of a spend
    // control is the wrong direction to fail.
    if (input.operation === "image_create" || input.operation === "video_create") {
      const kind: MediaModelKind = input.operation === "image_create" ? "image" : "video";
      const payerUserId = mediaPayerUserId(content, row.task_created_by);
      // The team the turn was admitted against: its owner's media ceiling and its balance
      // govern the turn's media, as they governed the turn's admission.
      let payerTeamId: string | null = row.team_id;
      try {
        if (payerUserId) {
          payerTeamId = await resolveTurnPayerTeamId(
            pool,
            { taskId: row.task_id, teamId: row.team_id },
            payerUserId,
            input.turnId,
          );
        }
      } catch {
        unavailable("image admission team policy unavailable");
      }
      let policy: TeamMediaPolicy;
      try {
        policy = await loadTeamMediaPolicy(pool, payerTeamId ?? row.team_id);
      } catch {
        unavailable("image admission team policy unavailable");
      }
      const allowlist = kind === "image" ? policy.image : policy.video;
      if (!isMediaModelAllowedForTeam(allowlist, input.model)) {
        denied(`${kind} admission team model policy denied`, MEDIA_POLICY_REASONS.teamModel(kind, allowlist));
      }
      // A turn's balance is checked when it starts, but media is paid per
      // request: a turn admitted with a cent left, or one whose payer spent the
      // rest in another chat, must not keep generating paid media. Reads fail
      // closed for the same reason as the team policy above.
      if (!readPayerQuota) unavailable(`${kind} admission balance unavailable`);
      if (!payerUserId) denied(`${kind} admission payer unavailable`, MEDIA_POLICY_REASONS.payerUnknown);
      let quota: QuotaResult;
      try {
        quota = await readPayerQuota(payerUserId, payerTeamId);
      } catch {
        unavailable(`${kind} admission balance unavailable`);
      }
      if (!quota.allowed) denied(`${kind} admission balance exhausted`, MEDIA_POLICY_REASONS.balance(quota));
    }
    if (!["claude", "codex", "opencode", "cursor"].includes(row.provider)) {
      denied("image admission provider authority denied", MEDIA_POLICY_REASONS.providerNotAllowed);
    }
    return { kind: "standard", videoAllowed: true };
  };
}

/**
 * WA1's mounted reservation seam. W2 replaces this pass-through body with its
 * durable reservation while preserving the post-replay-fence call site and
 * unique host-generated image occurrence identity.
 */
export function createOpenRouterImageAdmissionHook(): OpenRouterImageAdmissionHook {
  return async () => ({ admitted: true });
}
