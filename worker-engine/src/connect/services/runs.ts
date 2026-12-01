import { createHash } from "node:crypto";
import { TaskBillingHoldError } from "@/agent/task-billing-hold.ts";
import { deriveAgentMessageId } from "@/agent/turn-start.ts";
import type { SubmitAgentTurnDeps } from "@/api/lib/agent-turn-submit.ts";
import { submitAgentTurn } from "@/api/lib/agent-turn-submit.ts";
import type { PgPool } from "@/db/pool.ts";
import { legacyTaskKindSql } from "@/projects/chat-access.ts";
import { accessRoleAllows, authorizeProjectForActor, authorizeTaskAccess } from "@/projects/collaboration.ts";
import { createLogger } from "@/shared/logger.ts";
import type { MessageAuthorPayload } from "@/shared/types/events.ts";
import { createTaskForActor } from "@/tasks/create-task-for-actor.ts";
import { UNTRUSTED_CONTENT_PREAMBLE } from "../dto.ts";
import {
  ConnectError,
  connectNotFound,
} from "../errors.ts";
import type { ExternalPrincipal } from "../principal.ts";
import { getPublicOrigin } from "../public-origin.ts";
import { scrubConnectTokens } from "../scrub.ts";
import {
  assertConnectGrantActive,
  type ExternalActor,
  loadConnectActor,
  requireConnectScope,
} from "./connect-actor.ts";
import { RunAdmission } from "./run-admission.ts";
import { abortableSleep, connectPollUsers } from "./run-poll.ts";
import { type ProjectionResult, type PublicAgentRunStatus, RunProjection, runMarkerKey } from "./run-projection.ts";

export { mapAgentRunStatus, type PublicAgentRunStatus } from "./run-projection.ts";

const CONNECT_MESSAGE_MAX_CHARS = 20_000;
const CONNECT_CREATE_CHAT_NAMESPACE = "bd15ea60-8099-5ec8-a154-467b462c345b";
const CONNECT_IDEMPOTENCY_BUCKET_MS = 10 * 60 * 1_000;
const CONNECT_POLL_INTERVAL_MS = 1_500;
const log = createLogger("connect-runs");

interface CreateChatInput {
  project_id?: string;
  message: string;
  idempotency_key?: string;
}
interface SendChatMessageInput {
  chat_id: string;
  message: string;
  idempotency_key?: string;
}
interface GetAgentRunInput {
  agent_run_id: string;
  wait_seconds?: number;
}

type AgentRunResult = ProjectionResult;

interface StartRunResult {
  chat_id: string;
  agent_run_id: string;
  status: PublicAgentRunStatus;
  already_started: boolean;
  studio_url: string;
  next_step: string;
  message: string;
}

type RunSubmitDeps = Omit<SubmitAgentTurnDeps, "pool">;
type RunServiceOptions = {
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  submit?: typeof submitAgentTurn;
  createTask?: typeof createTaskForActor;
  admission?: RunAdmission;
};

export type RunRequestContext = { signal?: AbortSignal };

type ReplayRow = {
  task_id: string;
  created_by: string | null;
  project_id: string | null;
  message_id: string | null;
  message_text: string | null;
};

export class RunsService {
  private readonly now: () => Date;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly submit: typeof submitAgentTurn;
  private readonly createTask: typeof createTaskForActor;
  private readonly admission: RunAdmission;
  private readonly projection: RunProjection;

  constructor(
    private readonly pool: PgPool,
    private readonly submitDeps: RunSubmitDeps,
    options: RunServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? abortableSleep;
    this.submit = options.submit ?? submitAgentTurn;
    this.createTask = options.createTask ?? createTaskForActor;
    this.admission = options.admission ?? new RunAdmission(pool);
    this.projection = new RunProjection(pool, this.loadActor.bind(this), this.now);
  }

