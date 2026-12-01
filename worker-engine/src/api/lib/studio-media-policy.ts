import { STUDIO_MEDIA_POLICY_STANDARD, type StudioMediaPolicy } from "@/agent/message-execution-context.ts";
import { quotaRefusedError } from "@/api/routes/agent-compact-policy.ts";
import type { BillingService } from "@/billing/billing-service.ts";

/** Mint the server-owned media fact only from an exact authenticated quota check. */
export async function authorizeStudioMediaPolicy(
  billingService: Pick<BillingService, "checkQuota"> | undefined,
  userId: string | null | undefined,
  teamId: string | null | undefined,
  /** The task the turn runs on; `null` when the caller creates it after this check. */
  taskId: string | null,
): Promise<StudioMediaPolicy | undefined> {
  if (!billingService || !userId) return undefined;
  const quota = await billingService.checkQuota(userId, teamId, undefined, { admitsTurn: { taskId } });
  if (!quota.allowed) throw quotaRefusedError(quota);
  return STUDIO_MEDIA_POLICY_STANDARD;
}
