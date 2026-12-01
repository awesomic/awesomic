import {
  type AgentProvider,
  type AgentTurnFailureCause,
  WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX,
} from "../api/agent-session";
import { PROVIDER_LIMIT_SETTINGS_HREF } from "./provider-auth-failure";

const PROVIDER_LABELS: Record<AgentProvider, string> = {
  claude: "Anthropic",
  codex: "OpenAI",
  cursor: "Cursor",
  opencode: "OpenCode",
};

export interface ProviderErrorPresentation {
  message: string;
  providerLabel: string;
}

export interface ProviderErrorInput {
  message: string;
  provider?: AgentProvider | undefined;
  causeCode?: AgentTurnFailureCause | null | undefined;
}

/**
 * Keeps the adapter-extracted provider message unchanged and adds only the
 * trusted source label used by the ordinary chat row.
 */
export function providerErrorPresentation({
  message,
  provider,
  causeCode,
}: ProviderErrorInput): ProviderErrorPresentation | null {
  // `provider` is never copied from a provider payload. The loop attaches it
  // only when an adapter normalized this terminal error directly from that
  // provider's output. A Studio-owned cause still wins if a malformed legacy
  // row also carries a provider field.
  if (provider === undefined || causeCode != null) return null;
  return { message, providerLabel: PROVIDER_LABELS[provider] };
}

/**
 * The worker's fixed public copy for Studio-owned failures the person can act
 * on. Mirrors the same-named constants in
 * `worker-engine/src/agent/public-agent-envelope.ts` (parity-tested there).
 * Exact strings, so no internal text can match.
 */
export const DISK_FULL_PUBLIC_MESSAGE =
  "This project's computer ran out of disk space. Your files are safe. It clears when the computer restarts, usually 10 minutes after the last chat here finishes and within a day at most; send your message again then. If it still happens after that, contact support so we can free up space.";
export const SESSION_LIMIT_PUBLIC_MESSAGE =
  "This project's computer reached its session limit. Your changes are saved. Send your message again to continue on a fresh computer.";
export const DRIVE_BOOTSTRAP_PENDING_PUBLIC_MESSAGE =
  "This project's files are still being moved to its computer. Try again in a few minutes.";
export const PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE =
  "The connection to the agent kept dropping, so Studio stopped after 10 tries. Your work so far is saved. Send a message to continue.";
export const REPLY_INTERRUPTED_PUBLIC_MESSAGE =
  "The agent's reply was interrupted before all of it arrived. Your work so far is saved. Send a message to continue.";
export const PROJECT_COMPUTER_LOST_PUBLIC_MESSAGE =
  "The project computer shut down while the agent was working. Your work so far is saved. Send a message to continue.";
export const PROJECT_COMPUTER_UNRESPONSIVE_PUBLIC_MESSAGE =
  "This project's computer stopped responding while it was getting this chat ready. Your work so far is saved. Send your message again in a minute.";
export const PROVIDER_CAPACITY_PUBLIC_MESSAGE =
  "The selected model is at capacity. Please try another model or try again later.";
export const STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE =
  "The selected model is unavailable right now because of a problem on Studio's side. Nothing is wrong with your account. Please try another model or try again later.";

const STUDIO_PUBLIC_NOTICES: ReadonlyMap<string, { title: string; body: string }> = new Map([
  [DISK_FULL_PUBLIC_MESSAGE, { title: "The project computer ran out of disk space", body: DISK_FULL_PUBLIC_MESSAGE }],
  [SESSION_LIMIT_PUBLIC_MESSAGE, { title: "The project computer restarted", body: SESSION_LIMIT_PUBLIC_MESSAGE }],
  [
    DRIVE_BOOTSTRAP_PENDING_PUBLIC_MESSAGE,
    { title: "Still moving files to the project computer", body: DRIVE_BOOTSTRAP_PENDING_PUBLIC_MESSAGE },
  ],
  [
    PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE,
    { title: "The agent's connection kept dropping", body: PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE },
  ],
  [
    REPLY_INTERRUPTED_PUBLIC_MESSAGE,
    { title: "The agent's reply was interrupted", body: REPLY_INTERRUPTED_PUBLIC_MESSAGE },
  ],
  [
    PROJECT_COMPUTER_LOST_PUBLIC_MESSAGE,
    { title: "The project computer shut down", body: PROJECT_COMPUTER_LOST_PUBLIC_MESSAGE },
  ],
  [
    PROJECT_COMPUTER_UNRESPONSIVE_PUBLIC_MESSAGE,
    { title: "The project computer is not responding", body: PROJECT_COMPUTER_UNRESPONSIVE_PUBLIC_MESSAGE },
  ],
  [PROVIDER_CAPACITY_PUBLIC_MESSAGE, { title: "The model is at capacity", body: PROVIDER_CAPACITY_PUBLIC_MESSAGE }],
  [
    STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE,
    { title: "The model is unavailable right now", body: STUDIO_PROVIDER_UNAVAILABLE_PUBLIC_MESSAGE },
  ],
]);

export interface StudioErrorNotice {
  title: string;
  body: string;
  settingsHref?: string;
}

/**
 * The few Studio-classified failures the person can fix themselves, told in
 * their words. Every other cause is Studio's own, and a new member stays
 * silent until it is named here.
 *
 * `workspace_restore_failed` shows the worker's own text only when it opens
 * with the reviewed prefix: that copy names the limit the project crossed and
 * what to change (for a big project, the `ignore` list). Any other restore
 * text is internal and stays hidden.
 *
 * A Studio-owned failure whose text is exactly one of the worker's fixed
 * public copies (full disk, session limit, runtime crash, Drive still moving)
 * shows that copy. Provider-attributed text never takes this path.
 */
export function studioErrorNotice({ causeCode, message, provider }: ProviderErrorInput): StudioErrorNotice | null {
  if (causeCode === "custom_proxy_auth_rejected") {
    return {
      title: "Your proxy rejected its token",
      body: "Studio sent this turn through your custom proxy and the proxy answered 401 Unauthorized. If it keeps happening, disconnect the proxy in Agent Settings and connect it again with its current token, or move another account above it.",
      settingsHref: PROVIDER_LIMIT_SETTINGS_HREF,
    };
  }
  if (causeCode === "workspace_restore_failed" && message.startsWith(WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX)) {
    return { title: "Studio could not get this chat ready", body: message };
  }
  if (provider !== undefined && causeCode == null) return null;
  return STUDIO_PUBLIC_NOTICES.get(message) ?? null;
}
