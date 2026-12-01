import { describe, expect, test } from "bun:test";
import type { AgentMessageExecutionContext } from "@/agent/message-execution-context.ts";
import { assertRequestedEffortSupported } from "@/agent/model-capabilities/admission.ts";
import type { PgPool } from "@/db/pool.ts";
import { loadStandingTurnSelection, standingReasoningTier } from "../standing-turn-selection.ts";

describe("standingReasoningTier", () => {
  test("a chat with no tier stays without one", () => {
    // The bug is losing a tier the user DID choose. Inventing one for a chat
    // that never had one is the same substitution pointing the other way.
    const context: AgentMessageExecutionContext = { provider: "claude", model: "claude-sonnet-5" };
    expect(standingReasoningTier(context)).toBeUndefined();
    expect(standingReasoningTier(undefined)).toBeUndefined();
  });

  test("the tier is returned against the pair the user asked for", () => {
    const context: AgentMessageExecutionContext = {
      provider: "claude",
      model: "claude-sonnet-5",
      requestedProvider: "claude",
      requestedModel: "claude-sonnet-5",
      reasoningEffort: "xhigh",
    };
    expect(standingReasoningTier(context)).toEqual({
      effort: "xhigh",
      provider: "claude",
      model: "claude-sonnet-5",
    });
  });

  test("a Cursor-routed turn keeps the NATIVE pair its tier was admitted against", () => {
    // Cursor-first routing runs `claude-opus-5` as `cursor/claude-opus-5-high`,
    // and that Cursor row encodes its own tier with nothing selectable. Judging
    // the standing tier against the routed id would refuse a turn admission
    // already accepted against the native one — dropping the tier all over
    // again, this time behind a 400.
    const context: AgentMessageExecutionContext = {
      provider: "cursor",
      model: "cursor/claude-opus-5-high",
      requestedProvider: "claude",
      requestedModel: "claude-opus-5",
      reasoningEffort: "xhigh",
    };
    expect(standingReasoningTier(context)).toEqual({
      effort: "xhigh",
      provider: "claude",
      model: "claude-opus-5",
    });
  });

  test("a transcript written before requested provenance falls back to what actually ran", () => {
    const context: AgentMessageExecutionContext = {
      provider: "codex",
      model: "gpt-5.5",
      reasoningEffort: "high",
    };
    expect(standingReasoningTier(context)).toEqual({ effort: "high", provider: "codex", model: "gpt-5.5" });
  });

  test("a standing tier the model no longer runs comes back as saved, for admission to refuse (#2988)", () => {
    // A chat that last ran GLM 5.3 at Medium: a comment or an answered question
    // is refused, naming the tiers GLM 5.3 runs, and the person picks again.
    // The tier is never moved to one they did not choose.
    const context: AgentMessageExecutionContext = {
      provider: "opencode",
      model: "z-ai/glm-5.3",
      requestedProvider: "opencode",
      requestedModel: "z-ai/glm-5.3",
      reasoningEffort: "medium",
    };
    const tier = standingReasoningTier(context);
    expect(tier).toEqual({ effort: "medium", provider: "opencode", model: "z-ai/glm-5.3" });
    expect(() => assertRequestedEffortSupported(tier?.model, "opencode", tier?.effort)).toThrow(
      "reasoning_effort is not supported for this model",
    );
  });

  test("half a recorded request is not completed from the effective side", () => {
    // `requestedModel` alone says nothing about which provider it belongs to.
    // The same rule `toAgentMessageRouteProvenance` applies to the wire.
    const context: AgentMessageExecutionContext = {
      provider: "claude",
      model: "claude-opus-5",
      requestedModel: "claude-opus-5",
      reasoningEffort: "medium",
    };
    expect(standingReasoningTier(context)).toEqual({ effort: "medium", provider: "claude", model: "claude-opus-5" });
  });
});

describe("loadStandingTurnSelection", () => {
  test("reads the newest user message of that exact session", async () => {
    const seen: unknown[][] = [];
    const pool = {
      query: async (text: string, params: unknown[]) => {
        seen.push([text, params]);
        return {
          rows: [
            {
              content: {
                type: "message",
                role: "user",
                executionContext: { provider: "claude", model: "claude-sonnet-5", reasoningEffort: "low" },
              },
            },
          ],
        };
      },
    } as unknown as PgPool;

    expect(await loadStandingTurnSelection(pool, "session-1")).toMatchObject({ reasoningEffort: "low" });
    expect(seen).toHaveLength(1);
    const [text, params] = seen[0] as [string, unknown[]];
    // `seq` is per-session, so this must never widen to the task: ordering
    // across sessions would compare two unrelated counters.
    expect(text).toContain("m.session_id = $1");
    expect(text).toContain("m.role = 'user'");
    expect(text).toContain("m.message_type = 'message'");
    expect(text).toContain("ORDER BY m.seq DESC");
    expect(params).toEqual(["session-1"]);
  });

  test("a session with no user message has no standing selection", async () => {
    const pool = { query: async () => ({ rows: [] }) } as unknown as PgPool;
    expect(await loadStandingTurnSelection(pool, "session-1")).toBeUndefined();
  });

  test("an unreadable stored context degrades to absent instead of failing the request", async () => {
    // A corrupt row must not turn a Continue click or a comment send into a
    // 500: there is no tier to recover from it either way.
    const pool = {
      query: async () => ({ rows: [{ content: { executionContext: { provider: "not-a-provider" } } }] }),
    } as unknown as PgPool;
    expect(await loadStandingTurnSelection(pool, "session-1")).toBeUndefined();
  });
});
