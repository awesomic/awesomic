import { STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE } from "@/agent/provider-auth/studio-provider-billing.ts";
import { PROVIDER_OUTPUT_LOST_SUFFIX, transportStatusSuffix } from "@/agent/providers/provider-output.ts";
import { PROVIDER_REPLAY_REFUSED_TURN_MESSAGE } from "@/queue/agent-turn-failure-cause.ts";
import { SANDBOX_PERSISTENT_REPLACEMENT_SETTLEMENT_PREFIX } from "@/sandbox/backend.ts";
import { PROJECT_COMPUTER_UNRESPONSIVE_ERROR_CODE } from "@/sandbox/backends/vercel-chat-command.ts";
import {
  AGENT_VM_TEMP_FULL_ERROR_CODE,
  AGENT_WORKSPACE_DISK_FULL_ERROR_CODE,
} from "@/sandbox/backends/vercel-chat-launcher.ts";
import { DRIVE_BOOTSTRAP_PENDING, DRIVE_BOOTSTRAP_PENDING_MESSAGE } from "@/sandbox/drive-mirror-bootstrap.ts";
import { PROJECT_VM_SESSION_LIMIT_ERROR_CODE } from "@/sandbox/project-vm-errors.ts";
import {
  AGENT_PROVIDER_IDS,
  type AgentEventEnvelope,
  type AgentProviderId,
  type AgentTurnFailureCause,
  ROUTE_REFUSED_MESSAGE_PREFIX,
  WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX,
} from "@/shared/types/events.ts";
import { toAgentMessageRouteProvenance } from "./message-execution-context.ts";

export const SANDBOX_PERSISTENT_REPLACEMENT_PUBLIC_MESSAGE =
  `${WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX} because Studio could not safely prepare this chat's workspace runtime. ` +
  "Your project files are safe. Start a new chat in this project to continue.";

/**
 * Fixed public copy for Studio-owned failures the person can act on. The UI
 * shows exactly these strings (mirrored and parity-tested in
 * `ui/src/lib/provider-error-copy.ts`); any other Studio text stays hidden.
 *
 * Full disk: the launcher measures the computer's own disks (its workspace
 * disk and /tmp, where chats keep their working files), never the project
 * Drive, which mounts below the workspace disk; `ignore` frees nothing. A fresh
 * computer clears them, after the idle window (`CHAT_SANDBOX_IDLE_DESTROY_MS`)
 * or the session ceiling (`PROJECT_VM_SESSION_CEILING_MS`). Deleting in Files
 * frees nothing on these disks, so when a restart does not help the copy sends
 * the person to support instead of to Files.
 */
export const DISK_FULL_PUBLIC_MESSAGE =
  "This project's computer ran out of disk space. Your files are safe. It clears when the computer restarts, usually 10 minutes after the last chat here finishes and within a day at most; send your message again then. If it still happens after that, contact support so we can free up space.";
export const SESSION_LIMIT_PUBLIC_MESSAGE =
  "This project's computer reached its session limit. Your changes are saved. Send your message again to continue on a fresh computer.";
export const DRIVE_BOOTSTRAP_PENDING_PUBLIC_MESSAGE = DRIVE_BOOTSTRAP_PENDING_MESSAGE;
/** A dropped provider run that ten resumed sessions could not finish (`queue/provider-drop-continuation.ts`). */
export const PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE =
  "The connection to the agent kept dropping, so Studio stopped after 10 tries. Your work so far is saved. Send a message to continue.";
/**
 * The model provider said its model is at capacity. Codex says so in words the
 * queue resumes on (`provider_capacity`); this is what the person reads if the
 * model stays busy through every try. Unattributed or legacy rows with capacity
 * text read the same. Another provider's own text keeps its label and words.
 */
export const PROVIDER_CAPACITY_PUBLIC_MESSAGE =
  "The selected model is at capacity. Please try another model or try again later.";
/**
 * Studio's own provider account ran out of money (`studio_provider_billing_exhausted`).
 * Owned beside its classifier; re-exported so every public copy has one import.
 */
export { STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE };
/**
 * The project computer itself went away mid-turn (Vercel answered 410 gone or
 * 422 stopped), so no continuation could resume the run. Read like the
 * connection-lost copy: what happened, that the work is kept, what to do.
 */
export const PROJECT_COMPUTER_LOST_PUBLIC_MESSAGE =
  "The project computer shut down while the agent was working. Your work so far is saved. Send a message to continue.";
