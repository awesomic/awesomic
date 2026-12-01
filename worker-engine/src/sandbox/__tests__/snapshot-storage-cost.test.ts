import { describe, expect, test } from "bun:test";
import {
  estimateVercelSnapshotStorageMonthlyUsd,
  VERCEL_SNAPSHOT_STORAGE_USD_PER_DECIMAL_GB_MONTH,
} from "../snapshot-storage-cost.ts";

describe("estimateVercelSnapshotStorageMonthlyUsd", () => {
  test("uses Vercel's decimal GB monthly rate", () => {
    expect(VERCEL_SNAPSHOT_STORAGE_USD_PER_DECIMAL_GB_MONTH).toBe(0.08);
    expect(estimateVercelSnapshotStorageMonthlyUsd(1_000_000_000)).toBe(0.08);
    expect(estimateVercelSnapshotStorageMonthlyUsd(2_500_000_000)).toBe(0.2);
  });

  test("keeps zero-sized snapshots at the lower boundary and rejects invalid provider metadata", () => {
    expect(estimateVercelSnapshotStorageMonthlyUsd(0)).toBe(0);
    expect(estimateVercelSnapshotStorageMonthlyUsd(null)).toBeNull();
    expect(estimateVercelSnapshotStorageMonthlyUsd(-1)).toBeNull();
    expect(estimateVercelSnapshotStorageMonthlyUsd(Number.NaN)).toBeNull();
  });
});