  async createChat(
    principal: ExternalPrincipal,
    input: CreateChatInput,
    context: RunRequestContext = {},
  ): Promise<StartRunResult> {
    context.signal?.throwIfAborted();
    requireConnectScope(principal, "chat");
    const message = normalizeMessage(input.message);
    const actor = await this.authorizeCreate(principal, input.project_id ?? null);
    const key = connectIdempotencyKey({
      principal,
      tool: "create_chat",
      targetId: input.project_id ?? "inbox",
      message,
      clientKey: input.idempotency_key,
      now: this.now(),
    });
    const taskId = uuidV5(`${principal.userId}:${key.value}`, CONNECT_CREATE_CHAT_NAMESPACE);
    const replay = await this.findReplay(principal, taskId, input.project_id ?? null, key.value, message, key.client);
    if (replay) return replay;

    return this.admission.withLock(principal, actor, async () => {
      const lockedReplay = await this.findReplay(
        principal,
        taskId,
        input.project_id ?? null,
        key.value,
        message,
        key.client,
      );
      if (lockedReplay) return lockedReplay;
      await this.admission.assertCapacity(principal, actor.clientId);
      context.signal?.throwIfAborted();
      const created = await this.createTask(this.pool, {
        ctx: actor.ctx,
        projectId: input.project_id ?? null,
        title: null,
        taskId,
      });
      try {
        return await this.submitRun(principal, actor, taskId, message, key.value, context);
      } catch (error) {
        if (created.created) await this.archiveEmptyTask(taskId);
        throw error;
      }
    });
  }

  async sendChatMessage(
    principal: ExternalPrincipal,
    input: SendChatMessageInput,
    context: RunRequestContext = {},
  ): Promise<StartRunResult> {
    context.signal?.throwIfAborted();
    requireConnectScope(principal, "chat");
    const message = normalizeMessage(input.message);
    const actor = await this.authorizeChat(principal, input.chat_id, "edit");
    const key = connectIdempotencyKey({
      principal,
      tool: "send_chat_message",
      targetId: input.chat_id,
      message,
      clientKey: input.idempotency_key,
      now: this.now(),
    });
    const replay = await this.findReplay(principal, input.chat_id, undefined, key.value, message, key.client);
    if (replay) return replay;

    return this.admission.withLock(principal, actor, async () => {
      const lockedReplay = await this.findReplay(principal, input.chat_id, undefined, key.value, message, key.client);
      if (lockedReplay) return lockedReplay;
      await this.admission.assertCapacity(principal, actor.clientId);
      return this.submitRun(principal, actor, input.chat_id, message, key.value, context);
    });
  }

  async getAgentRun(
    principal: ExternalPrincipal,
    input: GetAgentRunInput,
    context: RunRequestContext = {},
  ): Promise<AgentRunResult> {
    requireConnectScope(principal, "read");
    const waitSeconds = Math.max(0, Math.min(input.wait_seconds ?? 25, 45));
    const deadline = this.now().getTime() + waitSeconds * 1_000;
    const releasePoll = waitSeconds > 0 ? connectPollUsers.tryAcquire(principal.userId) : () => undefined;
    if (!releasePoll) {
      throw new ConnectError(
        "rate_limited",
        "Two long polls are already active for this account. Retry shortly.",
        true,
      );
    }
    let markerKey: string | null = null;
    let result: AgentRunResult | null = null;
    try {
      while (true) {
        context.signal?.throwIfAborted();
        await this.assertGrantActive(principal);
        try {
          const marker = await this.projection.readMarker(principal, input.agent_run_id);
          const nextMarkerKey = runMarkerKey(marker);
          if (!result || markerKey !== nextMarkerKey) {
            result = await this.projection.read(marker);
            markerKey = nextMarkerKey;
          }
        } catch (error) {
          if (!(error instanceof ConnectError) || error.code !== "not_found") throw error;
          const queued = await this.readQueuedRun(principal, input.agent_run_id);
          if (queued) {
            result = queued;
            markerKey = null;
          } else {
            // Queue ACK happens after the worker writes the user message. Re-read
            // the projection once to close that ownership handoff race.
            const marker = await this.projection.readMarker(principal, input.agent_run_id);
            result = await this.projection.read(marker);
            markerKey = runMarkerKey(marker);
          }
        }
        if (isPollTerminal(result.status) || this.now().getTime() >= deadline) return result;
        await this.sleep(
          Math.min(CONNECT_POLL_INTERVAL_MS, Math.max(0, deadline - this.now().getTime())),
          context.signal,
        );
      }
    } finally {
      releasePoll();
    }
  }

