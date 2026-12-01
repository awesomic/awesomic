import { describe, expect, test } from "bun:test";
import { isOrphanedCharge, isRecoveryAllowed, resolveLifecycleAction } from "../runtime-status.ts";

describe("resolveLifecycleAction — start", () => {
  test("accepted only from paused", () => {
    const ok = resolveLifecycleAction("start", "paused");
    expect(ok).toEqual({ ok: true, nextStatus: "active", fromStatuses: ["paused"] });
  });

  test.each([
    "payment_past_due",
    "suspended",
    "abuse_suspended",
    "deleting",
    "provision_failed",
    "deleted",
    "active",
  ] as const)("rejected from %s", (from) => {
    const res = resolveLifecycleAction("start", from);
    expect(res.ok).toBe(false);
  });
});

describe("resolveLifecycleAction — stop/reboot", () => {
  test("reboot resolves to rebooting, never provisioning", () => {
    const res = resolveLifecycleAction("reboot", "active");
    expect(res).toMatchObject({ ok: true, nextStatus: "rebooting" });
    expect(res.ok && res.nextStatus).not.toBe("provisioning");
  });

  test("stop resolves to paused from a running state", () => {
    expect(resolveLifecycleAction("stop", "active")).toMatchObject({ ok: true, nextStatus: "paused" });
  });

  test.each([
    "payment_past_due",
    "suspended",
    "abuse_suspended",
    "deleting",
    "deleted",
  ] as const)("stop/reboot rejected from %s (cannot re-power a cut-off Droplet)", (from) => {
    expect(resolveLifecycleAction("stop", from).ok).toBe(false);
    expect(resolveLifecycleAction("reboot", from).ok).toBe(false);
  });
});

describe("resolveLifecycleAction — delete", () => {
  test("accepted from a live state", () => {
    expect(resolveLifecycleAction("delete", "active")).toMatchObject({ ok: true, nextStatus: "deleting" });
    expect(resolveLifecycleAction("delete", "suspended")).toMatchObject({ ok: true, nextStatus: "deleting" });
  });

  test("rejected when already deleting/deleted", () => {
    expect(resolveLifecycleAction("delete", "deleting").ok).toBe(false);
    expect(resolveLifecycleAction("delete", "deleted").ok).toBe(false);
  });
});

describe("isRecoveryAllowed", () => {
  test("recovers a non-payment suspended/past_due server", () => {
    expect(isRecoveryAllowed("payment_past_due")).toBe(true);
    expect(isRecoveryAllowed("suspended")).toBe(true);
  });

  test("never auto-revives an abuse-suspended or destroyed server", () => {
    expect(isRecoveryAllowed("abuse_suspended")).toBe(false);
    expect(isRecoveryAllowed("deleting")).toBe(false);
    expect(isRecoveryAllowed("deleted")).toBe(false);
  });
});

describe("isOrphanedCharge", () => {
  test.each([
    "abuse_suspended",
    "provision_failed",
    "deleting",
    "deleted",
  ] as const)("%s is an orphaned charge (payment funds no live/recoverable server → manual void/refund)", (status) => {
    expect(isOrphanedCharge(status)).toBe(true);
  });

  test.each([
    // Healthy pre-active/running statuses: a first subscription payment here is
    // routine and must NOT be flagged for manual intervention (Finding #3).
    "quoted",
    "checkout_pending",
    "paid_awaiting_provision",
    "provisioning",
    "bootstrapping",
    "active",
    "rebooting",
    "paused",
    // Recovery-allowed statuses are handled by the recovery path, not orphaned.
    "payment_past_due",
    "suspended",
  ] as const)("%s is NOT an orphaned charge", (status) => {
    expect(isOrphanedCharge(status)).toBe(false);
  });
});
