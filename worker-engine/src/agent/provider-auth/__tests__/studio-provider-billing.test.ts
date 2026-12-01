import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { instanceDefaults } from "../../../shared/instance-defaults.ts";
import { mapClaudeMessage } from "../../providers/claude/event-mapper.ts";
import type { NormalizedEvent } from "../../providers/normalized-event.ts";
import type { ProviderAuthInput } from "../../providers/provider.ts";
import {
  STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE,
  STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE,
  studioBillingSubagentEvent,
  studioProviderBillingRefusal,
} from "../studio-provider-billing.ts";
import { captureBillingAlerts } from "./billing-alert-capture.ts";

const FACTS = { provider: "claude", model: "claude-sonnet-5", session_id: "session-1" };

/**
 * Real provider strings. "Credit balance is too low" is the fixed copy Claude
 * Code 2.1.287 gives any API error containing that phrase (with the assistant
 * error member `billing_error`), and the exact row production stored from
 * 2026-11-06 19:43 UTC. The Codex string is from the Codex 0.160 binary.
 */
const BILLING_EXHAUSTED: ReadonlyArray<[string, string]> = [
  ["claude CLI copy", "Credit balance is too low"],
  ["claude assistant.error member with no notice text", "billing_error"],
  [
    "anthropic API message",
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}',
  ],
  ["codex insufficient_quota", "Quota exceeded. Check your plan and billing details."],
];

const NOT_BILLING: ReadonlyArray<[string, string]> = [
  ["claude rate limit member", "rate_limit"],
  ["claude session limit", "You've hit your session limit · resets 3pm (Europe/Kyiv)"],
  ["claude out of extra usage", "You're out of extra usage · resets Nov 1"],
  ["codex usage limit", "You've hit your usage limit. Upgrade to Plus to continue using Codex."],
  ["codex model at capacity", "Selected model is at capacity. Please try a different model."],
  // The managed Codex route answers through Studio's proxy, which never forwards this text.
  ["codex workspace out of credits", "Your workspace is out of credits. Add credits to continue."],
  ["managed Codex route through Studio's proxy", `${instanceDefaults.managedCodexProxyName} rejected the request`],
  ["disk quota", "write failed: Disk quota exceeded"],
  ["errno quota", "Quota exceeded"],
  ["billing_error inside other text", "the billing_error column is empty"],
  ["agent talking about credits", "Your credit balance is healthy"],
];

describe("studioProviderBillingRefusal", () => {
  let alerts: ReturnType<typeof captureBillingAlerts>;
  beforeEach(() => {
    alerts = captureBillingAlerts();
  });
  afterEach(() => alerts.restore());

  test.each(BILLING_EXHAUSTED)("%s on Studio's account is the Studio cause, alerted once", (_name, message) => {
    expect(studioProviderBillingRefusal("studio", message, FACTS)).toBe(STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE);
    expect(alerts.lines).toHaveLength(1);
    expect(alerts.lines[0]).toMatchObject({
      level: "error",
      provider: "claude",
      session_id: "session-1",
      occurrence_id: null,
      provider_message: message,
    });
  });

  test.each(NOT_BILLING)("%s is not, and stays silent", (_name, message) => {
    expect(studioProviderBillingRefusal("studio", message, FACTS)).toBeNull();
    expect(alerts.lines).toHaveLength(0);
  });

  test("a turn with no selected connection is Studio-funded", () => {
    expect(studioProviderBillingRefusal(undefined, "Credit balance is too low", FACTS)).toBe(
      STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE,
    );
  });

  test.each([
    "user_subscription",
    "custom_proxy",
  ] as const)("the person's own %s running out is theirs: no cause, no alert", (source) => {
    expect(studioProviderBillingRefusal(source, "Credit balance is too low", FACTS)).toBeNull();
    expect(alerts.lines).toHaveLength(0);
  });

  test("a new source is Studio-funded until named personal, as the funding contract says", () => {
    const future = "team_pool" as unknown as ProviderAuthInput["source"];
    expect(studioProviderBillingRefusal(future, "Credit balance is too low", FACTS)).toBe(
      STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE,
    );
  });
});

describe("studioBillingSubagentEvent — Claude Code's own Task sub-agent", () => {
  let alerts: ReturnType<typeof captureBillingAlerts>;
  beforeEach(() => {
    alerts = captureBillingAlerts();
  });
  afterEach(() => alerts.restore());

  const failed = (message: string): NormalizedEvent => ({
    type: "subagent.errored",
    agentName: "",
    subagentId: "task-1",
    toolUseId: "toolu_1",
    message,
  });

  test("on Studio's account its card reads Studio's copy, alerted with the sub-agent id", () => {
    expect(studioBillingSubagentEvent(failed("Credit balance is too low"), "studio", FACTS)).toMatchObject({
      message: STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE,
      subagentId: "task-1",
    });
    expect(alerts.lines).toHaveLength(1);
    expect(alerts.lines[0]).toMatchObject({ occurrence_id: "task-1" });
  });

  test("on the person's own proxy, or for any other failure, the event is unchanged", () => {
    const proxy = failed("Credit balance is too low");
    expect(studioBillingSubagentEvent(proxy, "custom_proxy", FACTS)).toBe(proxy);
    const other = failed("Edit tool failed: string not found");
    expect(studioBillingSubagentEvent(other, "studio", FACTS)).toBe(other);
    expect(alerts.lines).toHaveLength(0);
  });

  test("any other event passes through untouched", () => {
    const message: NormalizedEvent = { type: "message", role: "assistant", text: "Credit balance is too low" };
    expect(studioBillingSubagentEvent(message, "studio", FACTS)).toBe(message);
    expect(alerts.lines).toHaveLength(0);
  });
});

describe("Claude Code's out-of-credit turn reaches the classifier on every terminal event", () => {
  let alerts: ReturnType<typeof captureBillingAlerts>;
  beforeEach(() => {
    alerts = captureBillingAlerts();
  });
  afterEach(() => alerts.restore());

  // What Claude Code emits for an API error containing "credit balance is too
  // low": an assistant message flagged `billing_error` with the fixed text,
  // then a `result` that repeats it. The loop persists the last terminal event.
  const assistant = {
    type: "assistant",
    error: "billing_error",
    parent_tool_use_id: null,
    session_id: "s",
    uuid: "u1",
    message: {
      id: "m1",
      model: "<synthetic>",
      role: "assistant",
      content: [{ type: "text", text: "Credit balance is too low" }],
    },
  } as unknown as SDKMessage;
  const result = {
    type: "result",
    subtype: "success",
    is_error: true,
    result: "Credit balance is too low",
    session_id: "s",
    uuid: "u2",
  } as unknown as SDKMessage;

  test.each([
    ["assistant error", assistant],
    ["result", result],
  ])("%s", (_name, message) => {
    const errors = mapClaudeMessage(message).filter((event) => event.type === "session.error");
    expect(errors).toHaveLength(1);
    const [error] = errors;
    if (error?.type !== "session.error") throw new Error("no session.error");
    expect(error.providerOrigin).toBe(true);
    expect(studioProviderBillingRefusal("studio", error.message, FACTS)).toBe(STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE);
  });
});
