import type { NormalizedEvent } from "@/agent/providers/normalized-event.ts";
import type { ProviderAuthInput } from "@/agent/providers/provider.ts";
import { PERSONAL_PROVIDER_AUTH_SOURCES } from "@/integrations/provider-subscription-contract.ts";
import { captureWorkerIssue } from "@/monitoring/sentry.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AgentTurnFailureCause } from "@/shared/types/events.ts";

const log = createLogger("studio-provider-billing");

type AuthSource = ProviderAuthInput["source"] | undefined;

/** The failure cause of a turn Studio paid for whose model provider refused it because Studio's account ran out. */
export const STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE =
  "studio_provider_billing_exhausted" as const satisfies AgentTurnFailureCause;

/**
 * What the person reads instead of the provider's own "Credit balance is too
 * low". That text reads like their own billing problem; it is Studio's. Mirrored
 * exactly in `ui/src/lib/provider-error-copy.ts` (parity-tested).
 */
export const STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE =
  "The selected model is unavailable right now because of a problem on Studio's side. Nothing is wrong with your account. Please try another model or try again later.";

/**
 * The title of the one Sentry Issue every refusal groups into (the fingerprint
 * is the title alone), so an issue alert on it can count the outage.
 */
const STUDIO_PROVIDER_BILLING_EXHAUSTED_ISSUE = "Studio provider account refused a turn for billing";

/**
 * A provider's terminal error saying the account behind the request is out of
 * money, as the provider CLIs print it:
 *
 * - Claude Code (2.1.287): any API error whose message contains "credit balance
 *   is too low" becomes an assistant error `billing_error` with the fixed text
 *   "Credit balance is too low"; its `result` repeats the text. The mapper
 *   falls back to the bare member when the notice has no text.
 * - Codex (0.160): OpenAI's `insufficient_quota` prints "Quota exceeded. Check
 *   your plan and billing details." The managed Codex route never shows the
 *   CLI its upstream's error body (`sandbox/proxy/handler.ts` answers "<proxy>
 *   rejected the request"), so no wording of its own is matched here.
 *
 * Each is a whole provider phrase, never a bare "quota" or "billing" word, so a
 * disk quota or a tool's billing output stays unmatched. Cursor and OpenCode
 * wording is not known yet; add a phrase here only with its real CLI string.
 */
const PROVIDER_BILLING_EXHAUSTED_PATTERN =
  /^billing_error$|\bcredit balance is too low\b|\bquota exceeded\. check your plan and billing details\b/i;

/**
 * Whether Studio's own provider account paid for the turn. The personal
 * sources are named once, in `PERSONAL_PROVIDER_AUTH_SOURCES`; every other
 * source, and a turn with no selected connection, is Studio-funded, as
 * `provider-auth/runtime.ts` treats it. A person's subscription or proxy
 * running out is theirs, and keeps its personal-limit or proxy handling.
 */
function isStudioFunded(authSource: AuthSource): boolean {
  return authSource === undefined || !(PERSONAL_PROVIDER_AUTH_SOURCES as readonly string[]).includes(authSource);
}

interface StudioProviderBillingFacts {
  provider: string;
  model: string | null;
  /** The turn's session; null for an agent-call child, which the runner knows only by its occurrence. */
  session_id: string | null;
  /** The sub-agent this refusal ended; absent for the turn itself. */
  occurrence_id?: string;
}

/**
 * The cause for a failure Studio's own provider account refused for money, or
 * null for every other failure and funding source.
 *
 * Every turn it names fails until someone tops the account up, so it is an
 * outage, not one person's error: a match also writes an error-level log line
 * and files the Sentry Issue `STUDIO_PROVIDER_BILLING_EXHAUSTED_ISSUE`. The
 * provider's own text goes into the detail, never a tag. Call it once per
 * persisted failure.
 */
export function studioProviderBillingRefusal(
  authSource: AuthSource,
  message: string,
  facts: StudioProviderBillingFacts,
): typeof STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE | null {
  if (!isStudioFunded(authSource) || !PROVIDER_BILLING_EXHAUSTED_PATTERN.test(message.trim())) return null;
  const tags = { ...facts, occurrence_id: facts.occurrence_id ?? null };
  log.error(STUDIO_PROVIDER_BILLING_EXHAUSTED_ISSUE, { ...tags, provider_message: message });
  // `count=1` is explicit so the Sentry Slack/email rule can include the first
  // refusal's count without parsing the provider's free-form message.
  captureWorkerIssue(STUDIO_PROVIDER_BILLING_EXHAUSTED_ISSUE, { ...tags, count: 1 }, { provider_message: message });
  return STUDIO_PROVIDER_BILLING_EXHAUSTED_CAUSE;
}

/**
 * A sub-agent the provider itself ran (Claude Code's Task tool) shares the
 * turn's account, so the same refusal ends it with the provider's words as its
 * summary. Its card and its settled tool calls read Studio's copy instead.
 * Agent-call children never pass here: the runner owns their funding.
 */
export function studioBillingSubagentEvent(
  event: NormalizedEvent,
  authSource: AuthSource,
  facts: StudioProviderBillingFacts,
): NormalizedEvent {
  if (event.type !== "subagent.errored") return event;
  return studioProviderBillingRefusal(authSource, event.message, { ...facts, occurrence_id: event.subagentId })
    ? { ...event, message: STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE }
    : event;
}
