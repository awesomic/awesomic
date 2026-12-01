export const VERCEL_SNAPSHOT_STORAGE_USD_PER_DECIMAL_GB_MONTH = 0.08;
const DECIMAL_BYTES_PER_GB = 1_000_000_000;

/**
 * Estimate one snapshot's monthly Vercel storage price from its reported byte
 * size. This is display-only provider metadata, never a usage record or debit.
 */
export function estimateVercelSnapshotStorageMonthlyUsd(sizeBytes: number | null): number | null {
  if (sizeBytes === null || !Number.isFinite(sizeBytes) || sizeBytes < 0) return null;
  return (sizeBytes / DECIMAL_BYTES_PER_GB) * VERCEL_SNAPSHOT_STORAGE_USD_PER_DECIMAL_GB_MONTH;
}
