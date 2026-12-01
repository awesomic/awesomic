import type Redis from "ioredis";
import { configuredDirectLoginProviders } from "@/api/routes/direct-oauth.ts";
import type { InternalAdmissionMode } from "@/auth/internal-admission.ts";
import type { DirectLoginProvider } from "@/auth/oauth/direct-login-providers.ts";

/** The direct providers `/auth/admission` advertises to the native shell; invite-only never offers sign-up. */
export function admissionDirectProviders(mode: InternalAdmissionMode, redis?: Redis): DirectLoginProvider[] {
  return mode === "invite-only" ? [] : configuredDirectLoginProviders(redis);
}