/**
 * The project computer did not finish getting the chat ready in time
 * (`ProjectComputerUnresponsiveError`). The copy names what happened, not a
 * guessed cause: the load sample logged beside it is what tells them apart.
 */
export const PROJECT_COMPUTER_UNRESPONSIVE_PUBLIC_MESSAGE =
  "This project's computer stopped responding while it was getting this chat ready. Your work so far is saved. Send your message again in a minute.";
/**
 * The provider's output file vanished mid-reply (the agent wiped its own scratch
 * folder), so Studio could not read the rest of the reply. The work itself is
 * on disk; a new message continues from it.
 */
export const REPLY_INTERRUPTED_PUBLIC_MESSAGE =
  "The agent's reply was interrupted before all of it arrived. Your work so far is saved. Send a message to continue.";
/** Statuses a vanished (410) or stopped (422) project computer answers with; see `provider-output.ts`. */
const PROJECT_COMPUTER_LOST_SUFFIXES = [transportStatusSuffix(410), transportStatusSuffix(422)];

const AGENT_PROVIDER_ID_SET = new Set<string>(AGENT_PROVIDER_IDS);

/** Maps internal envelopes to the public wire shape. */
export function toPublicAgentEnvelope(envelope: AgentEventEnvelope): AgentEventEnvelope {
  switch (envelope.content.type) {
    case "message": {
      // A user message carries the stored execution context, which the client
      // strips at its own validator. Project it into the declared `route` field
      // so a live turn shows the same requested/effective pair the reloaded
      // transcript does — one projection, so the two surfaces cannot drift.
      if (envelope.content.role === "assistant") {
        // A saved Agent Fusion panel is the parent's next prompt, not something
        // the person reads; the reply's text already says what happened.
        const { fusionSynthesisPending, ...content } = envelope.content;
        return fusionSynthesisPending === undefined ? envelope : { ...envelope, content };
      }
      const route = toAgentMessageRouteProvenance(envelope.content as unknown as Record<string, unknown>);
      return route ? { ...envelope, content: { ...envelope.content, route } } : envelope;
    }
    case "error": {
      // Persisted JSON can predate this typed contract or be malformed. Only a
      // closed provider id proves that the adapter extracted this message from
      // a provider terminal event; the complete provider payload never enters
      // this envelope.
      const { provider, ...content } = envelope.content;
      const publicProvider =
        envelope.content.cause_code == null && typeof provider === "string" && AGENT_PROVIDER_ID_SET.has(provider)
          ? (provider as AgentProviderId)
          : undefined;
      return {
        ...envelope,
        content: {
          ...content,
          message: sanitizeTaskConversationError(envelope.content.message, envelope.content.cause_code, publicProvider),
          ...(publicProvider ? { provider: publicProvider } : {}),
        },
      };
    }
    default:
      return envelope;
  }
}

/**
 * Projects an error message onto the public boundary.
 *
 * A trusted provider id means an adapter already extracted this primitive
 * message from its terminal event, so preserve it verbatim. Studio-owned and
 * legacy errors keep the existing safe-copy behavior.
 *
 * `causeCode` is required to tell those apart: the prose alone matches none of
 * the branches below and would otherwise flatten to the generic default,
 * making the whole diagnosis invisible on both SSE and REST.
 */
