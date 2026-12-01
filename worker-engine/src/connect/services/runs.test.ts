import { describe, expect, test } from "bun:test";
import {
  STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE,
  STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE,
} from "@/agent/provider-auth/studio-provider-billing.ts";
import type { SubmitAgentTurnDeps, submitAgentTurn } from "@/api/lib/agent-turn-submit.ts";
import { validate } from "@/api/routes/agent-message.ts";
import type { PgPool } from "@/db/pool.ts";
import { ConflictError, UnauthorizedError } from "@/shared/errors.ts";
import type { createTaskForActor } from "@/tasks/create-task-for-actor.ts";
import {
  actorRow,
  emptySubmitDeps,
  GRANT_ID,
  MESSAGE_ID,
  OTHER_USER_ID,
  PROJECT_ID,
  principal,
  projectFile,
  readPool,
  SESSION_ID,
  sendHeldChat,
  serviceAnsweringConflict,
  startPool,
  TASK_ID,
  TEAM_ID,
  USER_ID,
} from "./__tests__/runs-fixtures.ts";
import { runFailureReason } from "./run-projection.ts";
import { connectIdempotencyKey, mapAgentRunStatus, type PublicAgentRunStatus, RunsService } from "./runs.ts";

process.env.PUBLIC_APP_URL ??= "https://studio.example";

