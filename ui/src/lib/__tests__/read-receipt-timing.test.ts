import { describe, expect, test } from "bun:test";
import {
  createTaskReadReceiptBody,
  READ_RECEIPT_POLL_INTERVAL_MS,
  shouldSendReadReceipt,
} from "../read-receipt-timing";

describe("read receipt timing", () => {
  test("keeps the visible-tab cadence and snake-case wire body explicit", () => {
    expect(READ_RECEIPT_POLL_INTERVAL_MS).toBe(15_000);
    expect(createTaskReadReceiptBody("2026-08-10T10:00:00.000Z")).toEqual({ activity_at: "2026-08-10T10:00:00.000Z" });
  });

  test("dedupes dual projections inside a cadence window, sends at its boundary, and sends newer activity immediately", () => {
    const initial = { activityAt: "2026-08-11T02:00:00.000Z", sentAtMs: 10_000 };
    expect(shouldSendReadReceipt(initial, initial.activityAt, 10_001)).toBe(false);
    expect(shouldSendReadReceipt(initial, initial.activityAt, 10_000 + READ_RECEIPT_POLL_INTERVAL_MS)).toBe(true);
    expect(shouldSendReadReceipt(initial, "2026-08-11T02:00:01.000Z", 10_001)).toBe(true);
  });
});
