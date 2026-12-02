import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload } from "../../api/agent-session";
import {
  hasUnansweredProviderLimit,
  PROVIDER_LIMIT_SETTINGS_HREF,
  providerAuthFailureCopy,
  providerAuthFailureEnvelopeFromHistory,
  providerAuthRetryIdempotencyKey,
} from "../provider-auth-failure";

function envelope(seq: number, content: AgentEventPayload): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: `2026-08-20T12:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}

describe("provider auth failure copy", () => {
  test("derives stable action-specific retry keys from the persisted source message", () => {
    expect(providerAuthRetryIdempotencyKey("personal", "message-1")).toBe("provider-auth-retry:personal:message-1");
    expect(providerAuthRetryIdempotencyKey("studio", "message-1")).toBe("provider-auth-retry:studio:message-1");
  });

  // Regression: the worker re-checks a custom proxy's address at the start of
  // every turn and fails it with `proxy_url_invalid`, but the code had no copy,
  // so the card was dropped and the chat showed a bare `Failed` badge.
  test("explains a turn that failed because the custom proxy address stopped working", () => {
    for (const provider of ["claude", "codex"] as const) {
      expect(providerAuthFailureCopy("proxy_url_invalid", provider, true)).toEqual({
        title: `Your ${provider === "claude" ? "Claude" : "Codex"} custom proxy could not be reached`,
        body: "Its address no longer leads to a public server. Open Agent Settings and connect the custom proxy again with a working address.",
        canTryAgain: false,
        canRetryWithStudio: false,
        settingsHref: PROVIDER_LIMIT_SETTINGS_HREF,
      });
    }
    expect(providerAuthFailureCopy("proxy_url_invalid", "codex", false)?.title).toBe(
      "A personal Codex custom proxy could not be reached",
    );
  });

  // A turn whose credential would land on a persistent project runner refuses
  // until the owner accepts the current terms; the card must lead to them.
  test("sends the reader to Agent Settings when the account needs updated terms", () => {
    expect(providerAuthFailureCopy("risk_ack_required", "claude", true)).toEqual({
      title: "Your Claude account needs updated terms",
      body: "Review the disclosure in Agent Settings before using this account again.",
      canTryAgain: false,
      canRetryWithStudio: false,
      settingsHref: PROVIDER_LIMIT_SETTINGS_HREF,
    });
  });

  // 2026-11-30: the owner had a proxy and a subscription, and the card did not say
  // which one needed the terms. The owner's own label names it; nobody else sees it.
  test("names the owner's account on the terms card, and only for its owner", () => {
    expect(providerAuthFailureCopy("risk_ack_required", "claude", true, undefined, "Work proxy")?.title).toBe(
      "Your Work proxy needs updated terms",
    );
    expect(providerAuthFailureCopy("risk_ack_required", "claude", false, undefined, "Work proxy")?.title).toBe(
      "A personal Claude account needs updated terms",
    );
    expect(providerAuthFailureCopy("risk_ack_required", "claude", true, undefined, null)?.title).toBe(
      "Your Claude account needs updated terms",
    );
    // Only the terms card names an account.
    expect(providerAuthFailureCopy("auth_expired", "claude", true, undefined, "Work proxy")?.title).toBe(
      "Your Claude account needs to reconnect",
    );
  });

  test("the history row keeps the refused account's id for the card", () => {
    const envelope = providerAuthFailureEnvelopeFromHistory({
      id: "refused-lifecycle",
      epochIndex: 1,
      seq: 3,
      createdAt: "2026-11-30T21:59:00.000Z",
      type: "lifecycle",
      status: "error",
      providerAuthFailure: {
        errorCode: "risk_ack_required",
        provider: "claude",
        accountId: "81000000-0000-4000-8000-000000000008",
        sessionId: "session-1",
        parentId: "message-1",
      },
    });
    expect(envelope?.content).toMatchObject({
      errorCode: "risk_ack_required",
      accountId: "81000000-0000-4000-8000-000000000008",
    });
  });

  // Regression: a Claude account whose organization turned Claude Code off showed
  // only the CLI's "Use an Anthropic API key instead", which a Studio user cannot act on.
  test("tells the reader what to do when an account's organization blocks Claude Code", () => {
    const owner = providerAuthFailureCopy("org_access_disabled", "claude", true);
    const collaborator = providerAuthFailureCopy("org_access_disabled", "claude", false);
    expect(owner).toEqual({
      title: "Your Claude account's organization blocks Claude Code",
      body: expect.stringMatching(
        /^Connect a different Claude account in Agent Settings, or retry this turn with .+\.$/,
      ),
      canTryAgain: false,
      canRetryWithStudio: true,
      settingsHref: "/settings/models#ai-accounts",
    });
    expect(collaborator).toEqual({
      title: "A personal Claude account's organization blocks Claude Code",
      body: expect.stringMatching(
        /^Its owner can connect a different Claude account in Agent Settings, or you can retry this turn with .+\.$/,
      ),
      canTryAgain: false,
      canRetryWithStudio: true,
      settingsHref: "/settings/models#ai-accounts",
    });
  });

  // Only codes a turn can end with reach a transcript card. These are answered
  // in the connect dialogs, so they keep no card copy.
  test("keeps connect-time codes out of the transcript", () => {
    for (const code of [
      "connect_validation_failed",
      "device_flow_expired",
      "device_flow_cancelled",
      "device_flow_unavailable",
      "proxy_validation_failed",
    ] as const) {
      expect(providerAuthFailureCopy(code, "codex", true)).toBeNull();
    }
  });

  test("renders provider-limit copy as a terminal settings-only card without owner provenance", () => {
    const claudeCopy = {
      title: "Your Claude Code account reached its provider limit.",
      body: "Write again to continue on your next ready account. If this is your only one, write again once the limit resets.",
      canTryAgain: false,
      canRetryWithStudio: false,
      settingsHref: PROVIDER_LIMIT_SETTINGS_HREF,
    };
    const codexCopy = {
      title: "Your Codex account reached its provider limit.",
      body: "Write again to continue on your next ready account. If this is your only one, write again once the limit resets.",
      canTryAgain: false,
      canRetryWithStudio: false,
      settingsHref: PROVIDER_LIMIT_SETTINGS_HREF,
    };
    expect(providerAuthFailureCopy("provider_limit", "claude", true)).toEqual(claudeCopy);
    expect(providerAuthFailureCopy("provider_limit", "claude", false)).toEqual(claudeCopy);
    expect(providerAuthFailureCopy("provider_limit", "codex", true)).toEqual(codexCopy);
    expect(providerAuthFailureCopy("provider_limit", "codex", false)).toEqual(codexCopy);
    expect(PROVIDER_LIMIT_SETTINGS_HREF).toBe("/settings/models#ai-accounts");
  });

  test("a provider limit is unanswered only while it is the chat's latest outcome", () => {
    const user = (seq: number) => envelope(seq, { type: "message", role: "user", text: "Build it" });
    const limit = (seq: number) =>
      envelope(seq, {
        type: "lifecycle",
        status: "error",
        authSource: "user_subscription",
        provider: "claude",
        errorCode: "provider_limit",
      });
    const accountInUse = envelope(2, {
      type: "lifecycle",
      status: "error",
      authSource: "user_subscription",
      provider: "claude",
      errorCode: "account_in_use",
    });

    expect(hasUnansweredProviderLimit([user(1)])).toBe(false);
    expect(hasUnansweredProviderLimit([user(1), accountInUse])).toBe(false);
    expect(hasUnansweredProviderLimit([user(1), limit(2)])).toBe(true);
    // The person already wrote again after the limit.
    expect(hasUnansweredProviderLimit([user(1), limit(2), user(3)])).toBe(false);
    // A later turn failed for another reason: its outcome replaces the limit.
    expect(hasUnansweredProviderLimit([user(1), limit(2), { ...accountInUse, id: "env-3", seq: 3 }])).toBe(false);
  });

  test("renders account contention with the same explicit retry choices", () => {
    expect(providerAuthFailureCopy("account_in_use", "codex", true)).toEqual({
      title: "Your Codex account is already in use",
      body: "Awesomic waited for the account, but it stayed busy. This turn stopped without switching accounts.",
      canTryAgain: true,
      canRetryWithStudio: true,
    });
  });

  test("offers the landed one-shot Studio override for a stale selection", () => {
    expect(providerAuthFailureCopy("selection_stale", "claude", true)).toMatchObject({
      canTryAgain: true,
      canRetryWithStudio: true,
    });
  });

  test("keeps disconnected-mid-turn recovery on fresh personal routing", () => {
    expect(providerAuthFailureCopy("disconnected_mid_turn", "codex", false)).toMatchObject({
      canTryAgain: true,
      canRetryWithStudio: false,
    });
  });
});
