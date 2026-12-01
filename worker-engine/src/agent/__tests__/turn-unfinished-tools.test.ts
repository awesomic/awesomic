/**
 * A tool call in flight when the turn is stopped (a long `run_agent`, any MCP
 * call) gets a persisted terminal result, so its card stops showing "running"
 * — on every provider, because the loop owns the bookkeeping.
 */

import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, FileWritePayload } from "@/shared/types/events.ts";
import { runAgentTurn } from "../loop.ts";
import { questionToolCallKey } from "../next-turn-question-close.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts } from "../providers/provider.ts";
import {
  TOOL_STOPPED_RESULT,
  TOOL_SUBAGENT_ENDED_RESULT,
  TOOL_TURN_ENDED_RESULT,
  TurnToolCallLedger,
  unfinishedToolResults,
} from "../turn-unfinished-tools.ts";
import type { WorkspaceWatcher } from "../workspace.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const noWatcher = (_cwd: string, _onFileWrite: (e: FileWritePayload) => void): WorkspaceWatcher => ({
  async stop() {},
});

function provider(id: AgentProvider["id"], events: (opts: ProviderRunOpts) => AsyncIterable<NormalizedEvent>) {
  return {
    id,
    run(opts: ProviderRunOpts) {
      return {
        events: events(opts),
        async interrupt() {
          opts.abortSignal.dispatchEvent(new Event("abort"));
        },
      };
    },
  } satisfies AgentProvider;
}

async function drain(turn: ReturnType<typeof runAgentTurn>): Promise<AgentEventEnvelope[]> {
  const envelopes: AgentEventEnvelope[] = [];
  for await (const env of turn.events) envelopes.push(env);
  await turn.done;
  return envelopes;
}

describe("unfinishedToolResults", () => {
  test("settles each unfinished call as an error result linked to its tool_use row", () => {
    const outstanding = new Map([
      ["root::call-1", { toolUseId: "call-1", subagentId: null }],
      ["child::call-2", { toolUseId: "call-2", subagentId: "child" }],
    ]);
    const results = unfinishedToolResults(outstanding, new Map([["root::call-1", "row-1"]]), TOOL_STOPPED_RESULT);
    expect(results).toEqual([
      {
        content: { type: "tool_result", toolUseId: "call-1", output: TOOL_STOPPED_RESULT, isError: true },
        parentId: "row-1",
        subagentId: null,
      },
      {
        content: {
          type: "tool_result",
          toolUseId: "call-2",
          output: TOOL_STOPPED_RESULT,
          isError: true,
          subagentId: "child",
        },
        parentId: null,
        subagentId: "child",
      },
    ]);
  });
});

describe("TurnToolCallLedger", () => {
  const key = (subagentId: string | undefined, toolUseId: string) => questionToolCallKey(subagentId, toolUseId);

  test("tracks open calls, settles a stopped or failed sub-agent's own, and settles the rest at turn end once", () => {
    const ledger = new TurnToolCallLedger();
    ledger.opened(key(undefined, "root-1"), { toolUseId: "root-1", subagentId: null }, "row-root");
    ledger.opened(key("child-a", "a-1"), { toolUseId: "a-1", subagentId: "child-a" }, "row-a");
    ledger.opened(key("child-b", "b-1"), { toolUseId: "b-1", subagentId: "child-b" }, "row-b");
    ledger.opened(key("child-c", "c-1"), { toolUseId: "c-1", subagentId: "child-c" }, "row-c");
    expect(ledger.size).toBe(4);
    expect(ledger.rowOf(key("child-a", "a-1"))).toBe("row-a");

    expect(
      ledger.settleSubagent("child-a", "Stopped").map((r) => [r.parentId, (r.content as { output: string }).output]),
    ).toEqual([["row-a", TOOL_STOPPED_RESULT]]);
    expect(
      ledger.settleSubagent("child-b", "quota exceeded").map((r) => (r.content as { output: string }).output),
    ).toEqual([TOOL_SUBAGENT_ENDED_RESULT]);
    ledger.dropSubagent("child-c");
    expect(ledger.size).toBe(1);
    expect(ledger.settleSubagent("child-a", "Stopped")).toEqual([]);

    expect(ledger.settleAll(false).map((r) => (r.content as { output: string }).output)).toEqual([
      TOOL_TURN_ENDED_RESULT,
    ]);
    expect(ledger.settleAll(true)).toEqual([]);
    expect(ledger.size).toBe(0);
  });
});

describe("a stopped turn settles its in-flight tool calls", () => {
  for (const id of [
    "claude",
    "codex",
    "opencode",
  ] as const) {
    test(`${id}: the run_agent call in flight at Stop gets a terminal result`, async () => {
      const stop = new AbortController();
      const root = provider(id, () =>
        (async function* () {
          yield { type: "session.started", provider: id, providerSessionId: "root" } as NormalizedEvent;
          yield {
            type: "tool_use",
            toolName: "mcp__agents__run_agent",
            toolUseId: "call-1",
            input: { agent: "codex", prompt: "x" },
          };
          // Stop while the tool runs; the interrupted provider then ends its stream without a result.
          stop.abort();
          await Bun.sleep(0);
        })(),
      );
      const envelopes = await drain(
        runAgentTurn({
          sessionId: SESSION_ID,
          sdkSessionId: null,
          cwd: "/tmp/unfinished-tools",
          prompt: "go",
          abortSignal: stop.signal,
          provider: root,
          watcherFactory: noWatcher,
        }),
      );
      const toolUse = envelopes.find((env) => env.message_type === "tool_use");
      const result = envelopes.find((env) => env.message_type === "tool_result");
      expect(result?.content).toEqual({
        type: "tool_result",
        toolUseId: "call-1",
        output: TOOL_STOPPED_RESULT,
        isError: true,
      });
      expect(result?.parent_id).toBe(toolUse?.id ?? "missing");
    });
  }

  test("a turn that completes normally adds no synthetic results", async () => {
    const root = provider("claude", () =>
      (async function* () {
        yield { type: "tool_use", toolName: "Read", toolUseId: "r1", input: { file_path: "a" } } as NormalizedEvent;
        yield { type: "tool_result", toolUseId: "r1", output: "ok", isError: false };
        yield { type: "session.completed" };
      })(),
    );
    const envelopes = await drain(
      runAgentTurn({
        sessionId: SESSION_ID,
        sdkSessionId: null,
        cwd: "/tmp/unfinished-tools",
        prompt: "go",
        abortSignal: new AbortController().signal,
        provider: root,
        watcherFactory: noWatcher,
      }),
    );
    expect(envelopes.filter((env) => env.message_type === "tool_result")).toHaveLength(1);
  });
});