  private async readQueuedRun(principal: ExternalPrincipal, agentRunId: string): Promise<ProjectionResult | null> {
    const receipt = await this.submitDeps.queue.findQueuedAgentTurn?.(agentRunId);
    if (!receipt) return null;
    await this.authorizeChat(principal, receipt.taskId, "view");
    const elapsed = Math.max(0, Math.floor((this.now().getTime() - receipt.createdAt.getTime()) / 1000));
    const studioUrl = `/tasks/${receipt.taskId}`;
    return {
      status: "queued",
      elapsed_seconds: elapsed,
      latest_activity: null,
      final_message: null,
      studio_url: studioUrl,
      next_step: "This run is queued behind the current run. Call get_agent_run again with wait_seconds=25.",
      untrusted: true,
      preamble: UNTRUSTED_CONTENT_PREAMBLE,
    };
  }

  private async authorizeCreate(principal: ExternalPrincipal, projectId: string | null): Promise<ExternalActor> {
    const actor = await this.loadActor(principal);
    if (projectId) {
      const project = await this.pool.query<{ kind: string }>(
        "SELECT kind FROM projects WHERE id = $1 AND status = 'active'",
        [projectId],
      );
      if (!project.rows[0] || project.rows[0].kind === "inbox") throw connectNotFound();
      const role = await authorizeProjectForActor(this.pool, projectId, actor.ctx);
      if (!accessRoleAllows(role, "edit")) throw connectNotFound();
      return actor;
    }
    if (!actor.ctx.teamId) throw connectNotFound();
    const inbox = await this.pool.query(
      "SELECT 1 FROM projects WHERE team_id = $1 AND kind = 'inbox' AND status = 'active' LIMIT 1",
      [actor.ctx.teamId],
    );
    if (!inbox.rows[0]) throw connectNotFound();
    return actor;
  }

  private async authorizeChat(
    principal: ExternalPrincipal,
    chatId: string,
    capability: "view" | "edit",
  ): Promise<ExternalActor> {
    const actor = await this.loadActor(principal);
    const task = await this.pool.query<{
      created_by: string | null;
      team_id: string | null;
      project_id: string | null;
      project_kind: string | null;
      source: string;
    }>(
      `SELECT task.created_by::text, task.team_id::text, task.project_id::text, project.kind AS project_kind, task.source
         FROM (SELECT * FROM tasks task WHERE ${legacyTaskKindSql("task")}) task
         LEFT JOIN projects project ON project.id = task.project_id
        WHERE task.id = $1 AND task.archived_at IS NULL`,
      [chatId],
    );
    const row = task.rows[0];
    // Inbox chats are private to their creator, matching run projection and the read tools.
    const inbox = row && (row.project_id === null || row.project_kind === "inbox");
    if (
      !row ||
      (inbox && row.created_by !== principal.userId) ||
      !(await authorizeTaskAccess(
        this.pool,
        { id: chatId, createdBy: row.created_by, teamId: row.team_id, projectId: row.project_id },
        actor.ctx,
        capability,
      ))
    )
      throw connectNotFound();
    return actor;
  }

  private loadActor(principal: ExternalPrincipal): Promise<ExternalActor> {
    return loadConnectActor(this.pool, principal);
  }

