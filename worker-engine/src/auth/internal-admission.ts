import { ForbiddenError } from "@/shared/errors.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";

const INTERNAL_ADMISSION_MODE_ENV = "INTERNAL_ADMISSION_MODE";

export type InternalAdmissionMode = "public" | "invite-only";

/**
 * Parse the deployment-owned account admission policy once at worker startup.
 * An unset value preserves Studio's public signup behavior; any configured value
 * is closed so a typo cannot silently reopen an invite-only deployment.
 */
export function parseInternalAdmissionMode(value: string | undefined, publicAppUrl?: string): InternalAdmissionMode {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    const host = publicAppUrl ? new URL(publicAppUrl).hostname : null;
    if (host && instanceDefaults.inviteOnlyAppHosts.includes(host)) {
      throw new Error(`${INTERNAL_ADMISSION_MODE_ENV}=invite-only is required for ${host}`);
    }
    return "public";
  }
  if (normalized === "invite-only") return normalized;
  throw new Error(`${INTERNAL_ADMISSION_MODE_ENV} must be "invite-only" when set`);
}

export function requirePublicAdmission(mode: InternalAdmissionMode): void {
  if (mode === "invite-only") {
    throw new ForbiddenError("New accounts require a personal invitation link");
  }
}
