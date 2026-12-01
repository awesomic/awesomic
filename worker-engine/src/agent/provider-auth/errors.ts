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

  constructor(
    code: ProviderSubscriptionErrorCode,
    options: {
      releaseBlocked?: boolean;
      statusWriteFailed?: boolean;
      retryCredentialRelease?: () => Promise<void>;
      releaseContainment?: ProviderAuthContainmentRelease;
    } = {},
  ) {
    super(PROVIDER_SUBSCRIPTION_ERROR_COPY[code]);
    this.name = "ProviderSubscriptionTurnError";
    this.code = code;
    this.releaseBlocked = options.releaseBlocked === true;
    this.statusWriteFailed = options.statusWriteFailed === true;
    this.retryCredentialRelease = options.retryCredentialRelease;
    this.releaseContainment = options.releaseContainment;
  }
}