describe("connect run contracts", () => {
  test("derives one stable 10-minute key and scopes explicit keys to the grant", () => {
    const base = {
      principal,
      tool: "create_chat" as const,
      targetId: "inbox",
      message: "Draft the Atlas launch deck",
    };
    const first = connectIdempotencyKey({ ...base, now: new Date("2026-10-07T12:01:00Z") });
    const retry = connectIdempotencyKey({ ...base, now: new Date("2026-10-07T12:09:59Z") });
    const later = connectIdempotencyKey({ ...base, now: new Date("2026-10-07T12:10:00Z") });
    expect(first).toEqual(retry);
    expect(later.value).not.toBe(first.value);
    expect(connectIdempotencyKey({ ...base, clientKey: "request-7", now: new Date(0) })).toEqual({
      value: `connect:${GRANT_ID}:request-7`,
      client: true,
    });
  });

  test("maps every AgentSessionStatus plus missing and unknown states", () => {
    const cases: Array<[string | null, boolean, PublicAgentRunStatus, string | undefined]> = [
      ["idle", true, "completed", undefined],
      ["idle", false, "failed", "no response recorded"],
      ["queued", false, "queued", undefined],
      ["running", false, "running", undefined],
      ["awaiting_user", false, "needs_input", undefined],
      ["compacting", false, "running", "compacting context"],
      ["interrupted", false, "cancelled", undefined],
      ["error", false, "failed", undefined],
      ["archived", false, "cancelled", "chat archived"],
      [null, false, "failed", "no run recorded"],
      ["future_state", false, "failed", "unknown state"],
    ];
    for (const [sessionStatus, hasAssistant, status, reason] of cases) {
      expect(mapAgentRunStatus({ isLatest: true, sessionStatus, hasAssistant })).toEqual({
        status,
        ...(reason ? { reason } : {}),
      });
    }
    expect(mapAgentRunStatus({ isLatest: false, sessionStatus: "idle", hasAssistant: true })).toEqual({
      status: "completed",
      outcome: "completed",
    });
    expect(mapAgentRunStatus({ isLatest: false, sessionStatus: "interrupted", hasAssistant: false })).toEqual({
      status: "cancelled",
      outcome: "cancelled",
    });
    expect(mapAgentRunStatus({ isLatest: false, sessionStatus: "idle", hasAssistant: false })).toEqual({
      status: "superseded",
    });
  });

  test("the public agent message body rejects a client-authored author marker", () => {
    expect(() =>
      validate({
        task_id: TASK_ID,
        content: "hello",
        author: { id: USER_ID, via: { grantId: GRANT_ID, clientLabel: "forged" } },
      }),
    ).toThrow("author is server-controlled");
  });

  test("admits project-less create_chat in scope → authz → key/replay → cap → create → submit order", async () => {
    const events: string[] = [];
    const now = new Date("2026-10-07T12:00:00Z");
    const pool = {
      async query(sql: string) {
        if (sql.includes("SELECT u.email")) {
          events.push("authz");
          return {
            rows: [
              {
                email: "owner@example.test",
                name: "Owner",
                avatar_url: null,
                team_id: TEAM_ID,
                team_name: "Example",
                team_role: "owner",
                kind: "oauth",
                label: "dcr_client",
                client_id: "dcr_client",
                client_name: "Claude Code",
                redirect_uris: ["cursor://anysphere.cursor-mcp/callback"],
              },
            ],
          };
        }
        if (sql.includes("LEFT JOIN agent_messages message")) {
          events.push("replay");
          return { rows: [] };
        }
        if (sql.includes("FROM agent_sessions session") && sql.includes("JOIN LATERAL")) {
          events.push("cap");
          return { rows: [] };
        }
        if (sql.includes("SELECT 1 FROM connect_grants")) return { rows: [{ one: 1 }] };
        if (sql.includes("latest_message.id::text")) {
          return {
            rows: [
              {
                message_id: MESSAGE_ID,
                task_id: TASK_ID,
                session_id: SESSION_ID,
                seq: "1",
                message_created_at: now,
                session_created_at: now,
                session_updated_at: now,
                session_status: "queued",
                created_by: USER_ID,
                team_id: TEAM_ID,
                project_id: null,
                access_project_id: null,
                project_kind: "inbox",
                latest_message_id: MESSAGE_ID,
              },
            ],
          };
        }
        if (sql.includes("kind = 'inbox'")) return { rows: [{ one: 1 }] };
        if (sql.includes("FROM (\n           SELECT message.id")) return { rows: [] };
        if (sql.includes("message.role IN ('assistant', 'system')")) return { rows: [] };
        throw new Error(`unexpected query: ${sql}`);
      },
      async connect() {
        return {
          async query(sql: string) {
            if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ locked: true }] };
            return { rows: [] };
          },
          release() {},
        };
      },
    };
    const service = new RunsService(
      pool as never,
      { store: {} as never, queue: {} as never, bus: {} as never },
      {
        now: () => now,
        createTask: (async (_pool: PgPool, input: Parameters<typeof createTaskForActor>[1]) => {
          events.push("create");
          expect(input.projectId).toBeNull();
          return { taskId: TASK_ID, created: true, task: {} as never };
        }) as never,
        submit: (async (_deps: SubmitAgentTurnDeps, input: Parameters<typeof submitAgentTurn>[1]) => {
          events.push("submit");
          expect(input.author).toMatchObject({
            via: { grantId: GRANT_ID, clientLabel: "dcr_client" },
          });
          return {
            kind: "accepted",
            messageId: MESSAGE_ID,
            sessionId: SESSION_ID,
            queued: true,
            replay: false,
          };
        }) as never,
      },
    );

    const result = await service.createChat(principal, { message: "Draft the Atlas launch deck" });
    expect(result).toMatchObject({ agent_run_id: MESSAGE_ID, status: "queued", already_started: false });
    expect(events).toEqual(["authz", "replay", "replay", "cap", "create", "submit"]);
  });

  test("returns and polls a provably queued follow-up, then projects it after the message row appears", async () => {
    let nowMs = 2_000;
    let markerReads = 0;
    let queueReads = 0;
    const pool = queuedRunPool(() => {
      markerReads += 1;
      return markerReads === 1 ? null : "idle";
    });
    const service = new RunsService(
      pool as never,
      {
        ...emptySubmitDeps(),
        queue: {
          findQueuedAgentTurn: async () => {
            queueReads += 1;
            return { taskId: TASK_ID, sessionId: SESSION_ID, messageId: MESSAGE_ID, createdAt: new Date(0) };
          },
        } as never,
      },
      {
        now: () => new Date(nowMs),
        sleep: async (ms) => {
          nowMs += ms;
        },
      },
    );

    const run = await service.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 3 });
    expect(run).toMatchObject({
      status: "completed",
      final_message: "Finished queued work",
      changed_files: [{ path: "README.md" }],
    });
    expect(queueReads).toBe(1);
  });

  test("keeps unknown and foreign queued ids indistinguishable as not_found", async () => {
    const unknown = new RunsService(queuedRunPool(() => null) as never, emptySubmitDeps());
    await expect(unknown.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 0 })).rejects.toMatchObject({
      code: "not_found",
    });

    const foreign = new RunsService(queuedRunPool(() => null, OTHER_USER_ID, "inbox") as never, {
      ...emptySubmitDeps(),
      queue: {
        findQueuedAgentTurn: async () => ({
          taskId: TASK_ID,
          sessionId: SESSION_ID,
          messageId: MESSAGE_ID,
          createdAt: new Date(0),
        }),
      } as never,
    });
    await expect(foreign.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 0 })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  test("polls a cheap marker and reloads the bounded text projection only when it changes", async () => {
    let nowMs = 0;
    let markerReads = 0;
    let activityReads = 0;
    let activitySql = "";
    const pool = readPool({
      status: "running",
      onQuery(sql) {
        if (sql.includes("latest_message.id::text")) markerReads += 1;
        if (sql.includes("SELECT recent.role")) {
          activityReads += 1;
          activitySql = sql;
        }
      },
    });
    const service = new RunsService(pool as never, emptySubmitDeps(), {
      now: () => new Date(nowMs),
      sleep: async (ms) => {
        nowMs += ms;
      },
    });

    const result = await service.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 3 });
    expect(result.status).toBe("running");
    expect(markerReads).toBe(3);
    expect(activityReads).toBe(1);
    expect(activitySql).toContain("LIMIT 64");
    expect(activitySql).toContain("message.content->>'text'");
    expect(activitySql).not.toContain("message.content AS");
  });

  test("surfaces revocation between poll iterations as unauthorized", async () => {
    let nowMs = 0;
    let grantChecks = 0;
    const service = new RunsService(
      readPool({
        status: "running",
        grantActive: () => {
          grantChecks += 1;
          return grantChecks === 1;
        },
      }) as never,
      emptySubmitDeps(),
      {
        now: () => new Date(nowMs),
        sleep: async (ms) => {
          nowMs += ms;
        },
      },
    );

    await expect(service.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 3 })).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    expect(grantChecks).toBe(2);
  });

  test("allows two long polls per user, rejects the third, and releases permits after abort", async () => {
    let sleepers = 0;
    const service = new RunsService(readPool({ status: "running" }) as never, emptySubmitDeps(), {
      sleep: (_ms, signal) =>
        new Promise<void>((_resolve, reject) => {
          sleepers += 1;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });
    const first = new AbortController();
    const second = new AbortController();
    const firstPoll = service.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 25 }, first);
    const secondPoll = service.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 25 }, second);
    await waitFor(() => sleepers === 2);
    await expect(service.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 25 })).rejects.toMatchObject({
      code: "rate_limited",
    });
    first.abort(new Error("first poll closed"));
    second.abort(new Error("second poll closed"));
    await Promise.allSettled([firstPoll, secondPoll]);

    const replacement = new AbortController();
    const replacementPoll = service.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 25 }, replacement);
    await waitFor(() => sleepers === 3);
    replacement.abort(new Error("replacement poll closed"));
    await expect(replacementPoll).rejects.toThrow("replacement poll closed");
  });

  test("keeps inbox chats creator-only and rejects an explicit inbox project on create", async () => {
    const foreignInbox = new RunsService(
      readPool({ status: "running", createdBy: OTHER_USER_ID, projectKind: "inbox" }) as never,
      emptySubmitDeps(),
    );
    await expect(
      foreignInbox.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 0 }),
    ).rejects.toMatchObject({ code: "not_found" });

    const explicitInboxPool = {
      async query(sql: string) {
        if (sql.includes("SELECT u.email")) return { rows: [actorRow()] };
        if (sql.includes("SELECT kind FROM projects")) return { rows: [{ kind: "inbox" }] };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    const explicitInbox = new RunsService(explicitInboxPool as never, emptySubmitDeps());
    await expect(
      explicitInbox.createChat(principal, { project_id: PROJECT_ID, message: "Draft the Atlas launch deck" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  test("does not submit a paid run after its request is aborted", async () => {
    const controller = new AbortController();
    let submitted = false;
    const pool = startPool({ replay: null });
    const service = new RunsService(pool as never, emptySubmitDeps(), {
      createTask: (async () => {
        controller.abort(new Error("client already received a timeout"));
        return { taskId: TASK_ID, created: true, task: {} as never };
      }) as never,
      submit: (async () => {
        submitted = true;
        throw new Error("submit must not run");
      }) as never,
    });
    await expect(
      service.createChat(
        principal,
        { project_id: PROJECT_ID, message: "Draft the Atlas launch deck" },
        { signal: controller.signal },
      ),
    ).rejects.toThrow("client already received a timeout");
    expect(submitted).toBe(false);
  });

  test("continues an authorized teammate chat without applying create_chat replay ownership", async () => {
    const service = new RunsService(
      startPool({
        replay: {
          task_id: TASK_ID,
          created_by: OTHER_USER_ID,
          project_id: PROJECT_ID,
          message_id: MESSAGE_ID,
          message_text: "Refine the Atlas launch deck",
        },
      }) as never,
      emptySubmitDeps(),
    );
    const result = await service.sendChatMessage(principal, {
      chat_id: TASK_ID,
      message: "Refine the Atlas launch deck",
      idempotency_key: "teammate-retry",
    });
    expect(result).toMatchObject({ chat_id: TASK_ID, agent_run_id: MESSAGE_ID, already_started: true });
  });

  // Only a chat waiting for a plan answers as a balance refusal (runs-billing-hold.test.ts):
  // every other conflict is retryable.
  test("a conflicting chat send is a retryable refusal", async () => {
    await expect(sendHeldChat(serviceAnsweringConflict(new ConflictError("other")))).rejects.toMatchObject({
      code: "rate_limited",
      retryable: true,
    });
  });

  test("refuses to send into a teammate's private inbox chat before starting a run", async () => {
    let submitted = false;
    const service = new RunsService(
      startPool({ replay: null, chatProjectKind: "inbox" }) as never,
      {
        ...emptySubmitDeps(),
        submit: async () => {
          submitted = true;
          throw new Error("must not submit");
        },
      } as never,
    );
    await expect(
      service.sendChatMessage(principal, {
        chat_id: TASK_ID,
        message: "Peek at the inbox",
        idempotency_key: "inbox-peek",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(submitted).toBe(false);
  });

  test("changed-file receipts exclude the .studio root and every nested internal path", async () => {
    let changedFilesSql = "";
    const service = new RunsService(
      readPool({
        status: "idle",
        messages: [{ role: "assistant", message_type: "message", text: "Finished", created_at: new Date(0) }],
        projectFiles: [
          projectFile("README.md"),
          projectFile("workspace-seed.json"),
          projectFile(".opencode/skills/x/SKILL.md"),
        ],
        onQuery(sql) {
          if (sql.includes("FROM project_files file")) changedFilesSql = sql;
        },
      }) as never,
      emptySubmitDeps(),
    );
    const result = await service.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 0 });
    expect(result.status).toBe("completed");
    expect(changedFilesSql).toContain("NOT IN ('.studio'");
    expect(changedFilesSql).toContain("NOT LIKE '.studio/%'");
    expect(changedFilesSql).toContain("NOT LIKE '.opencode/skills/%'");
    expect(changedFilesSql).toContain("'workspace-seed.json'");
    expect(changedFilesSql).toContain("FROM project_file_versions version");
    expect(changedFilesSql).toContain("version.created_at < $3");
    expect(result.changed_files?.map((file) => file.path)).toEqual(["README.md"]);
  });

  test("keeps terminal error text and files when an empty lifecycle row trails the failure", async () => {
    const service = new RunsService(
      readPool({
        status: "error",
        messages: [
          {
            role: "system",
            message_type: "error",
            text: "Preferred artifact target is missing",
            created_at: new Date(1),
          },
          { role: "system", message_type: "lifecycle", text: null, created_at: new Date(2) },
        ],
        projectFiles: [projectFile("README.md")],
      }) as never,
      emptySubmitDeps(),
    );
    const run = await service.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 0 });
    expect(run).toMatchObject({
      status: "failed",
      reason: "Preferred artifact target is missing",
      changed_files: [{ path: "README.md" }],
    });
  });

  test("uses the interrupted fallback and preserves files for failed and cancelled runs", async () => {
    for (const [status, expected] of [
      ["error", "failed"],
      ["interrupted", "cancelled"],
    ] as const) {
      const service = new RunsService(
        readPool({ status, messages: [], projectFiles: [projectFile("README.md")] }) as never,
        emptySubmitDeps(),
      );
      const run = await service.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 0 });
      expect(run.status).toBe(expected);
      expect(run.changed_files?.map((file) => file.path)).toEqual(["README.md"]);
      if (status === "error") expect(run.reason).toBe("The run was interrupted before it finished.");
    }
  });

  test("an earlier answered run keeps its answer and bounded files instead of becoming superseded", async () => {
    let changedFileParams: unknown[] = [];
    const service = new RunsService(
      readPool({
        status: "idle",
        next: true,
        messages: [{ role: "assistant", message_type: "message", text: "First answer", created_at: new Date(1) }],
        projectFiles: [projectFile("README.md")],
        onQuery(sql, params) {
          if (sql.includes("FROM project_files file")) changedFileParams = params ?? [];
        },
      }) as never,
      emptySubmitDeps(),
    );
    const run = await service.getAgentRun(principal, { agent_run_id: MESSAGE_ID, wait_seconds: 0 });
    expect(run).toMatchObject({
      status: "completed",
      final_message: "First answer",
      note: "A newer message followed this run.",
      changed_files: [{ path: "README.md" }],
    });
    expect(changedFileParams[2]).toEqual(new Date(2));
  });
});

