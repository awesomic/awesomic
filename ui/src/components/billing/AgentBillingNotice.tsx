// Not in the open-source edition. Private source: same path.
// Nothing is sold in this edition: no plan notice above the chat composer.

export function useChatPlanRequired(hold: { held: boolean }, _trialDailyUsed?: unknown): boolean {
  return hold.held;
}

export function AgentBillingNotice(_props: { hold: unknown; trialDailyUsed?: unknown; taskId?: string | null }): null {
  return null;
}
