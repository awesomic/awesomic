import { type ModelAccess, modelKeyErrorCode, modelKeyErrorCopy, saveServerProviderKey } from "@/api/model-access";
import {
  connectClaudeSubscription,
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
  providerSubscriptionErrorCode,
} from "@/api/provider-subscriptions";
import type { DetectedProviderKey } from "@/lib/provider-key-detect";
import { useModelAccessStore } from "@/stores/model-access-store";

export type SaveDetectedKeyResult = { ok: true; access: ModelAccess | null } | { ok: false; message: string };

const CLAUDE_PLAN_LABEL = "Claude plan";
const CLAUDE_PLAN_FAILED_COPY = "Claude didn't accept that token. Run claude setup-token again and paste the new one.";

/**
 * Saves what the paste field or the composer detected: a server API key through
 * `PUT /model-access/keys/:provider`, a Claude plan token as the person's own Claude account.
 * Then re-reads model access, so the caller can tell whether the prompt can run now.
 * The key is only ever passed to the save call: never logged, never put in a message.
 */
export async function saveDetectedKey(detected: DetectedProviderKey): Promise<SaveDetectedKeyResult> {
  try {
    if (detected.kind === "api_key") {
      await saveServerProviderKey(detected.provider, detected.key);
    } else {
      await connectClaudeSubscription({
        setupToken: detected.key,
        riskAckVersion: PROVIDER_SUBSCRIPTION_RISK_ACK_VERSION,
        label: CLAUDE_PLAN_LABEL,
      });
    }
  } catch (error) {
    if (detected.kind === "api_key") {
      return { ok: false, message: modelKeyErrorCopy(modelKeyErrorCode(error), detected.provider) };
    }
    const code = providerSubscriptionErrorCode(error);
    return { ok: false, message: code ? PROVIDER_SUBSCRIPTION_ERROR_COPY[code] : CLAUDE_PLAN_FAILED_COPY };
  }
  return { ok: true, access: await useModelAccessStore.getState().refresh() };
}