function queuedRunPool(markerStatus: () => string | null, createdBy = USER_ID, projectKind = "standard") {
  const base = readPool({
    status: "idle",
    messages: [{ role: "assistant", message_type: "message", text: "Finished queued work", created_at: new Date(1) }],
    projectFiles: [projectFile("README.md")],
  });
  return {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes("latest_message.id::text")) {
        const status = markerStatus();
        if (!status) return { rows: [] };
        return readPool({ status, messages: [], createdBy, projectKind }).query(sql, params);
      }
      if (sql.includes("SELECT task.created_by::text, task.team_id::text")) {
        return {
          rows: [
            {
              created_by: createdBy,
              team_id: TEAM_ID,
              project_id: projectKind === "inbox" ? null : PROJECT_ID,
              project_kind: projectKind === "inbox" ? "inbox" : "standard",
            },
          ],
        };
      }
      return base.query(sql, params);
    },
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempts = 0; attempts < 100; attempts += 1) {
    if (predicate()) return;
    await Bun.sleep(1);
  }
  throw new Error("condition was not reached");
}

describe("an external client reading a failed run", () => {
  test("reads Studio's copy, not the provider's billing text, when Studio's account ran out", () => {
    expect(
      runFailureReason({ text: "Credit balance is too low", cause_code: STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE }),
    ).toBe(STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE);
  });

  test("keeps every other stored reason as before", () => {
    expect(runFailureReason({ text: "Selected model is at capacity.", cause_code: "provider_capacity" })).toBe(
      "Selected model is at capacity.",
    );
    expect(runFailureReason({ text: "Credit balance is too low", cause_code: null })).toBe("Credit balance is too low");
    expect(runFailureReason(undefined)).toBe("The run was interrupted before it finished.");
  });
});
