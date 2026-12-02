import {
  PROVIDER_SUBSCRIPTION_ERROR_COPY,
  type ProviderSubscriptionErrorCode,
} from "@/integrations/provider-subscription-contract.ts";
import type { ProviderAuthContainmentRelease } from "@/queue/provider-auth-containment.ts";

export class ProviderSubscriptionTurnError extends Error {
  readonly code: ProviderSubscriptionErrorCode;
  readonly releaseBlocked: boolean;
  readonly statusWriteFailed: boolean;
  readonly retryCredentialRelease?: () => Promise<void>;
  readonly releaseContainment?: ProviderAuthContainmentRelease;
  /**
   * The person's account a `risk_ack_required` refusal is about. An id only,
   * never its label: the lifecycle row is visible to every viewer of the chat,
   * and only the account's owner resolves the label (Agent Settings' list).
   */
  readonly accountId?: string;

  constructor(
    code: ProviderSubscriptionErrorCode,
    options: {
      releaseBlocked?: boolean;
      statusWriteFailed?: boolean;
      retryCredentialRelease?: () => Promise<void>;
      releaseContainment?: ProviderAuthContainmentRelease;
      accountId?: string;
    } = {},
  ) {
    super(PROVIDER_SUBSCRIPTION_ERROR_COPY[code]);
    this.name = "ProviderSubscriptionTurnError";
    this.code = code;
    this.releaseBlocked = options.releaseBlocked === true;
    this.statusWriteFailed = options.statusWriteFailed === true;
    this.retryCredentialRelease = options.retryCredentialRelease;
    this.releaseContainment = options.releaseContainment;
    if (options.accountId) this.accountId = options.accountId;
  }
}
