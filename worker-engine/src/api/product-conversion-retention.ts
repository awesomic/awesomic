import type { PgPool } from "@/db/pool.ts";

export const PRODUCT_CONVERSION_RETENTION_DAYS = 90;
export const DELETE_EXPIRED_PRODUCT_CONVERSION_EVENTS_SQL =
  "DELETE FROM product_conversion_events WHERE expires_at <= now()";

export async function deleteExpiredProductConversionEvents(pool: PgPool): Promise<number> {
  const result = await pool.query(DELETE_EXPIRED_PRODUCT_CONVERSION_EVENTS_SQL);
  return result.rowCount ?? 0;
}
