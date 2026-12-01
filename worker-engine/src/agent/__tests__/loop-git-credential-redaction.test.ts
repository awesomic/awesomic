/**
 * agent/loop.ts — the turn's GitHub token never reaches the saved chat.
 *
 * The token rides the agent's environment (`GH_TOKEN`), so a plain `env` in the
 * shell prints it. Measured locally on a Cursor turn: the raw token landed in
 * the persisted tool result. Every provider event is masked in the loop before
 * it is persisted to the chat or published to viewers.
 */

import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import { REDACTED_GIT_CREDENTIAL, runAgentTurn } from "../loop.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts, ProviderRunResult } from "../providers/provider.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000702";
const TOKEN = "gho_0123456789abcdefghijklmnopqrstuvwxyz";

/**
 * The provider these Cursor-shaped turns run on. The open-source edition has no Cursor (its loop
 * branch is a stub there), so its copy runs the same turn on Codex.
 */
const TURN_PROVIDER: AgentProvider["id"] = (
  [
    "codex",
  ] as const
)[0];

function stderrThrowingProvider(): AgentProvider {
  return {
    id: "codex",
    run(): ProviderRunResult {
      async function* events(): AsyncIterable<NormalizedEvent> {
        yield { type: "session.started", provider: "codex", providerSessionId: "provider-session-3" };
        // What codex/opencode throw on a non-zero exit: the CLI's stderr, verbatim.
        throw new Error(`codex CLI exited 1: fatal: could not read from remote, GH_TOKEN=${TOKEN}`);
      }
      return { events: events(), async interrupt() {} };
    },
  };
}

function envDumpingProvider(seen: { token: string | null | undefined }): AgentProvider {
  return {
    id: TURN_PROVIDER,
    run(opts: ProviderRunOpts): ProviderRunResult {
      seen.token = opts.gitCredential?.token;
      async function* events(): AsyncIterable<NormalizedEvent> {
        yield { type: "session.started", provider: TURN_PROVIDER, providerSessionId: "provider-session-2" };
        yield { type: "tool_use", toolName: "Shell", toolUseId: "tool-1", input: { command: "env" } };
        yield {
          type: "tool_result",
          toolUseId: "tool-1",
          output: { success: { stdout: `GH_TOKEN=${TOKEN}\nUSER=vercel-sandbox\n`, exitCode: 0 } },
          isError: false,
        };
        yield { type: "message", text: `Your token is ${TOKEN}.` } as NormalizedEvent;
        yield { type: "session.completed" };
      }
      return { events: events(), async interrupt() {} };
    },
  };
}

async function collect(provider: AgentProvider, onDelta?: (text: string) => void): Promise<AgentEventEnvelope[]> {
  const turn = runAgentTurn({
    sessionId: SESSION_ID,
    sdkSessionId: null,
    provider,
    cwd: "/tmp/loop-git-credential-redaction",
    prompt: "show env",
    abortSignal: new AbortController().signal,
    watcherFactory: () => ({ async stop() {} }),
    sandbox: {} as never,
    gitCredential: { token: TOKEN, commitIdentity: { name: "Octo Cat", email: "1+octocat@users.noreply.github.com" } },
    ...(onDelta ? { onMessageDelta: (envelope: { textDelta: string }) => onDelta(envelope.textDelta) } : {}),
  });
  const envelopes: AgentEventEnvelope[] = [];
  for await (const envelope of turn.events) envelopes.push(envelope);
  await turn.done.catch(() => undefined);
  return envelopes;
}

describe("runAgentTurn — the GitHub token is masked in every event", () => {
  test("a provider that throws with the token in its stderr leaves a masked error row", async () => {
    const saved = JSON.stringify(await collect(stderrThrowingProvider()));
    expect(saved).not.toContain(TOKEN);
    expect(saved).toContain(REDACTED_GIT_CREDENTIAL);
  });

  test("the label survives the viewer's own tool-preview mask intact", () => {
    // ui/src/lib/tool-preview-sanitization.ts skips a value that starts with
    // `[REDACTED` followed by a word boundary; an underscore label was masked
    // again and showed as `[REDACTED]]`.
    expect(REDACTED_GIT_CREDENTIAL).toMatch(/^\[REDACTED\b/);
  });

  test("an env dump and a quoted token reach the chat masked, while git still gets the token", async () => {
    const seen: { token: string | null | undefined } = { token: null };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider: envDumpingProvider(seen),
      cwd: "/tmp/loop-git-credential-redaction",
      prompt: "show env",
      abortSignal: new AbortController().signal,
      watcherFactory: () => ({ async stop() {} }),
      sandbox: {} as never,
      gitCredential: {
        token: TOKEN,
        commitIdentity: { name: "Octo Cat", email: "1+octocat@users.noreply.github.com" },
      },
    });
    const envelopes: AgentEventEnvelope[] = [];
    for await (const envelope of turn.events) envelopes.push(envelope);
    await turn.done;

    const saved = JSON.stringify(envelopes);
    expect(seen.token).toBe(TOKEN);
    expect(saved).not.toContain(TOKEN);
    expect(saved).toContain(`GH_TOKEN=${REDACTED_GIT_CREDENTIAL}`);
    expect(saved).toContain(`Your token is ${REDACTED_GIT_CREDENTIAL}.`);
  });

  test("a token split across two delayed deltas never reaches a viewer, even in pieces", async () => {
    const deltas: string[] = [];
    const half = Math.floor(TOKEN.length / 2);
    const provider: AgentProvider = {
      id: TURN_PROVIDER,
      run(): ProviderRunResult {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: TURN_PROVIDER, providerSessionId: "provider-session-5" };
          yield { type: "message.delta", messageId: "m2", textDelta: `token ${TOKEN.slice(0, half)}` };
          // Longer than the 100ms delta throttle, so the halves flush separately.
          await new Promise((resolve) => setTimeout(resolve, 250));
          yield { type: "message.delta", messageId: "m2", textDelta: `${TOKEN.slice(half)} done` };
          await new Promise((resolve) => setTimeout(resolve, 250));
          yield { type: "message", messageId: "m2", text: `token ${TOKEN} done` } as NormalizedEvent;
          yield { type: "session.completed" };
        }
        return { events: events(), async interrupt() {} };
      },
    };
    await collect(provider, (text) => deltas.push(text));
    expect(deltas.length).toBeGreaterThan(1);
    for (const delta of deltas) expect(delta).not.toContain(TOKEN.slice(0, 8));
    expect(deltas.join("")).toContain(`token ${REDACTED_GIT_CREDENTIAL} done`);
  });

  test("live text deltas are masked before they reach viewers", async () => {
    const deltas: string[] = [];
    const provider: AgentProvider = {
      id: TURN_PROVIDER,
      run(): ProviderRunResult {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: TURN_PROVIDER, providerSessionId: "provider-session-4" };
          yield { type: "message.delta", messageId: "m1", textDelta: `token ${TOKEN}` };
          yield { type: "message", text: `token ${TOKEN}` } as NormalizedEvent;
          yield { type: "session.completed" };
        }
        return { events: events(), async interrupt() {} };
      },
    };
    await collect(provider, (text) => deltas.push(text));
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.join("")).not.toContain(TOKEN);
    expect(deltas.join("")).toContain(REDACTED_GIT_CREDENTIAL);
  });
});
