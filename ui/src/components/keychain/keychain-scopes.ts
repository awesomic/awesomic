import type { KeychainEntry, KeychainScopeType } from "@/api/keychain";

/** Highest precedence first: a project key beats a personal key, which beats a team key. */
export const KEYCHAIN_SCOPE_PRECEDENCE: readonly KeychainScopeType[] = ["project", "user", "team"];

export const KEYCHAIN_SCOPE_LABELS: Record<KeychainScopeType, string> = {
  project: "This project",
  user: "Just me",
  team: "Team",
};

export const KEYCHAIN_SCOPE_SUBTITLES: Record<KeychainScopeType, string> = {
  project: "Every chat in this project, including teammates' and scheduled runs.",
  user: "Only messages you send in your team's projects — shared chats mark each use, never a teammate's.",
  team: "Every teammate's agent in every team project.",
};

/** Hidden keys per project, team keys included; the server enforces the same limit. */
export const KEYCHAIN_SEALED_LIMIT = 20;
/** The sheet starts counting down once this many hidden keys exist. */
export const KEYCHAIN_SEALED_WARN_AT = 18;

export const KEYCHAIN_COPY = {
  empty: "Paste a key the agent should use.",
  footer: "Keys are available to commands the agent runs; the preview app does not get them yet.",
  sealedMark: "Agent can't see it",
  readableMark: "Agent can read it",
  readableHint: "The agent and its model can see this while working — use limited keys.",
  teamReadOnly: "Managed by team admins",
} as const;

export function sealedHint(host: string): string {
  return `Added to requests to ${host} from any chat in this project. Stored by the sandbox provider's firewall; nobody in Studio can read it.`;
}

export type KeychainEntriesByScope = Partial<Record<KeychainScopeType, KeychainEntry[]>>;

/**
 * The lower-precedence scopes that also hold this name. Their copies are not used
 * wherever this entry applies, so the row says so once.
 */
export function shadowedScopes(entry: KeychainEntry, lists: KeychainEntriesByScope): KeychainScopeType[] {
  const below = KEYCHAIN_SCOPE_PRECEDENCE.slice(KEYCHAIN_SCOPE_PRECEDENCE.indexOf(entry.scopeType) + 1);
  return below.filter((scope) => lists[scope]?.some((other) => other.name === entry.name));
}

export function shadowedLine(scope: KeychainScopeType): string {
  return `Also set in ${KEYCHAIN_SCOPE_LABELS[scope]} — not used here`;
}

/** `•••• 4f2a` for long values, `••••` otherwise. */
export function maskedValue(entry: Pick<KeychainEntry, "maskedTail">): string {
  return entry.maskedTail ? `•••• ${entry.maskedTail}` : "••••";
}
