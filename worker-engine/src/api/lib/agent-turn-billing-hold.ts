// Not in the open-source edition. Private source: same path.
// No billing hold in this edition: a refused first send is answered with its refusal, never saved on hold.
import type { SubmitAgentTurnResult } from "@/api/lib/agent-turn-submit-inputs.ts";
import { quotaRefusedError } from "@/api/routes/agent-compact-policy.ts";

export type BillingHeldTurnInput = any;

export async function saveBillingHeldFirstTurn(
  _deps: unknown,
  input: BillingHeldTurnInput,
): Promise<Extract<SubmitAgentTurnResult, { kind: "held" }>> {
  throw quotaRefusedError(input.quota);
}
