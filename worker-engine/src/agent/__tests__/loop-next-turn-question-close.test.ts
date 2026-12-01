import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEventEnvelope, FileWritePayload } from "../../shared/types/events.ts";
import { QUESTION_NEXT_TURN_TOOL_RESULT, SOMIC_QUESTION_TOOL } from "../capabilities/question-tool.ts";
import { SOMIC_TRENDS_SUBMIT_TOOL } from "../capabilities/trends-submit-draft.ts";
import { runAgentTurn } from "../loop.ts";
import type { AgentProvider } from "../providers/provider.ts";
import type { WorkspaceWatcher } from "../workspace.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";

function fakeWatcher(): (cwd: string, onFileWrite: (event: FileWritePayload) => void) => WorkspaceWatcher {
  return () => ({ async stop() {} });
}

async function drain(stream: AsyncGenerator<AgentEventEnvelope>): Promise<AgentEventEnvelope[]> {
  const out: AgentEventEnvelope[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTempRoot<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), "somic-question-close-"));
  try {
    return await run(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

describe("runAgentTurn: next-turn question close", () => {
  test.each([
    SOMIC_QUESTION_TOOL,
    SOMIC_TRENDS_SUBMIT_TOOL,
  ])("completes a sandbox next-turn question from %s when provider cleanup rejects", async (questionTool) => {
    await withTempRoot(async (cwd) => {
      let interruptCalls = 0;
      let releaseProvider!: () => void;
      const providerClosed = new Promise<void>((resolve) => {
        releaseProvider = resolve;
      });
      const provider: AgentProvider = {
        id: "claude",
        run() {
          return {
            events: (async function* () {
              yield { type: "tool_use", toolName: questionTool, toolUseId: "question-1", input: {} } as const;
              yield {
                type: "tool_result",
                toolUseId: "question-1",
                output: [{ type: "text", text: QUESTION_NEXT_TURN_TOOL_RESULT }],
                isError: false,
              } as const;
              yield { type: "message", role: "assistant", text: "I’m waiting for your choice." } as const;
              yield { type: "session.completed" } as const;
              await providerClosed;
            })(),
            async interrupt() {
              interruptCalls++;
              releaseProvider();
              throw new Error("provider could not confirm exit");
            },
          };
        },
      };
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        provider,
        sandbox: {} as never,
        cwd,
        prompt: "ask before continuing",
        abortSignal: new AbortController().signal,
        watcherFactory: fakeWatcher(),
      });

      const events = await drain(turn.events);
      const done = await turn.done;

      expect(interruptCalls).toBe(1);
      expect(events).toContainEqual(
        expect.objectContaining({
          message_type: "message",
          content: expect.objectContaining({ text: "I’m waiting for your choice." }),
        }),
      );
      expect(events.some((event) => event.message_type === "error")).toBe(false);
      expect(done.error).toBeNull();
      expect(done.settlement).toEqual({
        productOutcome: "completed",
        safetyGuardOutcome: "clear",
        providerOperational: { observed: true, runStarted: true, failureKind: null },
      });
    });
  });

  test.each([
    ["a sandbox turn whose Read result exactly matches the question result", true, "Read"],
    ["a host turn with a next-turn question", false, SOMIC_QUESTION_TOOL],
  ])("does not close %s", async (_case, sandboxed, toolName) => {
    await withTempRoot(async (cwd) => {
      let interruptCalls = 0;
      let releaseProvider!: () => void;
      const providerClosed = new Promise<void>((resolve) => {
        releaseProvider = resolve;
      });
      const provider: AgentProvider = {
        id: "claude",
        run() {
          return {
            events: (async function* () {
              yield { type: "tool_use", toolName, toolUseId: "tool-1", input: {} } as const;
              yield {
                type: "tool_result",
                toolUseId: "tool-1",
                output: QUESTION_NEXT_TURN_TOOL_RESULT,
                isError: false,
              } as const;
              yield { type: "session.completed" } as const;
              await providerClosed;
            })(),
            async interrupt() {
              interruptCalls++;
              releaseProvider();
            },
          };
        },
      };
      const turn = runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        provider,
        ...(sandboxed ? { sandbox: {} as never } : {}),
        cwd,
        prompt: "keep waiting",
        abortSignal: new AbortController().signal,
        watcherFactory: fakeWatcher(),
      });
      const eventsPromise = drain(turn.events);

      await sleep(0);
      await sleep(0);
      let doneResolved = false;
      void turn.done.then(() => {
        doneResolved = true;
      });
      await sleep(0);
      expect(interruptCalls).toBe(0);
      expect(doneResolved).toBe(false);

      releaseProvider();
      await eventsPromise;
      expect((await turn.done).settlement.productOutcome).toBe("completed");
      expect(interruptCalls).toBe(0);
    });
  });
});
