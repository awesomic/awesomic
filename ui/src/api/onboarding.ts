import type { OnboardingFlagStatus } from "@/lib/onboarding/onboarding-state";
import { request } from "./client";

export async function updateWelcomeApi(status: OnboardingFlagStatus): Promise<{ onboarding: unknown }> {
  return request<{ onboarding: unknown }>("/auth/me/onboarding", {
    method: "PATCH",
    body: { welcome: status },
  });
}
