import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NormalizedEvent } from "../../normalized-event.ts";
import {
  hostCodexRolloutScriptRunner,
  parseCodexRolloutContextOutput,
  readCodexRolloutContextTokens,
  withCodexContextObservation,
} from "../rollout-context.ts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A rollout shaped like Codex's own: response items plus one `token_count` per request. */
function writeRollout(home: string, threadId: string, lastInputTokens: number[], mtimeSeconds: number): void {
  const dir = join(home, "sessions", "2026", "10", "08");
  mkdirSync(dir, { recursive: true });
  const lines = lastInputTokens.flatMap((input, index) => [
    { type: "response_item", payload: { type: "message", role: "assistant", content: `reply ${index}` } },
    {
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          // The thread's running sum: what `codex exec --json` reports, never the size.
          total_token_usage: { input_tokens: input * (index + 1) * 10, cached_input_tokens: 0, output_tokens: 1 },
          last_token_usage: { input_tokens: input, cached_input_tokens: input - 100, output_tokens: 1 },
          model_context_window: 1_050_000,
        },
      },
    },
  ]);
  const file = join(dir, `rollout-2026-10-08T00-00-00-${threadId}.jsonl`);
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  utimesSync(file, mtimeSeconds, mtimeSeconds);
}

function codexHome(): string {
  const home = mkdtempSync(join(tmpdir(), "codex-rollout-context-"));
  homes.push(home);
  return home;
}

describe("readCodexRolloutContextTokens", () => {
  test("reports the thread's last request input, not its running total", async () => {
    const home = codexHome();
    writeRollout(home, "thread-a", [40_000, 120_000, 178_800], 1_000);

    await expect(
      readCodexRolloutContextTokens({ run: hostCodexRolloutScriptRunner, codexHome: home, threadId: "thread-a" }),
    ).resolves.toBe(178_800);
  });

  // A spawned sub-agent writes its own, newer rollout; its window is not the parent's.
  test("reads the named thread even when another thread's rollout is newer", async () => {
    const home = codexHome();
    writeRollout(home, "thread-a", [90_000], 1_000);
    writeRollout(home, "thread-child", [600_000], 2_000);

    await expect(
      readCodexRolloutContextTokens({ run: hostCodexRolloutScriptRunner, codexHome: home, threadId: "thread-a" }),
    ).resolves.toBe(90_000);
    await expect(
      readCodexRolloutContextTokens({ run: hostCodexRolloutScriptRunner, codexHome: home, threadId: null }),
    ).resolves.toBe(600_000);
  });

  test("a missing rollout, a failed runner, or malformed output yields null", async () => {
    const home = codexHome();
    await expect(
      readCodexRolloutContextTokens({ run: hostCodexRolloutScriptRunner, codexHome: home, threadId: "absent" }),
    ).resolves.toBeNull();
    await expect(
      readCodexRolloutContextTokens({
        run: async () => {
          throw new Error("sandbox gone");
        },
        codexHome: home,
        threadId: "x",
      }),
    ).resolves.toBeNull();
    expect(parseCodexRolloutContextOutput("not json")).toBeNull();
    expect(parseCodexRolloutContextOutput('{"context_tokens":-5}')).toBeNull();
    expect(parseCodexRolloutContextOutput('{"context_tokens":1.5}')).toBeNull();
  });
});

describe("withCodexContextObservation", () => {
  async function run(events: NormalizedEvent[], read: (threadId: string | null) => Promise<number | null>) {
    async function* source() {
      yield* events;
    }
    const out: NormalizedEvent[] = [];
    for await (const event of withCodexContextObservation(source(), read)) out.push(event);
    return out;
  }

  test("appends the observation for the turn's own thread after a completed turn", async () => {
    const asked: Array<string | null> = [];
    const out = await run(
      [
        { type: "session.started", provider: "codex", providerSessionId: "thread-a" },
        { type: "session.completed", model: "gpt-5.5" },
      ],
      async (threadId) => {
        asked.push(threadId);
        return 42_000;
      },
    );

    expect(asked).toEqual(["thread-a"]);
    expect(out.at(-1)).toEqual({ type: "context.observed", contextTokens: 42_000 });
  });

  test("a turn that did not complete reports nothing and never reads", async () => {
    let reads = 0;
    const out = await run([{ type: "session.error", message: "boom", recoverable: true }], async () => {
      reads += 1;
      return 1;
    });

    expect(reads).toBe(0);
    expect(out.some((event) => event.type === "context.observed")).toBe(false);
  });
});
