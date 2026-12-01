/**
 * agent/loop.ts — how a personal Claude limit ends the turn.
 *
 * This case takes a per-run `mkdtemp` root and is claimed in
 * `scripts/ci-test-suites.ts`.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import { runAgentTurn } from "../loop.ts";
import { createClaudeEventMapState, mapClaudeMessage } from "../providers/claude/event-mapper.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts } from "../providers/provider.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";
let cwd = "";

beforeAll(async () => {
  cwd = await mkdtemp(join(tmpdir(), "somic-provider-limit-"));
});
afterAll(async () => {
  await rm(cwd, { recursive: true, force: true });
});

function fakeProvider(events: readonly NormalizedEvent[]): AgentProvider {
  return {
    id: "claude",
    run(opts: ProviderRunOpts) {
      return {
        events: (async function* () {
          for (const event of events) yield event;
        })(),
        async interrupt() {
          opts.abortSignal.dispatchEvent(new Event("abort"));
        },
      };
    },
  };
}

async function drain(stream: AsyncGenerator<AgentEventEnvelope>): Promise<AgentEventEnvelope[]> {
  const envelopes: AgentEventEnvelope[] = [];
  for await (const envelope of stream) envelopes.push(envelope);
  return envelopes;
}

/**
 * What Claude Code streams when an API call fails before any inference: the
 * notice it fabricates as an assistant message carrying `error`, then the
 * failed result repeating that notice.
 */
function claudeApiFailure(error: string, notice: string): NormalizedEvent[] {
  const state = createClaudeEventMapState();
  return [
    ...mapClaudeMessage(
      {
        type: "assistant",
        parent_tool_use_id: null,
        uuid: "api-error-notice",
        session_id: "s",
        error,
        message: {
          id: "msg-api-error",
          model: "<synthetic>",
          content: [{ type: "text", text: notice }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      } as never,
      state,
    ),
    ...mapClaudeMessage(
      { type: "result", subtype: "success", is_error: true, result: notice, session_id: "s" } as never,
      state,
    ),
  ];
}

describe("runAgentTurn — personal provider limit", () => {
  test("ends a personal Claude turn as a provider limit", async () => {
    // Real Claude Code order: the notice classified by its `rate_limit` kind
    // first, then the prose result. The prose itself names no limit, so only
    // the typed kind can classify it.
    const provider = fakeProvider([
      {
        type: "session.error",
        message: "You've hit your session limit · resets 12:20am (UTC)",
        recoverable: true,
        providerOrigin: true,
        providerAuthErrorCode: "provider_limit",
      },
      {
        type: "session.error",
        message: "You've hit your session limit · resets 12:20am (UTC)",
        recoverable: true,
        providerOrigin: true,
      },
    ]);
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider,
      watcherFactory: () => ({ async stop() {} }),
      model: "claude-sonnet-4-6",
      providerAuth: {
        source: "user_subscription",
        provider: "claude",
        providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-private-token" },
        redactionValues: [],
      },
    });

    await drain(turn.events);
    const done = await turn.done;

    expect(done.error).toMatchObject({ code: "provider_limit" });
  });

  test("hands each usage report of a personal Claude turn to its account recorder", async () => {
    const windows = {
      primary: { used_percent: 23, window_duration_mins: 300, resets_at: 1_800_000_000 },
      secondary: { used_percent: 41, window_duration_mins: 10_080, resets_at: 1_800_400_000 },
    };
    const recorded: unknown[] = [];
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider: fakeProvider([
        { type: "provider.usage_windows", windows },
        { type: "session.completed", model: "claude-sonnet-4-6" },
      ]),
      watcherFactory: () => ({ async stop() {} }),
      model: "claude-sonnet-4-6",
      providerAuth: {
        source: "user_subscription",
        provider: "claude",
        providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-private-token" },
        redactionValues: [],
        recordUsageWindows: (reported) => recorded.push(reported),
      },
    });

    await drain(turn.events);
    expect((await turn.done).error).toBeNull();
    expect(recorded).toEqual([windows]);
  });

  test("shows a Claude Code API failure notice once, as the turn's error and never as an agent reply", async () => {
    const notice =
      "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access";
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider: fakeProvider(claudeApiFailure("oauth_org_not_allowed", notice)),
      watcherFactory: () => ({ async stop() {} }),
      model: "claude-sonnet-4-6",
    });

    const envelopes = await drain(turn.events);
    await turn.done;

    expect(envelopes.filter((envelope) => envelope.message_type === "message")).toEqual([]);
    const errors = envelopes.filter((envelope) => envelope.message_type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.content).toMatchObject({ message: notice });
  });

  test("names a personal Claude account its organization blocked, keeping the provider's notice once", async () => {
    const notice =
      "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access";
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider: fakeProvider(claudeApiFailure("oauth_org_not_allowed", notice)),
      watcherFactory: () => ({ async stop() {} }),
      model: "claude-sonnet-4-6",
      providerAuth: {
        source: "user_subscription",
        provider: "claude",
        providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-private-token" },
        redactionValues: [],
      },
    });

    const envelopes = await drain(turn.events);
    const done = await turn.done;

    expect(done.error).toMatchObject({ code: "org_access_disabled" });
    expect(envelopes.filter((envelope) => envelope.message_type === "message")).toEqual([]);
    const errors = envelopes.filter((envelope) => envelope.message_type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.content).toMatchObject({ message: notice });
  });

  test("still classifies a personal Claude limit whose notice names no limit", async () => {
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      cwd,
      prompt: "p",
      abortSignal: new AbortController().signal,
      provider: fakeProvider(claudeApiFailure("rate_limit", "You've hit your session limit · resets 12:20am (UTC)")),
      watcherFactory: () => ({ async stop() {} }),
      model: "claude-sonnet-4-6",
      providerAuth: {
        source: "user_subscription",
        provider: "claude",
        providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-private-token" },
        redactionValues: [],
      },
    });

    const envelopes = await drain(turn.events);
    const done = await turn.done;

    expect(done.error).toMatchObject({ code: "provider_limit" });
    expect(envelopes.filter((envelope) => envelope.message_type === "message")).toEqual([]);
  });
});
