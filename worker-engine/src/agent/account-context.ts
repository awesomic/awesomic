// Not in the open-source edition. Private source: same path.
// The open-source edition sells nothing: no account block reaches the prompt.

// biome-ignore lint/suspicious/noExplicitAny: hidden type (edition stub rule 3).
export type AgentAccountContext = any;
// biome-ignore lint/suspicious/noExplicitAny: hidden type (edition stub rule 3).
export type AccountCatalogReader = any;

export function createAccountCatalogReader(_read: () => Promise<unknown>): AccountCatalogReader {
  return async () => null;
}

export async function loadAgentAccountContext(_deps: unknown, _subject: unknown): Promise<AgentAccountContext | null> {
  return null;
}

export function formatAgentAccountContext(
  _account: AgentAccountContext | null | undefined,
  _now?: Date,
): string | null {
  return null;
}
