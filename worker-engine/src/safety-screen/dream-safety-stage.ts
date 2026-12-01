// Not in the open-source edition. Private source: same path.

// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export type SafetyFetch = any;
// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export type DreamSafetyStage = any;

/** The open-source edition never screens chats: the dream runs the Personal Memory refresh only. */
export function composeSafetyStage(_input: unknown): DreamSafetyStage | undefined {
  return undefined;
}
