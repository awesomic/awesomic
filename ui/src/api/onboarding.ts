import type { OnboardingFlagKey, OnboardingFlagStatus } from "@/lib/onboarding/onboarding-state";
import { request } from "./client";

export async function updateWelcomeApi(status: OnboardingFlagStatus): Promise<{ onboarding: unknown }> {
  return request<{ onboarding: unknown }>("/auth/me/onboarding", {
    method: "PATCH",
    body: { welcome: status },
  });
}

/** Answers one first-run flag (`inviteTeam` → `invite_team` on the wire); the server merges it into the stored flags. */
export async function updateOnboardingFlagApi(
  key: OnboardingFlagKey,
  status: OnboardingFlagStatus,
): Promise<{ onboarding: unknown }> {
  return request<{ onboarding: unknown }>("/auth/me/onboarding", { method: "PATCH", body: { [key]: status } });
}
