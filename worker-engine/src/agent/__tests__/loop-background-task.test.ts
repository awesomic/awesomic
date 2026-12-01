/**
 * agent/loop.ts — how a Claude background task ends on the live v2 path.
 *
 * Claude reports a backgrounded shell command and a backgrounded Task through
 * the same `task_started` / `task_notification` pair. A shell that exits
 * non-zero or is stopped must close its row without recording a failed
 * subagent, and a background Task that stops or fails after returning must
 * still release the tool calls it started, or the idle check never fires.
 *
 * These cases take a per-run `mkdtemp` root, so they are runner-safe and
 * claimed in `scripts/ci-test-suites.ts`.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import { runAgentTurn } from "../loop.ts";
import { createClaudeEventMapState, mapClaudeMessage } from "../providers/claude/event-mapper.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import type { AgentProvider } from "../providers/provider.ts";
import type { WorkspaceWatcher } from "../workspace.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";
let cwd = "";

beforeAll(async () => {
  cwd = await mkdtemp(join(tmpdir(), "somic-background-task-"));
});
afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
});

function watcherFactory(): WorkspaceWatcher {
  return { async stop() {} };
}

async function drain(stream: AsyncGenerator<AgentEventEnvelope>): Promise<AgentEventEnvelope[]> {
  const out: AgentEventEnvelope[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

function providerOf(items: readonly NormalizedEvent[]): AgentProvider {
  return {
    id: "claude",
    run() {
      async function* events(): AsyncGenerator<NormalizedEvent> {
        for (const item of items) yield item;
      }
      return { events: events(), async interrupt() {} };
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("runAgentTurn — Claude background tasks", () => {
  // A background Task returns its tool_result at once and keeps running. Tool
  // calls it opens afterwards are scoped to it, so its end — completed or
  // failed — must release them, or the root's idle timer stays held off.
  const backgroundTaskCases: Array<{ name: string; end: NormalizedEvent }> = [
    {
      name: "a stopped background Claude Task releases tool calls it started after returning",
      // The notification names the task by its own id, not the spawning call's.
      end: { type: "subagent.completed", subagentId: "task-1", toolUseId: "toolu_task", agentName: "" },
    },
    {
      name: "a failed background Claude Task releases tool calls it started after returning",
      end: {
        type: "subagent.errored",
        subagentId: "task-1",
        toolUseId: "toolu_task",
        agentName: "",
        message: "failed",
      },
    },
  ];
  for (const backgroundCase of backgroundTaskCases) {
    test(backgroundCase.name, async () => {
      const ac = new AbortController();
      let interrupted = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const provider = {
        id: "claude" as const,
        run() {
          async function* events(): AsyncGenerator<NormalizedEvent> {
            yield { type: "session.started", provider: "claude", providerSessionId: "sdk-sub" };
            yield { type: "tool_use", toolName: "Task", toolUseId: "toolu_task", input: {} };
            yield { type: "tool_result", toolUseId: "toolu_task", output: "running in background", isError: false };
            yield { type: "tool_use", toolName: "Bash", toolUseId: "toolu_inner", input: {}, subagentId: "toolu_task" };
            yield backgroundCase.end;
            await gate;
          }
          return {
            events: events(),
            async interrupt() {
              interrupted = true;
              release();
            },
          };
        },
      } satisfies AgentProvider;
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd,
        prompt: "p",
        abortSignal: ac.signal,
        provider,
        watcherFactory,
        idleTimeoutMs: 20,
      });
      const eventsPromise = drain(turn.events);
      await sleep(120);
      const abortedByIdle = interrupted;
      ac.abort();
      await eventsPromise;
      const done = await turn.done;
      expect(abortedByIdle).toBe(true);
      expect(done.error?.message).toContain("no progress");
    });
  }

  // A failed Task whose notification carries no summary still names a cause:
  // the status itself, never an empty string. (A `stopped` one now closes as
  // completed, so this case uses `failed`.)
  test("a failed Task notification with no summary carries the status, never an empty cause", async () => {
    const state = createClaudeEventMapState();
    mapClaudeMessage({ type: "system", subtype: "init", session_id: "cause-chain", uuid: "u" } as never, state);
    const items: NormalizedEvent[] = [
      { type: "session.started", provider: "claude", providerSessionId: "cause-chain" },
      ...mapClaudeMessage(
        {
          type: "system",
          subtype: "task_started",
          task_id: "task-cause",
          description: "Fix the hero section",
          session_id: "cause-chain",
          uuid: "u",
        } as never,
        state,
      ),
      ...mapClaudeMessage(
        {
          type: "system",
          subtype: "task_notification",
          task_id: "task-cause",
          status: "failed",
          output_file: "out",
          summary: "   ",
          session_id: "cause-chain",
          uuid: "u",
        } as never,
        state,
      ),
      { type: "session.completed" },
    ];
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider: providerOf(items),
      cwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      watcherFactory,
    });
    const events = await drain(turn.events);
    await turn.done;
    const envelope = events.find(
      (event) => event.content?.type === "sub_agent" && (event.content as { kind?: string }).kind === "errored",
    );
    expect((envelope?.content as { failureCause?: string } | undefined)?.failureCause).toBe("failed");
  });

  test("a background shell that exits non-zero or is stopped closes its row and records no failure", async () => {
    const state = createClaudeEventMapState();
    const shell = (taskId: string, status: string) => [
      ...mapClaudeMessage(
        {
          type: "system",
          subtype: "task_started",
          task_id: taskId,
          tool_use_id: `toolu_${taskId}`,
          description: `Background task ${taskId}`,
          is_backgrounded: true,
          task_type: "local_bash",
          session_id: "cause-chain",
          uuid: "u",
        } as never,
        state,
      ),
      ...mapClaudeMessage(
        {
          type: "system",
          subtype: "task_notification",
          task_id: taskId,
          tool_use_id: `toolu_${taskId}`,
          status,
          output_file: "out",
          summary: "Background command failed with exit code 3",
          session_id: "cause-chain",
          uuid: "u",
        } as never,
        state,
      ),
    ];
    const items: NormalizedEvent[] = [
      { type: "session.started", provider: "claude", providerSessionId: "cause-chain" },
      ...shell("b-failed", "failed"),
      ...shell("b-stopped", "stopped"),
      { type: "session.completed" },
    ];
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider: providerOf(items),
      cwd,
      prompt: "hello",
      abortSignal: new AbortController().signal,
      watcherFactory,
    });
    const events = await drain(turn.events);
    await turn.done;
    const subAgentKinds = events
      .filter((event) => event.content?.type === "sub_agent")
      .map((event) => {
        const content = event.content as { kind: string; subagentId: string };
        return [content.subagentId, content.kind];
      });
    expect(subAgentKinds).toEqual([
      ["b-failed", "started"],
      ["b-failed", "completed"],
      ["b-stopped", "started"],
      ["b-stopped", "completed"],
    ]);
    expect(events.filter((event) => event.message_type === "error")).toHaveLength(0);
  });

  // A resumed Claude process reports, before its own init, background work an
  // earlier process left unfinished (real CLI 2.1.293 lines in the fixture).
  // In a new turn the earlier turn's interruption already shows the loss, so no
  // row; in a dropped run resumed inside the same turn, the row it started is
  // still open and closes as failed.
  for (const continuesDroppedRun of [false, true]) {
    test(`work lost with an earlier process ${continuesDroppedRun ? "closes its row when the same turn resumes a dropped run" : "adds no failure row to a new turn"}`, async () => {
      const state = createClaudeEventMapState();
      const raw = await readFile(
        join(
          import.meta.dir,
          "..",
          "providers",
          "claude",
          "__tests__",
          "fixtures",
          "claude-resumed-lost-task-events.jsonl",
        ),
        "utf8",
      );
      const items: NormalizedEvent[] = [
        ...raw
          .split("\n")
          .filter(Boolean)
          .flatMap((line) => mapClaudeMessage(JSON.parse(line), state)),
        ...mapClaudeMessage({ type: "system", subtype: "init", session_id: "resumed", uuid: "u" } as never, state),
        { type: "session.completed" },
      ];
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: "resumed",
        provider: providerOf(items),
        cwd,
        prompt: "Continue.",
        abortSignal: new AbortController().signal,
        watcherFactory,
        continuesDroppedRun,
      });
      const events = await drain(turn.events);
      const done = await turn.done;
      expect(done.error).toBeNull();
      const rows = events
        .filter((event) => event.content?.type === "sub_agent")
        .map((event) => {
          const content = event.content as { kind: string; subagentId: string; failureCause?: string };
          return [content.subagentId, content.kind, content.failureCause];
        });
      expect(rows).toEqual(
        continuesDroppedRun
          ? [
              [
                "a0708f76a9a11ae26",
                "errored",
                'Background agent "sleepy check" didn\'t finish before the previous session ended',
              ],
              [
                "b189qt750",
                "errored",
                "Orphaned by a previous Claude Code process exit and reported in an aggregate summary.",
              ],
              [
                "bpdvz2og8",
                "errored",
                "Orphaned by a previous Claude Code process exit and reported in an aggregate summary.",
              ],
            ]
          : [],
      );
    });
  }
});
