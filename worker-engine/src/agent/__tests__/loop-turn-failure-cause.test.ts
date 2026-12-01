/**
 * agent/loop.ts — the `cause_code` on an error row the LOOP persists.
 *
 * Wire-visible producer/consumer boundary: `agent_messages.content.cause_code`
 * is read by `admin-errors.ts` (COALESCE over the message-regex fallback), by
 * `task-conversation-display.ts` and the chat retry plumbing. Per AGENTS.md it
 * gets its own focused test.
 *
 * Why the loop and not the worker: `queue/agent-turn-execution.ts` treats any
 * loop-persisted `message_type = 'error'` row as the turn's failure event, so
 * the worker skips its own attributed synthetic row. A failure the loop reports
 * is therefore recorded ONLY here — measured unattributed on production
 * 2026-08-13 (issue #1870, path 2).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import { runAgentTurn } from "../loop.ts";
import { captureBillingAlerts } from "../provider-auth/__tests__/billing-alert-capture.ts";
import { ProviderSubscriptionTurnError } from "../provider-auth/errors.ts";
import { STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE } from "../provider-auth/studio-provider-billing.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts, ProviderRunResult } from "../providers/provider.ts";
import { DetachedLogStreamError } from "../providers/provider-output.ts";
import { toPublicAgentEnvelope } from "../public-agent-envelope.ts";
import type { WorkspaceWatcher } from "../workspace.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000701";

function noopWatcherFactory(): WorkspaceWatcher {
  return {
    async stop() {
      /* no watcher work in these tests */
    },
  };
}

function throwingProvider(id: AgentProvider["id"], error: unknown): AgentProvider {
  return {
    id,
    run(opts: ProviderRunOpts): ProviderRunResult {
      async function* events(): AsyncIterable<NormalizedEvent> {
        yield { type: "session.started", provider: id, providerSessionId: "provider-session-1" };
        throw error;
      }
      return {
        events: events(),
        async interrupt() {
          opts.abortSignal.dispatchEvent(new Event("abort"));
        },
      };
    },
  };
}

async function runFailingTurn(
  provider: AgentProvider,
  providerAuthSource?: "studio" | "custom_proxy" | "user_subscription",
): Promise<AgentEventEnvelope[]> {
  const turn = runAgentTurn({
    ...(providerAuthSource ? { providerAuthSource } : {}),
    sessionId: SESSION_ID,
    sdkSessionId: null,
    provider,
    cwd: "/tmp/loop-turn-failure-cause",
    prompt: "make it",
    abortSignal: new AbortController().signal,
    watcherFactory: noopWatcherFactory,
    sandbox: {} as never,
  });
  const envelopes: AgentEventEnvelope[] = [];
  for await (const envelope of turn.events) envelopes.push(envelope);
  await turn.done;
  return envelopes;
}

function errorRow(envelopes: readonly AgentEventEnvelope[]): Extract<AgentEventEnvelope["content"], { type: "error" }> {
  const row = envelopes.find((envelope) => envelope.message_type === "error");
  if (!row || row.content.type !== "error") throw new Error("the loop persisted no error row");
  return row.content;
}

