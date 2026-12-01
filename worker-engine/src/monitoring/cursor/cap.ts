// Not in the open-source edition. Private source: same path.
// Cursor is never enabled here: the turn guard answers as the private one does with the flag off.
import { ValidationError } from "@/shared/index.ts";

export type CursorMonthlySpend = any;

export async function getCursorMonthlySpend(_pool: unknown, capUsd: number) {
  return { spentUsd: 0, capUsd, exceeded: false };
}

export async function assertCursorTurnAllowed(_pool: unknown): Promise<void> {
  throw new ValidationError("provider is not available", { provider: "cursor provider is not enabled" });
}
