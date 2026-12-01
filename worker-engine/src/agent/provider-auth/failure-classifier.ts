import type { SDKAssistantMessageError } from "@anthropic-ai/claude-agent-sdk";
import {
  SOMIC_STUDIO_PLAN_TOOL_NAMES,
  STUDIO_PLAN_TOOL_NAMES,
  StudioPlanCreateInputSchema,
  StudioPlanDeleteInputSchema,
  StudioPlanListResultSchema,
  StudioPlanTaskResultSchema,
  StudioPlanUpdateInputSchema,
} from "@/agent/capabilities/studio-plan-tool.ts";
import { ProviderRunRecordError } from "@/agent/provider-run-record-error.ts";
import type { NormalizedEvent } from "@/agent/providers/normalized-event.ts";
import type { ProviderAuthInput } from "@/agent/providers/provider.ts";
import { isStaleSessionError, STALE_PROVIDER_SESSION_MESSAGE } from "@/agent/stale-session-context.ts";
import {
  ProviderSubscriptionErrorCode,
  type ProviderSubscriptionErrorCode as ProviderSubscriptionErrorCodeValue,
} from "@/integrations/provider-subscription-contract.ts";
import { isCostBearingMcpToolName, sanitizeMcpUsageResult } from "@/monitoring/mcp-usage-extractor.ts";
import { PrivateFsOperationIndeterminateError } from "@/sandbox/backend.ts";
import { redactKnownSecretForms, redactKnownSecretsDeep } from "@/shared/redact-known-secret-forms.ts";
import { ProviderSubscriptionTurnError } from "./errors.ts";

/**
 * The Claude SDK `assistant.error` members that name a personal-account failure.
 * The Claude event mapper forwards the member verbatim as the session.error
 * message, so a whole-message match is the structured provider signal. Admitted
 * by name: every other member (`overloaded`, `server_error`, `account_on_hold`,
 * `unknown`, a future one, …) falls through to the prose patterns, which leave
 * it unclassified. `authentication_failed` is not admitted: Claude Code tags a
 * 403 (a model the plan or org policy does not permit) with it as well as a 401,
 * and a dead login always also carries its 401 / "Please run /login" wording.
 */
const CLAUDE_ASSISTANT_ERROR_CODES: Readonly<
  Partial<Record<SDKAssistantMessageError, ProviderSubscriptionErrorCodeValue>>
> = {
  billing_error: ProviderSubscriptionErrorCode.ProviderLimit,
  oauth_org_not_allowed: ProviderSubscriptionErrorCode.OrgAccessDisabled,
  rate_limit: ProviderSubscriptionErrorCode.ProviderLimit,
};

/**
 * A bare HTTP status, never a version or a line/column number in a path or
 * stack frame (`src/app.ts:401`, `server.js:429:17`). A JSON field
 * (`"status":401`) still counts.
 */
function httpStatus(code: number): RegExp {
  return new RegExp(String.raw`(?<![\w.-])(?<!\.\w{1,8}:)${code}\b(?!:\d)`);
}

function anyOf(patterns: readonly RegExp[]): RegExp {
  return new RegExp(patterns.map((pattern) => pattern.source).join("|"), "i");
}

/**
 * Dead-login wording from the provider CLIs: Claude Code's "Login expired",
 * "OAuth token revoked", "Invalid API key" and API 401; Codex's failed token
 * refresh ("Your access token could not be refreshed …. Please log out and sign
 * in again."). Claude's "Could not refresh your login because another … process
 * is refreshing it" is a transient race and stays unmatched.
 */
