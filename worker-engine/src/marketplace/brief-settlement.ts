// Not in the open-source edition. Private source: same path.
//
// Talent briefs are not in this edition: a reply is saved as the agent wrote it.

export async function settleHumanBriefTurn(
  _client: unknown,
  input: { sessionId: string; assistantText: string; catalog: unknown; brands: readonly unknown[] },
): Promise<string> {
  return input.assistantText;
}

export async function announceBriefTurnSettled(..._args: unknown[]): Promise<void> {}
