import { describe, expect, test } from "bun:test";
import { READ_RECEIPT_POLL_INTERVAL_MS } from "../../../../ui/src/lib/read-receipt-timing.ts";
import { PUSH_READ_RECEIPT_RECHECK_DELAY_MS } from "../push-timing.ts";

describe("push receipt timing contract", () => {
  test("requires two visible-tab cadence windows before a sender may notify", () => {
    expect(PUSH_READ_RECEIPT_RECHECK_DELAY_MS).toBeGreaterThanOrEqual(READ_RECEIPT_POLL_INTERVAL_MS * 2);
  });
});