const AUTH_FAILURE_PATTERN = anyOf([
  httpStatus(401),
  /unauthori[sz]ed/,
  /invalid[_ -]?grant/,
  /invalid[_ -]?api[_ -]?key/,
  /oauth.+(?:invalid|expired|revoked)/,
  /access token.+(?:invalid|expired)/,
  /\b(?:access token|authentication session) could not be refreshed\b/,
  /\blog out and sign in again\b/,
  /\blogin expired\b/,
  /not logged in/,
]);
/**
 * Plan-limit wording: Claude Code's "You've hit your session / weekly / Opus /
 * monthly spend limit", "You're out of extra usage" and "requires usage
 * credits", "your team's shared budget"; Codex's "You've hit your usage limit",
 * "Quota exceeded", a workspace "spend cap" or "out of credits". GitHub's
 * "API rate limit exceeded" / "secondary rate limit" and a disk quota are tool
 * output, not the person's provider plan.
 */
const LIMIT_FAILURE_PATTERN = anyOf([
  httpStatus(429),
  /(?<!\b(?:api|secondary) )rate[_ -]?limit/,
  /usage[_ -]?limit/,
  /\bhit your (?:[\w'’-]+ ){0,3}(?:limit|shared budget)\b/,
  /\bspend cap\b/,
  /\bworkspace is out of credits\b/,
  /\bout of extra usage\b/,
  /\busage credits\b/,
  /(?<!\bdisk )quota/,
  /too many requests/,
]);
/**
 * Claude Code's notice for `oauth_org_not_allowed`, the only copy it prints for
 * it: "Your organization has disabled Claude subscription access for Claude Code
 * · Use an Anthropic API key instead, or ask your admin to enable access".
 */
const ORG_ACCESS_DISABLED_PATTERN = /\borgani[sz]ation has disabled claude subscription access\b/i;
const GENERIC_PERSONAL_PROVIDER_ERROR = "Personal provider turn failed.";
/**
 * An HTTP 413 as the provider CLIs print it. Codex names its reason phrase (RFC
 * 7231 "Payload", RFC 2616 "Request Entity", RFC 9110 "Content" Too Large).
 * Claude CLI prints its own "Request too large (max 32MB)" copy for a 413 the
 * proxy answers without Anthropic's error body, even on a two-word prompt: the
 * limit is the proxy's, not 32MB, and its "remove images or compact" advice
 * does not work in a failed chat. Its "Request too large for the API's …" and
 * "Prompt is too long" copies name the API's own limit, so they stay unmatched.
 */
const REQUEST_TOO_LARGE_PATTERN =
  /\b413\b[^\n]{0,40}?\b(?:payload|request entity|content) too large\b|^Request too large \(max\b/i;

/**
 * Whether a provider's terminal error says the request itself was refused as
 * too large. The provider CLIs resend their whole native conversation on every
 * request, and keep each screenshot or image a tool returned in it as inline
 * base64 until they compact. They compact by tokens, and an image costs few
 * tokens for its bytes, so a long chat can pass a gateway's byte limit while
 * still far from compaction. From then on every request of that conversation
 * is larger still, so the queue drops it (`queue/agent-turn-execution.ts`) and
 * the next turn starts a fresh provider conversation from Studio's recap.
 */
export function isProviderRequestTooLargeMessage(message: string): boolean {
  return REQUEST_TOO_LARGE_PATTERN.test(message);
}

/**
 * On the custom-proxy route the CLI posts straight to the turn author's proxy,
 * with no Studio hop, so a 413 is that proxy's (or the service behind it) size
 * limit. A team chat shows this to every member, and only the turn author owns
 * the proxy connection, so the copy never says "your" proxy. What a new message
 * does next is the queue's to say (`PROVIDER_REQUEST_TOO_LARGE_HINT`), on every route.
 */
export const CUSTOM_PROXY_REQUEST_TOO_LARGE_HINT =
  "The custom proxy this message was sent through (or the service behind it) refused the request as too large. Whoever manages that proxy can also raise its request size limit.";
/**
 * Appended by the queue to a root turn's too-large refusal on every route,
 * where it drops the provider conversation (`queue/agent-turn-execution.ts`):
 * a new message then starts a fresh one from Studio's recap, so "start a new
 * chat" and the CLIs' own "compact the conversation" advice are not the way out.
 */
export const PROVIDER_REQUEST_TOO_LARGE_HINT =
  "This usually means the chat's history, with its screenshots and images, grew past the request size limit. A new message continues this chat from a recap of the conversation so far.";
export const REDACTED_PROVIDER_VALUE = "[redacted]";
const REDACTED_PROVIDER_PAYLOAD = { redacted: true } as const;
type StudioPlanToolName = (typeof SOMIC_STUDIO_PLAN_TOOL_NAMES)[number];
const STUDIO_PLAN_TOOL_NAME_SET = new Set<string>(SOMIC_STUDIO_PLAN_TOOL_NAMES);
const STUDIO_PLAN_TOOL_USES = new WeakMap<object, Map<string, StudioPlanToolName>>();
const COST_BEARING_MCP_TOOL_USES = new WeakMap<object, Map<string, string>>();

/** The code a Claude SDK `assistant.error` member stands for, when it is one Studio admits by name. */
export function classifyClaudeAssistantError(member: string): ProviderSubscriptionErrorCodeValue | null {
  return Object.hasOwn(CLAUDE_ASSISTANT_ERROR_CODES, member)
    ? (CLAUDE_ASSISTANT_ERROR_CODES[member as SDKAssistantMessageError] ?? null)
    : null;
}

export function classifyProviderSubscriptionFailure(message: string): ProviderSubscriptionErrorCodeValue | null {
  const structured = classifyClaudeAssistantError(message);
  if (structured) return structured;
  if (ORG_ACCESS_DISABLED_PATTERN.test(message)) return ProviderSubscriptionErrorCode.OrgAccessDisabled;
  if (LIMIT_FAILURE_PATTERN.test(message)) return ProviderSubscriptionErrorCode.ProviderLimit;
  if (AUTH_FAILURE_PATTERN.test(message)) return ProviderSubscriptionErrorCode.AuthExpired;
  return null;
}

/** The personal-auth error a provider stream establishes for its turn: the first classified failure wins. */
export function providerSubscriptionStreamError(
  current: Error | null,
  event: { message: string; providerAuthErrorCode?: ProviderSubscriptionErrorCodeValue },
): Error | null {
  if (current) return current;
  const code = event.providerAuthErrorCode ?? classifyProviderSubscriptionFailure(event.message);
  return code ? new ProviderSubscriptionTurnError(code) : null;
}

/**
 * `provider` keeps a stale provider session recognisable after the raw text is
 * dropped, so the worker's one fresh-session retry still fires on a personal turn.
 */
export function sanitizePersonalProviderError(error: unknown, provider: string): Error {
  if (error instanceof ProviderSubscriptionTurnError) return error;
  // Studio's own record of the launch failed; it carries no provider text.
  if (error instanceof ProviderRunRecordError) return error;
  if (error instanceof PrivateFsOperationIndeterminateError) {
    // Preserve the worker's fail-closed no-pull fence without retaining a
    // personal provider's message or cause chain.
    return new PrivateFsOperationIndeterminateError("Provider operation outcome is indeterminate");
  }
  return personalProviderFailure(error instanceof Error ? error.message : String(error), provider);
}

/** The named account failure, the stale-session signal, or none of the provider's text. */
function personalProviderFailure(message: string, provider: string): Error {
  const code = classifyProviderSubscriptionFailure(message);
  if (code) return new ProviderSubscriptionTurnError(code);
  if (isStaleSessionError(message, provider)) return new Error(STALE_PROVIDER_SESSION_MESSAGE);
  return new Error(GENERIC_PERSONAL_PROVIDER_ERROR);
}

/**
 * A custom proxy turn keeps its real error, minus the bearer token in any
 * recoverable form. A proxy 401 is not an account `auth_expired`, so nothing
 * is classified or replaced with copy. Non-proxy auth passes through untouched.
 */
export function redactCustomProxyError<T>(error: T, auth: ProviderAuthInput | undefined): T {
  if (auth?.source !== "custom_proxy" || !(error instanceof Error)) return error;
  error.message = redactString(error.message, auth.redactionValues);
  if (error.stack) error.stack = redactString(error.stack, auth.redactionValues);
  return error;
}

/**
 * Non-content telemetry for a personal-provider failure.
 *
 * A personal-auth turn deliberately never logs its CLI stderr: that text can
 * carry the user's OWN credentials, and `redactSandboxCliDiagnostics` only
 * knows the shapes that ride a sandbox turn (`Bearer`, `sbx_`, `rt_`, `sk-`).
 * An OAuth field in another shape would survive it. So the adapters gate the
 * log on `!personalAuth`, and that gate stays.
 *
 * The cost was that these failures became completely blind: production showed
 * `Personal provider turn failed.` with no cause code and nothing logged —
 * 4 events, 2 dead sessions in 14 days (measured 2026-08-06), and no way to
 * tell an expired token from a crashed CLI.
 *
 * This reports the SHAPE of the failure and never its content: whether the
 * classifier recognised it, and how much stderr there was. Enough to tell
 * "unclassified, 4KB of output" from "unclassified, empty" — which is the
 * difference between a crash and a silent exit — with no provider text.
 */
export interface PersonalProviderFailureShape {
  classified: ProviderSubscriptionErrorCodeValue | null;
  diagnostics_chars: number;
}

export function personalProviderFailureShape(diagnostics: string): PersonalProviderFailureShape {
  return {
    classified: classifyProviderSubscriptionFailure(diagnostics),
    diagnostics_chars: diagnostics.length,
  };
}

export function personalProviderCliExitError(diagnostics: string, provider: string): Error {
  return personalProviderFailure(diagnostics, provider);
}

function redactString(value: string, redactionValues: readonly string[]): string {
  return redactKnownSecretForms(value, redactionValues, REDACTED_PROVIDER_VALUE);
}

function redactUnknown(value: unknown, redactionValues: readonly string[]): unknown {
  return redactKnownSecretsDeep(value, redactionValues, REDACTED_PROVIDER_VALUE);
}

function isMutableCodexAuth(auth: ProviderAuthInput | undefined): auth is ProviderAuthInput & { provider: "codex" } {
  return auth?.source === "user_subscription" && auth.provider === "codex";
}

function isStudioPlanToolName(value: string): value is StudioPlanToolName {
  return STUDIO_PLAN_TOOL_NAME_SET.has(value);
}

function parseStudioPlanInput(toolName: StudioPlanToolName, input: unknown): unknown | null {
  if (toolName.endsWith(STUDIO_PLAN_TOOL_NAMES.create)) {
    return StudioPlanCreateInputSchema.safeParse(input).data ?? null;
  }
  if (toolName.endsWith(STUDIO_PLAN_TOOL_NAMES.update)) {
    return StudioPlanUpdateInputSchema.safeParse(input).data ?? null;
  }
  if (toolName.endsWith(STUDIO_PLAN_TOOL_NAMES.delete)) {
    return StudioPlanDeleteInputSchema.safeParse(input).data ?? null;
  }
  return input && typeof input === "object" && !Array.isArray(input) ? {} : null;
}

function parseStudioPlanResult(toolName: StudioPlanToolName, output: unknown): unknown | null {
  const schema = toolName.endsWith(STUDIO_PLAN_TOOL_NAMES.list)
    ? StudioPlanListResultSchema
    : StudioPlanTaskResultSchema;
  const direct = schema.safeParse(output);
  if (direct.success) return direct.data;
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;

  const envelope = output as { content?: unknown; structured_content?: unknown };
  const structured = schema.safeParse(envelope.structured_content);
  if (structured.success) return structured.data;
  if (!Array.isArray(envelope.content)) return null;

  const text = envelope.content
    .map((part) =>
      part &&
      typeof part === "object" &&
      !Array.isArray(part) &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("");
  if (!text) return null;
  try {
    return schema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

export async function sanitizePersonalProviderEvent(
  event: NormalizedEvent,
  auth: ProviderAuthInput | undefined,
): Promise<NormalizedEvent> {
  if (auth?.source === "custom_proxy") {
    const redacted = redactUnknown(event, auth.redactionValues) as NormalizedEvent;
    if (redacted.type !== "session.error" || !isProviderRequestTooLargeMessage(redacted.message)) return redacted;
    return { ...redacted, message: `${redacted.message}\n\n${CUSTOM_PROXY_REQUEST_TOO_LARGE_HINT}` };
  }
  if (auth?.source !== "user_subscription") return event;
  if (event.type === "session.error") {
    await auth.refreshRedactionValues?.();
    const code = event.providerAuthErrorCode ?? classifyProviderSubscriptionFailure(event.message);
    const message = redactString(event.message, auth.redactionValues);
    return {
      ...event,
      message,
      ...(code ? { providerAuthErrorCode: code } : {}),
    };
  }
  if (event.type === "provider.notice") {
    return { ...event, message: "Personal provider notice." };
  }
  if (event.type === "message.delta") return { type: "progress" };
  if (!isMutableCodexAuth(auth)) {
    return redactUnknown(event, auth.redactionValues) as NormalizedEvent;
  }
  if (event.type === "message") await auth.refreshRedactionValues?.();
  if (event.type === "tool_use" && isStudioPlanToolName(event.toolName)) {
    await auth.refreshRedactionValues?.();
    const input = parseStudioPlanInput(event.toolName, redactUnknown(event.input, auth.redactionValues));
    if (input) {
      const toolUses = STUDIO_PLAN_TOOL_USES.get(auth) ?? new Map<string, StudioPlanToolName>();
      toolUses.set(event.toolUseId, event.toolName);
      STUDIO_PLAN_TOOL_USES.set(auth, toolUses);
      return { ...event, input };
    }
  }
  if (event.type === "tool_use" && isCostBearingMcpToolName(event.toolName)) {
    const toolUses = COST_BEARING_MCP_TOOL_USES.get(auth) ?? new Map<string, string>();
    toolUses.set(event.toolUseId, event.toolName);
    COST_BEARING_MCP_TOOL_USES.set(auth, toolUses);
    return { ...event, input: REDACTED_PROVIDER_PAYLOAD };
  }
  if (event.type === "tool_result") {
    const toolUses = STUDIO_PLAN_TOOL_USES.get(auth);
    const toolName = toolUses?.get(event.toolUseId);
    if (toolName) {
      toolUses?.delete(event.toolUseId);
      await auth.refreshRedactionValues?.();
      const output = parseStudioPlanResult(toolName, redactUnknown(event.output, auth.redactionValues));
      if (output) return { ...event, output };
    }
    const costToolUses = COST_BEARING_MCP_TOOL_USES.get(auth);
    const costToolName = costToolUses?.get(event.toolUseId);
    if (costToolName) {
      costToolUses?.delete(event.toolUseId);
      await auth.refreshRedactionValues?.();
      const output = sanitizeMcpUsageResult(costToolName, redactUnknown(event.output, auth.redactionValues));
      if (output) return { ...event, output };
    }
  }
  if (event.type === "thinking") {
    return { ...event, text: "Personal provider reasoning." };
  }
  if (event.type === "tool_use") {
    return { ...event, input: REDACTED_PROVIDER_PAYLOAD };
  }
  if (event.type === "tool_result") {
    return { ...event, output: REDACTED_PROVIDER_PAYLOAD };
  }
  if (event.type === "tool_summary") {
    return { ...event, summary: "Personal provider tool summary." };
  }
  if (event.type === "subagent.errored") {
    return { ...event, message: "Personal provider helper failed." };
  }
  if (event.type === "subagent.started" || event.type === "subagent.completed") {
    return { ...event, agentName: "Personal provider helper" };
  }
  if (event.type === "file_write") {
    return { ...event, path: "[redacted]" };
  }
  if (event.type === "model_fallback") {
    return {
      ...event,
      trigger: "personal_provider_fallback",
      originalModel: "personal-provider-model",
      fallbackModel: "personal-provider-model",
      category: null,
      explanation: null,
    };
  }
  return redactUnknown(event, auth.redactionValues) as NormalizedEvent;
}
