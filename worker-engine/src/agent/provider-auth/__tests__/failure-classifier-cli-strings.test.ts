import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  ProviderSubscriptionErrorCode,
  type ProviderSubscriptionErrorCode as ProviderSubscriptionErrorCodeValue,
} from "@/integrations/provider-subscription-contract.ts";
import { mapClaudeMessage } from "../../providers/claude/event-mapper.ts";
import { ProviderSubscriptionTurnError } from "../errors.ts";
import { classifyProviderSubscriptionFailure, providerSubscriptionStreamError } from "../failure-classifier.ts";

const LIMIT = ProviderSubscriptionErrorCode.ProviderLimit;
const AUTH = ProviderSubscriptionErrorCode.AuthExpired;
const ORG = ProviderSubscriptionErrorCode.OrgAccessDisabled;

/**
 * Exact strings the provider CLIs print, taken from the Claude Code 2.1.287 and
 * Codex 0.160 binaries and the Claude Agent SDK 0.3.293 `SDKAssistantMessageError`
 * enum. Every row is a real string, in both directions: a dead login or a hit
 * plan limit must be named; a transient, unrelated, or tool-output failure must
 * stay unclassified so it never sends a person to Reconnect for nothing.
 */
const REAL_CLI_STRINGS: ReadonlyArray<[string, string, ProviderSubscriptionErrorCodeValue | null]> = [
  // Claude: the SDK's structured assistant.error member, forwarded verbatim by the event mapper.
  ["claude assistant.error rate_limit", "rate_limit", LIMIT],
  ["claude assistant.error billing_error", "billing_error", LIMIT],
  ["claude assistant.error oauth_org_not_allowed", "oauth_org_not_allowed", ORG],
  // Also sent for a 403 (model or org policy), so the 401 / "/login" wording decides instead.
  ["claude assistant.error authentication_failed", "authentication_failed", null],
  [
    "claude API 403 permission error",
    'API Error: 403 {"type":"error","error":{"type":"permission_error","message":"..."}}',
    null,
  ],
  ["claude assistant.error overloaded", "overloaded", null],
  ["claude assistant.error server_error", "server_error", null],
  ["claude assistant.error account_on_hold", "account_on_hold", null],
  ["claude assistant.error model_not_found", "model_not_found", null],
  ["claude assistant.error unknown", "unknown", null],
  // Claude: subscription limit prose.
  ["claude session limit", "You've hit your session limit · resets 3pm (Europe/Kyiv)", LIMIT],
  ["claude weekly limit", "You've hit your weekly limit · resets Oct 25, 9am", LIMIT],
  ["claude opus limit", "You've hit your Opus limit · resets Oct 25, 9am", LIMIT],
  ["claude usage credits", "Fable 5, which requires usage credits · /model to set it up", LIMIT],
  ["claude out of extra usage", "You're out of extra usage · resets Nov 1", LIMIT],
  ["claude monthly spend limit", "You've hit your monthly spend limit.", LIMIT],
  ["claude legacy usage limit", "Claude AI usage limit reached|1761300000", LIMIT],
  ["claude API 429", 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"..."}}', LIMIT],
  // Claude: dead login.
  ["claude oauth revoked", "OAuth token revoked · Please run /login", AUTH],
  ["claude login expired", "Login expired · Please run /login", AUTH],
  ["claude not logged in", "Not logged in · Please run /login", AUTH],
  ["claude invalid api key", "Invalid API key · Please run /login", AUTH],
  [
    "claude API 401",
    'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}',
    AUTH,
  ],
  // Claude: the account's organization turned Claude Code off for subscription sign-in.
  [
    "claude org disabled subscription access",
    "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access",
    ORG,
  ],
  // Claude: transient or unrelated.
  [
    "claude refresh race",
    "Could not refresh your login because another Claude Code process is refreshing it (or exited mid-refresh) · Try again in a minute",
    null,
  ],
  [
    "claude transient auth error",
    "Authentication error · This may be a temporary network issue, please try again",
    null,
  ],
  ["claude 529", 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', null],
  [
    "claude 500",
    'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
    null,
  ],
  ["claude connection error", "API Error: Connection error.", null],
  // Codex: plan limits.
  [
    "codex usage limit",
    "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at 3:05 PM.",
    LIMIT,
  ],
  [
    "codex usage limit for a model",
    "You've hit your usage limit for gpt-5.5-codex. Switch to another model now, or try again in 2 days.",
    LIMIT,
  ],
  ["codex quota exceeded", "Quota exceeded. Check your plan and billing details.", LIMIT],
  ["codex usage limit (typographic apostrophe)", "You’ve hit your usage limit. Try again at 3:05 PM.", LIMIT],
  ["codex workspace out of credits", "Your workspace is out of credits. Add credits to continue.", LIMIT],
  [
    "codex workspace out of credits (member)",
    "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
    LIMIT,
  ],
  ["codex spend cap", "You hit your spend cap set in your workspace. Increase your spend cap to continue.", LIMIT],
  [
    "codex spend cap (member)",
    "You hit your spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue.",
    LIMIT,
  ],
  ["claude team shared budget", "You've hit your team's shared budget. Switch to another model to continue.", LIMIT],
  ["codex retry limit 429", "exceeded retry limit, last status: 429 Too Many Requests", LIMIT],
  // Codex: dead login (refresh-token rotation loss lands here).
  [
    "codex refresh after another sign-in",
    "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.",
    AUTH,
  ],
  ["codex refresh failed", "Your access token could not be refreshed. Please log out and sign in again.", AUTH],
  [
    "codex session not refreshed",
    "Your authentication session could not be refreshed automatically. Please log out and sign in again.",
    AUTH,
  ],
  ["codex 401", "unexpected status 401 Unauthorized: ...", AUTH],
  // Codex: transient.
  ["codex model at capacity", "Selected model is at capacity. Please try a different model.", null],
  ["codex retry limit 503", "exceeded retry limit, last status: 503 Service Unavailable", null],
  [
    "codex stream disconnected",
    "stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)",
    null,
  ],
  // Tool output that reaches a final error and carries the trigger words.
  ["github API rate limit", "gh: API rate limit exceeded for user", null],
  ["github secondary rate limit", "You have exceeded a secondary rate limit. Please wait a few minutes.", null],
  ["disk quota", "write failed: Disk quota exceeded", null],
  ["line number 401 in a stack frame", "SyntaxError at src/app.ts:401", null],
  ["line number 429 in a stack frame", "    at handler (/workspace/server.js:429:17)", null],
];