export function sanitizeTaskConversationError(
  message: string,
  causeCode?: AgentTurnFailureCause | null,
  provider?: AgentProviderId,
): string {
  if (provider) return message;
  if (causeCode === "provider_capacity") return PROVIDER_CAPACITY_PUBLIC_MESSAGE;
  // The row keeps the provider's own words for admins; every public reader gets this copy.
  if (causeCode === "studio_provider_billing_exhausted" || causeCode === "studio_provider_circuit_open") {
    return STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE;
  }
  if (causeCode === "workspace_restore_failed" && message.startsWith(WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX)) {
    return message;
  }
  // Keyed on the cause alone. Every row carrying it ends on a refused replay:
  // the refusal's own settlement row, a live-turn error classified from the
  // refusal (`agent/loop.ts`), and the runaway-guard stop whose last attempt was
  // one (`queue/runaway-guard-evidence.ts`). Rows written before the copy
  // changed still carry restart wording. The fixed copy is true for all of them
  // and lets no stored prose through.
  if (causeCode === "provider_replay_refused") return PROVIDER_REPLAY_REFUSED_TURN_MESSAGE;
  // Fixed copy from the dropped-provider continuation's give-up; exact match only.
  if (message === PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE) return message;
  if (causeCode === "sandbox_stream_closed" && message.endsWith(PROVIDER_OUTPUT_LOST_SUFFIX)) {
    return REPLY_INTERRUPTED_PUBLIC_MESSAGE;
  }
  // A run cut off because its computer went away, on any provider: the
  // stream failure carries the computer's own transport status.
  if (
    causeCode === "sandbox_stream_closed" &&
    PROJECT_COMPUTER_LOST_SUFFIXES.some((suffix) => message.endsWith(suffix))
  ) {
    return PROJECT_COMPUTER_LOST_PUBLIC_MESSAGE;
  }
  // The same cause code also carries the replacement-failure settlement, whose
  // internal prose names the runtime step that failed. That one is NOT shown
  // verbatim: it is swapped for fixed public copy.
  if (
    causeCode === "workspace_restore_failed" &&
    message.startsWith(SANDBOX_PERSISTENT_REPLACEMENT_SETTLEMENT_PREFIX)
  ) {
    return SANDBOX_PERSISTENT_REPLACEMENT_PUBLIC_MESSAGE;
  }
  // The second bounded producer. `routeRefusalMessage` builds this prose from
  // the closed refusal-reason map, so it is reviewed user-facing copy and not
  // internal text. Without the bypass it matches none of the branches below and
  // flattens to the generic provider-failure default — which would tell the
  // designer their turn broke and to retry, when in fact nothing was sent and
  // retrying the same selection cannot succeed.
  if (causeCode === "route_refused_before_provider" && message.startsWith(ROUTE_REFUSED_MESSAGE_PREFIX)) {
    return message;
  }
  const normalized = message.toLowerCase();
  // The Vercel chat launcher refuses to start below 1 GiB free on either of the
  // computer's own disks; tell the person what clears it rather than to retry
  // into the same full disk.
  if (
    normalized.includes(AGENT_WORKSPACE_DISK_FULL_ERROR_CODE.toLowerCase()) ||
    normalized.includes(AGENT_VM_TEMP_FULL_ERROR_CODE.toLowerCase())
  ) {
    return DISK_FULL_PUBLIC_MESSAGE;
  }
  // The shared project computer missed its bound to prepare the chat; the provider was never at fault.
  if (normalized.includes(PROJECT_COMPUTER_UNRESPONSIVE_ERROR_CODE.toLowerCase())) {
    return PROJECT_COMPUTER_UNRESPONSIVE_PUBLIC_MESSAGE;
  }
  // The shared project computer restarts before its session limit; the turn saved on the way out.
  if (normalized.includes(PROJECT_VM_SESSION_LIMIT_ERROR_CODE.toLowerCase())) {
    return SESSION_LIMIT_PUBLIC_MESSAGE;
  }
  // A first switch to the project Drive is still copying files; the turn may
  // carry the code or only the reviewed message, and both mean "wait a bit".
  if (
    normalized.includes(DRIVE_BOOTSTRAP_PENDING.toLowerCase()) ||
    normalized.includes(DRIVE_BOOTSTRAP_PENDING_MESSAGE.toLowerCase())
  ) {
    return DRIVE_BOOTSTRAP_PENDING_PUBLIC_MESSAGE;
  }
  // Provider capacity responses are actionable, but the original payload may
  // contain request ids, account details, or arbitrary JSON. Keep one bounded
  // classification that covers the observed wording and close provider
  // variants without allowing raw text through the public transcript.
  if (
    /(?:selected\s+)?model\s+(?:is\s+)?at\s+capacity\b/.test(normalized) ||
    /(?:selected\s+)?model\s+capacity\s+(?:has\s+been\s+)?(?:reached|exhausted)\b/.test(normalized) ||
    /\bprovider\s+(?:is\s+)?at\s+capacity\b/.test(normalized)
  ) {
    return PROVIDER_CAPACITY_PUBLIC_MESSAGE;
  }
  if (/\b(429|rate.?limit|too many requests)\b/.test(normalized)) {
    return "The provider rate limit was reached. Please retry.";
  }
  if (/\b(timeout|timed out|deadline exceeded)\b/.test(normalized)) {
    return "The provider timed out. Please retry.";
  }
  if (
    /\b(401|authentication failed|authentication expired|expired authentication|unauthorized provider|invalid api key)\b/.test(
      normalized,
    )
  ) {
    return "The provider could not authenticate. Please retry or reconnect.";
  }
  return "The agent turn failed. Please retry.";
}
