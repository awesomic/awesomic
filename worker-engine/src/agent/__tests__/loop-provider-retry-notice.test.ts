/**
 * agent/loop.ts — what a provider's mid-turn retry notice does to the turn.
 *
 * These cases take a per-run `mkdtemp` root, so they are runner-safe and
 * claimed in `scripts/ci-test-suites.ts`.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEventEnvelope, FileWritePayload } from "../../shared/types/events.ts";
import { runAgentTurn } from "../loop.ts";
import { mapCodexJsonEvent } from "../providers/codex/event-mapper.ts";
import type { AgentProvider } from "../providers/provider.ts";
import type { WorkspaceWatcher } from "../workspace.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";
let cwd = "";

beforeAll(async () => {
  cwd = await mkdtemp(join(tmpdir(), "somic-retry-notice-"));
});
afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
});

function fakeWatcher(): {
  factory: (cwd: string, onFileWrite: (e: FileWritePayload) => void) => WorkspaceWatcher;
  stops: number;
} {
  let stops = 0;
  return {
    factory: () => ({
      async stop() {
        stops++;
      },
    }),
    get stops() {
      return stops;
    },
  };
}

async function drain(stream: AsyncGenerator<AgentEventEnvelope>): Promise<AgentEventEnvelope[]> {
  const out: AgentEventEnvelope[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("runAgentTurn — provider retry notices", () => {
  /**
   * Live capture, codex-cli 0.162.0 against a proxy that sends one byte then goes
   * silent (`stream_idle_timeout_ms=3000`, `stream_max_retries=2`):
   *
   *   {"type":"error","message":"Reconnecting... 1/2 (stream disconnected before completion: idle timeout waiting for SSE)"}
   *   {"type":"error","message":"Reconnecting... 2/2 (stream disconnected before completion: idle timeout waiting for SSE)"}
   *   {"type":"error","message":"stream disconnected before completion: idle timeout waiting for SSE"}
   *   {"type":"turn.failed","error":{"message":"stream disconnected before completion: idle timeout waiting for SSE"}}
   *
   * Mapping the first two to a terminal `session.error` ended the turn AND set
   * `terminalEventProvisional`, after which `resetIdleTimer()` returns early for
   * the rest of the turn. A CLI that reconnected and then stayed silent therefore
   * ran with the no-progress check disarmed — until Stop or the 24-hour ceiling.
   */
  test("a Codex reconnect notice leaves the no-progress check armed", async () => {
    const w = fakeWatcher();
    const ac = new AbortController();
    let releaseCli!: () => void;
    const cliSilence = new Promise<void>((resolve) => {
      releaseCli = resolve;
    });
    const reconnect = mapCodexJsonEvent({
      type: "error",
      message: "Reconnecting... 1/2 (stream disconnected before completion: idle timeout waiting for SSE)",
    });
    const provider = {
      id: "codex" as const,
      run() {
        async function* events() {
          yield { type: "session.started" as const, provider: "codex" as const, providerSessionId: "codex-reconnect" };
          for (const event of reconnect) yield event;
          // The CLI is silent behind its retry and never speaks again.
          await cliSilence;
        }
        return {
          events: events(),
          async interrupt() {
            releaseCli();
          },
        };
      },
    } satisfies AgentProvider;

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd,
      prompt: "build the landing page",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
      idleTimeoutMs: 20,
    });
    const drained = drain(turn.events);
    const outcome = await Promise.race([
      turn.done.then(() => "ended" as const),
      sleep(400).then(() => "still-running" as const),
    ]);
    // Always release the generator so a regression fails with a message, not a timeout.
    ac.abort();
    releaseCli();
    const events = await drained;
    const done = await turn.done;

    expect(outcome).toBe("ended");
    expect(done.settlement.providerOperational.failureKind).toBe("no_progress");
    expect(done.error?.message).toContain("no progress");
    // The retry is a diagnostic, not transcript content the user has to read.
    expect(events.map((event) => event.message_type)).toEqual(["lifecycle", "error"]);
    expect((events.at(-1)?.content as { message?: string }).message).toContain("no progress");
  });

  /**
   * Answers "is the CLI's 5-minute stream idle timeout still enough?" without
   * raising it: each retry is itself a sign of life, so it re-arms Studio's
   * no-progress check. A pool that holds a turn in line far longer than one idle
   * window survives on retries alone, and the turn still ends once they stop.
   */
  test("repeated Codex reconnect notices carry a wait past several idle windows", async () => {
    const w = fakeWatcher();
    const ac = new AbortController();
    const IDLE_WINDOW_MS = 100;
    let releaseCli!: () => void;
    const cliSilence = new Promise<void>((resolve) => {
      releaseCli = resolve;
    });
    const provider = {
      id: "codex" as const,
      run() {
        async function* events() {
          yield { type: "session.started" as const, provider: "codex" as const, providerSessionId: "codex-queued" };
          // Each retry lands inside one idle window, and four of them span more
          // than two windows end to end.
          for (let attempt = 1; attempt <= 4; attempt++) {
            await sleep(IDLE_WINDOW_MS * 0.6);
            yield* mapCodexJsonEvent({
              type: "error",
              message: `Reconnecting... ${attempt}/10 (stream disconnected before completion: idle timeout waiting for SSE)`,
            });
          }
          // The pool never frees an account and the CLI gives up speaking.
          await cliSilence;
        }
        return {
          events: events(),
          async interrupt() {
            releaseCli();
          },
        };
      },
    } satisfies AgentProvider;

    const startedAt = Date.now();
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd,
      prompt: "build the landing page",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
      idleTimeoutMs: IDLE_WINDOW_MS,
    });
    const drained = drain(turn.events);
    const outcome = await Promise.race([
      turn.done.then(() => "ended" as const),
      sleep(IDLE_WINDOW_MS * 12).then(() => "still-running" as const),
    ]);
    ac.abort();
    releaseCli();
    await drained;
    const done = await turn.done;
    const elapsedMs = Date.now() - startedAt;

    expect(outcome).toBe("ended");
    // The turn outlived more than two whole idle windows, and nothing but the
    // retries kept it alive.
    expect(elapsedMs).toBeGreaterThan(IDLE_WINDOW_MS * 2);
    expect(done.settlement.providerOperational.failureKind).toBe("no_progress");
  });

  /**
   * The CLI's give-up after the last retry drops the `Reconnecting...` prefix
   * (same capture), and that one really is the end of the turn. Narrowing to the
   * prefix must not swallow it.
   */
  test("the Codex stream give-up after the last retry still ends the turn", async () => {
    const w = fakeWatcher();
    const ac = new AbortController();
    const provider = {
      id: "codex" as const,
      run() {
        async function* events() {
          yield { type: "session.started" as const, provider: "codex" as const, providerSessionId: "codex-giveup" };
          yield* mapCodexJsonEvent({
            type: "error",
            message: "Reconnecting... 2/2 (stream disconnected before completion: idle timeout waiting for SSE)",
          });
          yield* mapCodexJsonEvent({
            type: "error",
            message: "stream disconnected before completion: idle timeout waiting for SSE",
          });
        }
        return {
          events: events(),
          async interrupt() {},
        };
      },
    } satisfies AgentProvider;

    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd,
      prompt: "build the landing page",
      abortSignal: ac.signal,
      provider,
      watcherFactory: w.factory,
      idleTimeoutMs: 5_000,
    });
    const events = await drain(turn.events);
    const done = await turn.done;

    expect(events.map((event) => event.message_type)).toEqual(["lifecycle", "error"]);
    expect((events.at(-1)?.content as { message?: string }).message).toBe(
      "stream disconnected before completion: idle timeout waiting for SSE",
    );
    expect(done.settlement.productOutcome).toBe("failed");
  });
});