describe("personal provider failure classifier against real CLI strings", () => {
  for (const [name, message, expected] of REAL_CLI_STRINGS) {
    test(`${name} -> ${expected ?? "unclassified"}`, () => {
      expect(classifyProviderSubscriptionFailure(message)).toBe(expected);
    });
  }

  test("a status code in a JSON field still counts; a version or line number does not", () => {
    expect(classifyProviderSubscriptionFailure('{"status":401,"error":"invalid token"}')).toBe(AUTH);
    expect(classifyProviderSubscriptionFailure('{"status":429}')).toBe(LIMIT);
    expect(classifyProviderSubscriptionFailure("node v18.401 crashed at lib/run:401:3")).toBeNull();
  });

  test("a limit named next to an auth word stays a limit", () => {
    expect(classifyProviderSubscriptionFailure("401 then You've hit your weekly limit")).toBe(LIMIT);
  });
});

describe("Claude assistant.error reaches the turn as a named personal-auth failure", () => {
  const assistantError = (error: string) =>
    mapClaudeMessage({
      type: "assistant",
      error,
      parent_tool_use_id: null,
      message: { content: [] },
    } as unknown as SDKMessage);

  for (const [error, code] of [
    ["billing_error", LIMIT],
    ["oauth_org_not_allowed", ORG],
    ["rate_limit", LIMIT],
  ] as const) {
    test(`${error} -> ${code}`, () => {
      const [event] = assistantError(error);
      expect(event).toMatchObject({ type: "session.error", message: error });
      const streamError = providerSubscriptionStreamError(null, event as { message: string });
      expect(streamError).toBeInstanceOf(ProviderSubscriptionTurnError);
      expect((streamError as ProviderSubscriptionTurnError).code).toBe(code);
    });
  }

  // Claude Code prints a notice next to the member; the member names the failure
  // even when that notice is reworded into prose no pattern knows.
  test("oauth_org_not_allowed with an unfamiliar notice still names the org block", () => {
    const [event] = mapClaudeMessage({
      type: "assistant",
      error: "oauth_org_not_allowed",
      parent_tool_use_id: null,
      message: { content: [{ type: "text", text: "Claude Code is turned off for your workspace." }] },
    } as unknown as SDKMessage);
    expect(classifyProviderSubscriptionFailure((event as { message: string }).message)).toBeNull();
    const streamError = providerSubscriptionStreamError(null, event as { message: string });
    expect((streamError as ProviderSubscriptionTurnError).code).toBe(ORG);
  });

  test.each([
    "overloaded",
    "authentication_failed",
  ])("%s stays unclassified (transient, or shared by a 401 and a 403)", (member) => {
    const [event] = assistantError(member);
    expect(providerSubscriptionStreamError(null, event as { message: string })).toBeNull();
  });
});