  private async findReplay(
    principal: ExternalPrincipal,
    taskId: string,
    expectedProjectId: string | null | undefined,
    key: string,
    message: string,
    clientKey: boolean,
  ): Promise<StartRunResult | null> {
    const messageId = deriveAgentMessageId(taskId, key);
    const result = await this.pool.query<ReplayRow>(
      `SELECT task.id AS task_id, task.created_by::text, task.project_id::text,
              message.id::text AS message_id,
              CASE
                WHEN jsonb_typeof(message.content) = 'object'
                  THEN COALESCE(message.content->>'text', message.content->>'message', message.content->>'error')
                WHEN jsonb_typeof(message.content) = 'string' THEN message.content #>> '{}'
                ELSE NULL
              END AS message_text
         FROM (SELECT * FROM tasks task WHERE ${legacyTaskKindSql("task")}) task
         LEFT JOIN agent_messages message ON message.id = $2
        WHERE task.id = $1`,
      [taskId, messageId],
    );
    const row = result.rows[0];
    if (!row) return null;
    if (expectedProjectId !== undefined && row.created_by !== principal.userId) throw connectNotFound();
    if (expectedProjectId !== undefined && row.project_id !== expectedProjectId) throw connectNotFound();
    if (!row.message_id) return null;
    const stored = row.message_text ?? "";
    if (clientKey && stored !== message) {
      throw new ConnectError(
        "idempotency_key_reused",
        "That idempotency_key was already used for a different message. Pass a new key.",
      );
    }
    const run = await this.getAgentRun(principal, { agent_run_id: row.message_id, wait_seconds: 0 });
    const minutes = Math.max(0, Math.floor(run.elapsed_seconds / 60));
    return {
      chat_id: taskId,
      agent_run_id: row.message_id,
      status: run.status,
      already_started: true,
      studio_url: run.studio_url,
      next_step: run.next_step,
      message: `Identical request already started ${minutes} minutes ago (run ${row.message_id}, status ${run.status}). If you meant a NEW run, change the message or pass a new idempotency_key.`,
    };
  }

  private async submitRun(
    principal: ExternalPrincipal,
    actor: ExternalActor,
    taskId: string,
    message: string,
    idempotencyKey: string,
    context: RunRequestContext,
  ): Promise<StartRunResult> {
    const author: MessageAuthorPayload = {
      id: actor.ctx.userId,
      email: actor.ctx.email,
      name: actor.ctx.name,
      avatarUrl: actor.ctx.avatarUrl ?? null,
      via: { grantId: principal.grantId, clientLabel: actor.clientLabel },
    };
    context.signal?.throwIfAborted();
    const result = await this.submit(
      { pool: this.pool, ...this.submitDeps },
      { ctx: actor.ctx, taskId, message, idempotencyKey, author },
    );
    // Connect never asks for a billing hold, so a held result only replays one made in Studio.
    if (result.kind === "quota" || result.kind === "held") {
      log.info("connect.quota_refused", {
        event: "connect.quota_refused",
        grant_id: principal.grantId,
        client_id: actor.clientId,
        kind: principal.kind,
        reason: "insufficient_balance",
        status: 200,
        error_code: "insufficient_balance",
      });
      throw new ConnectError(
        "insufficient_balance",
        `This account has insufficient balance. Top up at ${getPublicOrigin()}/settings/billing, then retry.`,
      );
    }
    // A chat saved On hold in Studio waits for "Start task" there; retrying here never helps.
    if (result.kind === "conflict" && result.error instanceof TaskBillingHoldError) {
      throw new ConnectError(
        "insufficient_balance",
        `This chat is waiting for a plan. Activate one at ${getPublicOrigin()}/settings/billing, then start the chat in Studio.`,
      );
    }
    if (result.kind === "busy") {
      throw new ConnectError(
        "chat_busy",
        `This chat is already running agent run ${result.runningSessionId}. Call get_agent_run agent_run_id=${result.runningSessionId} wait_seconds=25, then resend.`,
        true,
      );
    }
    if (result.kind === "forbidden" || result.kind === "not_found") throw connectNotFound();
    if (result.kind !== "accepted" && result.kind !== "replay") {
      throw new ConnectError("rate_limited", "Studio could not start this run. Retry in a few seconds.", true);
    }
    if (result.queued) {
      const studioUrl = `/tasks/${taskId}`;
      return {
        chat_id: taskId,
        agent_run_id: result.messageId,
        status: "queued",
        already_started: result.kind === "replay",
        studio_url: studioUrl,
        next_step: "This run is queued behind the current run. Call get_agent_run again with wait_seconds=25.",
        message:
          result.kind === "replay"
            ? `Identical request is already queued behind the current run (run ${result.messageId}).`
            : `Studio queued agent run ${result.messageId} behind the current run.`,
      };
    }
    const run = await this.getAgentRun(principal, { agent_run_id: result.messageId, wait_seconds: 0 }, context);
    return {
      chat_id: taskId,
      agent_run_id: result.messageId,
      status: run.status,
      already_started: result.kind === "replay",
      studio_url: run.studio_url,
      next_step: run.next_step,
      message:
        result.kind === "replay"
          ? `Identical request already started (run ${result.messageId}, status ${run.status}). If you meant a NEW run, change the message or pass a new idempotency_key.`
          : `Studio started agent run ${result.messageId}.`,
    };
  }

