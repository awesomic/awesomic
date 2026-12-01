import { describe, expect, test } from "bun:test";
import {
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
  type ProviderSubscriptionAccount,
} from "../../../api/provider-subscriptions";
import {
  deviceFlowPollErrorAction,
  deviceFlowSecondsRemaining,
  isValidClaudeSetupToken,
  isValidCustomProxyBaseUrl,
  PROVIDER_APP_LABELS,
  PROVIDER_SUBSCRIPTION_RISK_DISCLOSURE,
  PROVIDER_SUBSCRIPTION_RISK_SUMMARY,
  providerAccountHint,
  sameProxyBaseUrl,
} from "../provider-subscription-ui";

const ACCOUNT: ProviderSubscriptionAccount = {
  id: "account",
  provider: "claude",
  label: "Work",
  status: "ready",
  position: 0,
  authEpoch: "epoch",
  credentialVersion: "1",
  riskAckVersion: PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
  lastErrorCode: null,
  createdAt: "2026-07-26T12:00:00.000Z",
  updatedAt: "2026-07-26T12:00:00.000Z",
  lastUsedAt: null,
  revokedAt: null,
  connectionKind: "subscription",
  proxyBaseUrl: null,
};

describe("provider subscription settings helpers", () => {
  test("pins the LLM OS application labels and every material disclosure fact without changing the risk version", () => {
    const disclosure = PROVIDER_SUBSCRIPTION_RISK_DISCLOSURE.join(" ");

    expect(PROVIDER_APP_LABELS).toEqual({ claude: "Claude Code", codex: "Codex" });
    expect(PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION).toBe(2);
    expect(PROVIDER_SUBSCRIPTION_RISK_SUMMARY).toEqual([
      "Used only for agent turns you start",
      "Model usage comes from your provider plan",
      "Temporarily available to trusted software during your turns",
    ]);
    expect(disclosure).toContain("stay the account owner");
    expect(disclosure).toContain("turns you start and manage");
    expect(disclosure).toContain("never shared, pooled, resold, transferred");
    expect(disclosure).toContain("collaborators, scheduled work, or another customer");
    expect(disclosure).toContain("applies to your provider subscription");
    expect(disclosure).toContain("including Claude Code or Codex sub-agents, applies to your provider subscription");
    expect(disclosure).toContain("Agent Fusion helpers");
    expect(disclosure).not.toContain("helper agents");
    expect(disclosure).toContain("stores the connection encrypted");
    expect(disclosure).toContain("task-private runtime copy");
    expect(disclosure).toContain("encrypted session updates");
    expect(disclosure).toContain("same system access");
    expect(disclosure).toContain("projects and software you trust");
    expect(disclosure).toContain("may be able to read the connection");
    expect(disclosure).toContain("deletes the active encrypted connection");
    expect(disclosure).toContain("attempts to stop an active turn");
  });

  // After the bump to v2, a v1 account still runs every turn except one on a
  // persistent project runner; it must read as connected, not broken.
  test("a v1 account keeps its ready status line and only gains the updated-terms review", () => {
    const v1 = { ...ACCOUNT, riskAckVersion: 1 };
    expect(providerAccountHint(v1)).toEqual({ message: "Ready for your next agent turn", action: "review" });
    expect(providerAccountHint({ ...v1, lastUsedAt: "2026-11-29T12:00:00.000Z" })).toMatchObject({
      message: expect.stringMatching(/^Last used /),
      action: "review",
    });
    // A provider limit renders no control, so the review still reaches the owner
    // (a runner-only owner would otherwise never clear the limit or the terms).
    expect(providerAccountHint({ ...v1, lastErrorCode: "provider_limit" })).toEqual({
      message: PROVIDER_SUBSCRIPTION_ERROR_COPY.provider_limit,
      action: "review",
    });
    expect(providerAccountHint({ ...ACCOUNT, lastErrorCode: "provider_limit" })).toMatchObject({ action: "wait" });
    // A reconnect keeps its own action; its dialog carries the new terms.
    expect(providerAccountHint({ ...v1, status: "attention", lastErrorCode: "auth_expired" })).toMatchObject({
      action: "reconnect",
    });
    expect(providerAccountHint(ACCOUNT)).toEqual({ message: "Ready for your next agent turn", action: null });
  });

  test("makes stale consent the highest-priority recovery", () => {
    expect(providerAccountHint({ ...ACCOUNT, riskAckVersion: 0, lastErrorCode: "auth_expired" })).toMatchObject({
      action: "review",
    });
  });

  test("describes a disabled account as skipped instead of ready", () => {
    expect(
      providerAccountHint({
        ...ACCOUNT,
        connectionKind: "custom_proxy",
        proxyBaseUrl: "https://proxy.example.com",
        status: "attention",
        lastErrorCode: "decrypt_failed",
      }),
    ).toEqual({
      message: `${PROVIDER_SUBSCRIPTION_ERROR_COPY.decrypt_failed} Disconnect this proxy and connect it again with a new token.`,
      action: null,
    });
    expect(
      providerAccountHint({
        ...ACCOUNT,
        connectionKind: "custom_proxy",
        proxyBaseUrl: "https://proxy.example.com",
        lastErrorCode: "auth_expired",
      }),
    ).toEqual({
      message:
        "The proxy refused this token on its last turn. If the next turn fails the same way, disconnect this proxy and connect it again with a new token.",
      action: null,
    });
    expect(providerAccountHint({ ...ACCOUNT, status: "disabled" })).toEqual({
      action: null,
      message: expect.stringMatching(
        /^Disabled for agent turns\. .+ are used if no other eligible personal account is available\.$/,
      ),
    });
  });

  test("a blocked provider never promises the next turn, but keeps real history", () => {
    expect(providerAccountHint(ACCOUNT)).toEqual({ action: null, message: "Ready for your next agent turn" });
    expect(providerAccountHint(ACCOUNT, { blocked: true })).toEqual({
      action: null,
      message: "Connected, but turns cannot use it right now",
    });
    const used = { ...ACCOUNT, lastUsedAt: "2026-07-26T12:00:00.000Z" };
    expect(providerAccountHint(used, { blocked: true }).message).toStartWith("Last used ");
  });

  test("an account its organization blocked asks for another account, with Reconnect", () => {
    const hint = providerAccountHint({ ...ACCOUNT, status: "attention", lastErrorCode: "org_access_disabled" });
    expect(hint).toEqual({ action: "reconnect", message: PROVIDER_SUBSCRIPTION_ERROR_COPY.org_access_disabled });
    expect(hint.message).toStartWith("This Claude account's organization blocks Claude Code.");
  });

  test("a proxy relaying the organization block says how to replace the proxy, with no Reconnect", () => {
    expect(
      providerAccountHint({
        ...ACCOUNT,
        connectionKind: "custom_proxy",
        proxyBaseUrl: "https://proxy.example.com",
        status: "attention",
        lastErrorCode: "org_access_disabled",
      }),
    ).toEqual({
      message:
        "The account behind this proxy belongs to an organization that blocks Claude Code. Disconnect this proxy and connect one whose account can use Claude Code.",
      action: null,
    });
  });

  test("a team-blocked account never points at a control its row does not render", () => {
    const expired = { ...ACCOUNT, status: "attention" as const, lastErrorCode: "auth_expired" as const };
    expect(providerAccountHint(expired, { blocked: true }).action).toBe("reconnect");
    expect(providerAccountHint(expired, { blocked: true, disconnectOnly: true })).toEqual({
      action: null,
      message: "Your team doesn't allow this provider. You can only disconnect this account.",
    });
    expect(providerAccountHint(ACCOUNT, { blocked: true, disconnectOnly: true })).toEqual({
      action: null,
      message: "Connected, but turns cannot use it right now",
    });
  });

  test("validates the frozen Claude setup-token shape without persisting a credential", () => {
    const runtimeValue = ["sk", "ant", "oat01", crypto.randomUUID().replaceAll("-", "")].join("-");
    expect(isValidClaudeSetupToken(` ${runtimeValue} `)).toBe(true);
    expect(isValidClaudeSetupToken("not-a-setup-token")).toBe(false);
    expect(isValidClaudeSetupToken(`sk-ant-oat01-${"x".repeat(15)}`)).toBe(false);
    expect(isValidClaudeSetupToken(`sk-ant-oat01-${"x".repeat(16)}!`)).toBe(false);
    expect(isValidClaudeSetupToken(`sk-ant-oat01-${"x".repeat(4_084)}`)).toBe(false);
  });

  test("clamps an expired device flow countdown to zero", () => {
    expect(deviceFlowSecondsRemaining(10_000, 8_500)).toBe(2);
    expect(deviceFlowSecondsRemaining(10_000, 10_001)).toBe(0);
  });

  test("terminates known and non-retryable device-flow failures", () => {
    expect(deviceFlowPollErrorAction("device_flow_expired", 410, 0)).toBe("expired");
    expect(deviceFlowPollErrorAction("device_flow_cancelled", 409, 0)).toBe("cancelled");
    expect(deviceFlowPollErrorAction("device_flow_unavailable", 503, 0)).toBe("unavailable");
    expect(deviceFlowPollErrorAction(null, 422, 0)).toBe("terminal");
  });

  test("retries transient device-flow failures only within the bounded budget", () => {
    expect(deviceFlowPollErrorAction(null, 503, 0)).toBe("retry");
    expect(deviceFlowPollErrorAction(null, null, 1)).toBe("retry");
    expect(deviceFlowPollErrorAction(null, 503, 2)).toBe("terminal");
  });

  test("accepts only https proxy URLs to public hosts", () => {
    expect(isValidCustomProxyBaseUrl("https://proxy.example.com")).toBe(true);
    expect(isValidCustomProxyBaseUrl(" https://proxy.example.com/base ")).toBe(true);
    expect(isValidCustomProxyBaseUrl("https://203.0.114.10:8443")).toBe(true);
    expect(isValidCustomProxyBaseUrl("http://proxy.example.com")).toBe(false);
    for (const host of [
      "localhost",
      "proxy.localhost",
      "10.0.0.1",
      "192.168.1.10",
      "172.16.0.1",
      "172.31.255.1",
      "127.0.0.1",
      "100.64.0.1",
      "100.127.1.1",
      "169.254.169.254",
      "[::1]",
    ]) {
      expect(isValidCustomProxyBaseUrl(`https://${host}`)).toBe(false);
      expect(isValidCustomProxyBaseUrl(`http://${host}`)).toBe(false);
    }
    expect(isValidCustomProxyBaseUrl("ftp://proxy.example.com")).toBe(false);
    expect(isValidCustomProxyBaseUrl("proxy.example.com")).toBe(false);
    expect(isValidCustomProxyBaseUrl("")).toBe(false);
  });

  test("sameProxyBaseUrl ignores whitespace, host case, and trailing slashes but not the path", () => {
    expect(sameProxyBaseUrl(" https://PROXY.example.com/ ", "https://proxy.example.com")).toBe(true);
    expect(sameProxyBaseUrl("https://proxy.example.com/base//", "https://proxy.example.com/base")).toBe(true);
    expect(sameProxyBaseUrl("https://proxy.example.com/base", "https://proxy.example.com/other")).toBe(false);
    expect(sameProxyBaseUrl("https://proxy.example.com:8443", "https://proxy.example.com")).toBe(false);
    expect(sameProxyBaseUrl("not a url", "not a url ")).toBe(true);
    expect(sameProxyBaseUrl("", "https://proxy.example.com")).toBe(false);
  });
});
