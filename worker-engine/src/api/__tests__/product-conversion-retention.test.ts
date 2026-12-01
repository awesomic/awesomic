import { describe, expect, test } from "bun:test";
import {
  deleteExpiredProductConversionEvents,
  PRODUCT_CONVERSION_RETENTION_DAYS,
} from "../product-conversion-retention.ts";

describe("product conversion retention", () => {
  test("pins the approved retention window", () => {
    expect(PRODUCT_CONVERSION_RETENTION_DAYS).toBe(90);
  });

  test("deletes only rows whose 90-day expiry has passed", async () => {
    const calls: string[] = [];
    const count = await deleteExpiredProductConversionEvents({
      query: async (sql: string) => {
        calls.push(sql);
        return { rowCount: 3 };
      },
    } as never);

    expect(count).toBe(3);
    expect(calls).toEqual(["DELETE FROM product_conversion_events WHERE expires_at <= now()"]);
  });
});