  private async archiveEmptyTask(taskId: string): Promise<void> {
    // Best-effort: the caller already reports the original failure, so a cleanup error is logged, not thrown.
    await this.pool
      .query(
        `UPDATE tasks SET archived_at = now()
         WHERE id = $1 AND archived_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM agent_messages message
             JOIN agent_sessions session ON session.id = message.session_id
             WHERE session.task_id = $1
           )`,
        [taskId],
      )
      .catch((error: unknown) =>
        log.warn("connect.empty_chat_cleanup_failed", {
          task_id: taskId,
          error: scrubConnectTokens(error instanceof Error ? error.message : String(error)),
        }),
      );
  }

  private assertGrantActive(principal: ExternalPrincipal): Promise<void> {
    return assertConnectGrantActive(this.pool, principal);
  }
}

export function connectIdempotencyKey(input: {
  principal: Pick<ExternalPrincipal, "grantId">;
  tool:
    | "create_chat"
    | "send_chat_message"
  targetId: string;
  message: string;
  clientKey?: string;
  now: Date;
}): { value: string; client: boolean } {
  if (input.clientKey?.trim()) {
    return { value: `connect:${input.principal.grantId}:${input.clientKey.trim()}`, client: true };
  }
  const bucket = Math.floor(input.now.getTime() / CONNECT_IDEMPOTENCY_BUCKET_MS);
  const digest = createHash("sha256")
    .update(input.principal.grantId)
    .update("|")
    .update(input.tool)
    .update("|")
    .update(input.targetId)
    .update("|")
    .update(input.message)
    .update("|")
    .update(String(bucket))
    .digest("hex");
  return { value: `connect:${digest}`, client: false };
}

function isPollTerminal(status: PublicAgentRunStatus): boolean {
  return !["queued", "running"].includes(status);
}

function normalizeMessage(message: string): string {
  const normalized = message.trim();
  const length = Array.from(normalized).length;
  if (length === 0) throw new ConnectError("content_too_large", "Message is empty. Write a self-contained brief.");
  if (length > CONNECT_MESSAGE_MAX_CHARS) {
    throw new ConnectError(
      "content_too_large",
      `Message is ${length.toLocaleString("en-US")} chars; max 20,000. Shorten it, or split it into several send_chat_message calls.`,
    );
  }
  return normalized;
}

function uuidV5(value: string, namespace: string): string {
  const namespaceHex = namespace.replaceAll("-", "");
  const namespaceBytes = Buffer.from(namespaceHex, "hex");
  const bytes = Buffer.from(createHash("sha1").update(namespaceBytes).update(value).digest().subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