describe("runAgentTurn — a loop-persisted error row carries the cause of the failure that ended the turn", () => {
  test.each([
    "claude",
    "codex",
    "opencode",
  ] as const)("%s failures carry trusted provider provenance", async (providerId) => {
    const provider: AgentProvider = {
      id: providerId,
      run(): ProviderRunResult {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield {
            type: "session.error",
            message: "Selected model is at capacity. Please try a different model.",
            recoverable: true,
            providerOrigin: true,
          };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };

    const envelopes = await runFailingTurn(provider);
    const content = errorRow(envelopes);
    expect(content).toMatchObject({ provider: providerId });
    expect(content).not.toHaveProperty("providerOrigin");
  });

  test("the adapter's capacity cause reaches the persisted row beside its provider", async () => {
    const provider: AgentProvider = {
      id: "codex",
      run(): ProviderRunResult {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield {
            type: "session.error",
            message: "Selected model is at capacity. Please try a different model.",
            recoverable: false,
            providerOrigin: true,
            causeCode: "provider_capacity",
          };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };

    const content = errorRow(await runFailingTurn(provider));
    expect(content).toMatchObject({ provider: "codex", cause_code: "provider_capacity" });
  });

  test("a synchronous adapter refusal remains Studio-owned", async () => {
    const provider: AgentProvider = {
      id: "cursor",
      run(): ProviderRunResult {
        throw new Error("adapter refused before creating a provider run");
      },
    };

    const envelopes = await runFailingTurn(provider);

    expect(errorRow(envelopes).provider).toBeUndefined();
  });

  test.each([
    "claude",
    "codex",
    "opencode",
  ] as const)("%s async setup failures remain Studio-owned before the first provider event", async (providerId) => {
    const provider: AgentProvider = {
      id: providerId,
      run(): ProviderRunResult {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: providerId };
          await Promise.resolve();
          throw new Error("async adapter setup failed before provider execution");
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };

    const envelopes = await runFailingTurn(provider);

    expect(errorRow(envelopes).provider).toBeUndefined();
  });






  test("the detached-command stream teardown is attributed sandbox_stream_closed", async () => {
    // Verbatim production failure (#1870, path 2): six rows in four days, every
    // one of them with no cause_code, even though the worker's classifier has
    // recognized this exact error since #1814.
    const envelopes = await runFailingTurn(throwingProvider("claude", new DetachedLogStreamError(new Error("EPIPE"))));

    const content = errorRow(envelopes);
    expect(content.message).toBe("Sandbox stream was closed before the detached command could be recovered.");
    expect(content.cause_code).toBe("sandbox_stream_closed");
  });


  test("an unrecognized provider crash persists no cause_code, leaving the message rules in charge", async () => {
    // `unclassified` maps onto the admin bucket `other` and would WIN the
    // COALESCE in admin-errors.ts, overwriting rows the prose still attributes
    // correctly. Absent is the honest answer.
    const envelopes = await runFailingTurn(throwingProvider("claude", new Error("provider exploded in a new way")));

    const content = errorRow(envelopes);
    expect(content.message).toBe("provider exploded in a new way");
    expect(content.cause_code).toBeUndefined();
  });

  test("a genuine give-up is not swept into sandbox_stream_closed by its own prose", async () => {
    // The idle watchdog and the elapsed-time limit both stop a turn that was
    // never torn down. Attributing them to a stream drop would move a real
    // agent give-up out of the `timeout_giveup` bucket it belongs in.
    const envelopes = await runFailingTurn(
      throwingProvider("claude", new Error("Agent turn exceeded the 600000ms elapsed-time limit.")),
    );

    const content = errorRow(envelopes);
    expect(content.cause_code).toBeUndefined();
  });
});

describe("runAgentTurn — a custom proxy that rejects its token is named as such", () => {
  const PROXY_401 = "unexpected status 401 Unauthorized: Missing or invalid bearer token";

  function providerError(message: string): AgentProvider {
    return {
      id: "codex",
      run(): ProviderRunResult {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.error", message, recoverable: false, providerOrigin: true };
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };
  }

  test("a provider-reported 401 through the proxy carries the proxy cause", async () => {
    const content = errorRow(await runFailingTurn(providerError(PROXY_401), "custom_proxy"));
    expect(content.cause_code).toBe("custom_proxy_auth_rejected");
  });

  test("a thrown 401 through the proxy carries the proxy cause", async () => {
    const content = errorRow(await runFailingTurn(throwingProvider("codex", new Error(PROXY_401)), "custom_proxy"));
    expect(content.cause_code).toBe("custom_proxy_auth_rejected");
  });

  test("the same 401 on Studio credentials stays the provider's own message", async () => {
    const content = errorRow(await runFailingTurn(providerError(PROXY_401), "studio"));
    expect(content.cause_code).toBeUndefined();
    expect(content.provider).toBe("codex");
  });

  test("a proxy failure that is not an auth rejection keeps no proxy cause", async () => {
    const content = errorRow(
      await runFailingTurn(
        providerError("Selected model is at capacity. Please try a different model."),
        "custom_proxy",
      ),
    );
    expect(content.cause_code).toBeUndefined();
  });

  test("the turn ends in a typed auth rejection even when the CLI crashes after reporting the 401", async () => {
    // Measured on a local custom-proxy turn: codex reports the 401, then exits 1
    // with 500 chars of unrelated stderr. That exit error used to win, so the
    // finalizer found no "401" to classify and left the proxy `ready`.
    const provider: AgentProvider = {
      id: "codex",
      run(opts: ProviderRunOpts): ProviderRunResult {
        async function* events(): AsyncIterable<NormalizedEvent> {
          yield { type: "session.started", provider: "codex", providerSessionId: "provider-session-1" };
          yield { type: "session.error", message: PROXY_401, recoverable: false, providerOrigin: true };
          throw new Error("codex CLI exited 1: ERROR codex_skills_extension: failed to scan skill path");
        }
        return {
          events: events(),
          async interrupt() {
            opts.abortSignal.dispatchEvent(new Event("abort"));
          },
        };
      },
    };
    const turn = runAgentTurn({
      sessionId: SESSION_ID,
      sdkSessionId: null,
      provider,
      providerAuthSource: "custom_proxy",
      cwd: "/tmp/loop-turn-failure-cause",
      prompt: "make it",
      abortSignal: new AbortController().signal,
      watcherFactory: noopWatcherFactory,
      sandbox: {} as never,
    });
    const envelopes: AgentEventEnvelope[] = [];
    for await (const envelope of turn.events) envelopes.push(envelope);
    const result = await turn.done;

    expect(errorRow(envelopes).cause_code).toBe("custom_proxy_auth_rejected");
    expect(result.error).toBeInstanceOf(ProviderSubscriptionTurnError);
    expect((result.error as ProviderSubscriptionTurnError).code).toBe("auth_expired");
  });
});

describe("runAgentTurn — Studio's own provider account running out is Studio's outage", () => {
  // The exact row production stored from 2026-11-06 19:43 UTC on every
  // Studio-paid Claude turn, shown verbatim under an "Anthropic" label.
  const CLAUDE_OUT_OF_CREDIT = "Credit balance is too low";
  const CODEX_OUT_OF_CREDIT = "Quota exceeded. Check your plan and billing details.";
  let alerts: ReturnType<typeof captureBillingAlerts>;
  beforeEach(() => {
    alerts = captureBillingAlerts();
  });
  afterEach(() => alerts.restore());

  function providerEvents(id: AgentProvider["id"], items: readonly NormalizedEvent[]): AgentProvider {
    return {
      id,
      run(): ProviderRunResult {
        async function* events(): AsyncIterable<NormalizedEvent> {
          for (const item of items) yield item;
        }
        return { events: events(), interrupt: async () => undefined };
      },
    };
  }

  function providerError(id: AgentProvider["id"], message: string): AgentProvider {
    return providerEvents(id, [{ type: "session.error", message, recoverable: true, providerOrigin: true }]);
  }

  function publicError(envelopes: readonly AgentEventEnvelope[]) {
    const row = envelopes.find((envelope) => envelope.message_type === "error");
    if (!row) throw new Error("the loop persisted no error row");
    const projected = toPublicAgentEnvelope(row).content;
    if (projected.type !== "error") throw new Error("not an error row");
    return projected;
  }

  test.each([
    ["claude", CLAUDE_OUT_OF_CREDIT, "studio"],
    ["claude", CLAUDE_OUT_OF_CREDIT, undefined],
    ["codex", CODEX_OUT_OF_CREDIT, "studio"],
  ] as const)("%s on Studio credentials: %s (%s)", async (providerId, message, source) => {
    const envelopes = await runFailingTurn(providerError(providerId, message), source);
    // The stored row keeps the provider's words for admins, beside the cause.
    expect(errorRow(envelopes)).toMatchObject({
      message,
      provider: providerId,
      cause_code: "studio_provider_billing_exhausted",
    });
    // The person reads Studio's copy, with no provider label.
    const shown = publicError(envelopes);
    expect(shown.message).toBe(STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE);
    expect(shown.provider).toBeUndefined();
    // Studio hears of it once, with the turn's identity.
    expect(alerts.lines).toHaveLength(1);
    expect(alerts.lines[0]).toMatchObject({ provider: providerId, session_id: SESSION_ID, provider_message: message });
  });

  test("Claude Code's two terminal events for one refusal make one row and one alert", async () => {
    const envelopes = await runFailingTurn(
      providerEvents("claude", [
        { type: "session.error", message: CLAUDE_OUT_OF_CREDIT, recoverable: false, providerOrigin: true },
        { type: "session.error", message: CLAUDE_OUT_OF_CREDIT, recoverable: true, providerOrigin: true },
      ]),
      "studio",
    );
    expect(envelopes.filter((envelope) => envelope.message_type === "error")).toHaveLength(1);
    expect(alerts.lines).toHaveLength(1);
  });

  test("a thrown provider failure on Studio credentials carries the same cause", async () => {
    const content = errorRow(
      await runFailingTurn(throwingProvider("claude", new Error(CLAUDE_OUT_OF_CREDIT)), "studio"),
    );
    expect(content.cause_code).toBe("studio_provider_billing_exhausted");
    expect(alerts.lines).toHaveLength(1);
  });

  test("Claude Code's own Task sub-agent refused the same way reads Studio's copy on its card", async () => {
    const envelopes = await runFailingTurn(
      providerEvents("claude", [
        { type: "session.started", provider: "claude", providerSessionId: "provider-session-1" },
        { type: "subagent.started", agentName: "general-purpose", subagentId: "task-1" },
        {
          type: "subagent.errored",
          agentName: "general-purpose",
          subagentId: "task-1",
          toolUseId: "toolu_1",
          message: CLAUDE_OUT_OF_CREDIT,
        },
        { type: "session.error", message: CLAUDE_OUT_OF_CREDIT, recoverable: true, providerOrigin: true },
      ]),
      "studio",
    );
    const card = envelopes.find(
      (envelope) =>
        envelope.message_type === "sub_agent" &&
        envelope.content.type === "sub_agent" &&
        envelope.content.kind === "errored",
    );
    expect(card?.content).toMatchObject({ failureCause: STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE });
    expect(JSON.stringify(envelopes.filter((envelope) => envelope.message_type !== "error"))).not.toContain(
      CLAUDE_OUT_OF_CREDIT,
    );
    // One for the sub-agent, one for the turn.
    expect(alerts.lines.map((line) => line.occurrence_id)).toEqual(["task-1", null]);
  });

  test.each([
    "custom_proxy",
    "user_subscription",
  ] as const)("the same words on the person's own %s stay theirs, with no alert", async (source) => {
    const content = errorRow(await runFailingTurn(providerError("claude", CLAUDE_OUT_OF_CREDIT), source));
    expect(content.cause_code).toBeUndefined();
    expect(alerts.lines).toHaveLength(0);
  });
});
