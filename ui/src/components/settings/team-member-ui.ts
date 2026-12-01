import { cva } from "class-variance-authority";
import type { MemberSpendLimit } from "@/api/teams";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** Customer-facing roles: owner and member. Internal roles (admin) display as "member". */
export function displayTeamRole(role: string): "owner" | "member" {
  return role === "owner" ? "owner" : "member";
}

/** How one member's spending limit reads in the member list and on their card. */
export function spendLimitSummary(limit: MemberSpendLimit | null): { text: string; usedUp: boolean } {
  if (limit === null) return { text: "No spending limit", usedUp: false };
  if (limit.remainingUsd <= 0) {
    return { text: `Limit used up: ${usd.format(limit.spentUsd)} of ${usd.format(limit.limitUsd)}`, usedUp: true };
  }
  return { text: `${usd.format(limit.remainingUsd)} left of ${usd.format(limit.limitUsd)} limit`, usedUp: false };
}

/** The summary line's tone, shared by the member list and the member card. */
export const spendLimitSummaryVariants = cva("text-xs tabular-nums", {
  variants: {
    usedUp: {
      true: "text-destructive",
      false: "text-muted-foreground",
    },
  },
  defaultVariants: { usedUp: false },
});

/**
 * The limit field as typed: empty means no limit, otherwise a non-negative USD amount
 * kept to cents the way the server stores it.
 */
export function parseSpendLimitInput(text: string): { ok: true; limitUsd: number | null } | { ok: false } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, limitUsd: null };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return { ok: false };
  return { ok: true, limitUsd: Math.round(value * 100) / 100 };
}
