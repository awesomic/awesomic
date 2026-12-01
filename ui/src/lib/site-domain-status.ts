import type { SiteDomain } from "@/api/sites";

export type DomainStatusTone = "success" | "warning" | "neutral";

/**
 * Badge label and tone per server status; a new status fails typecheck until it
 * is named here. `pending` covers both DNS not found yet and the HTTPS
 * certificate still issuing, so its label names neither.
 */
export const DOMAIN_STATUS: Record<SiteDomain["status"], { label: string; tone: DomainStatusTone }> = {
  active: { label: "Connected", tone: "success" },
  pending: { label: "Awaiting verification", tone: "warning" },
  disabled: { label: "Disabled", tone: "neutral" },
};

/**
 * The line under a domain's name. No verification date: the API's `verified_at`
 * is the row's last update, which also moves when the primary domain changes.
 */
export function domainDescription(domain: Pick<SiteDomain, "kind" | "isPrimary" | "status">): string {
  const parts = [domain.kind === "free_subdomain" ? "Free Awesomic subdomain" : "Custom domain"];
  if (domain.kind === "custom" && domain.status === "active") parts.push("DNS verified");
  if (domain.isPrimary) parts.push("Primary");
  return parts.join(" · ");
}
