import type { PoolClient } from "pg";

type UploadStorageLockClient = Pick<PoolClient, "query">;

const acquireUploadStorageLockSql = `SELECT pg_advisory_lock(hashtextextended($1, 0))`;
const tryAcquireUploadStorageLockSql = `SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked`;
const releaseUploadStorageLockSql = `SELECT pg_advisory_unlock(hashtextextended($1, 0))`;

export async function acquireUploadStorageLock(db: UploadStorageLockClient, storageKey: string): Promise<void> {
  await db.query(acquireUploadStorageLockSql, [storageKey]);
}

export async function tryAcquireUploadStorageLock(db: UploadStorageLockClient, storageKey: string): Promise<boolean> {
  const result = await db.query<{ locked: boolean }>(tryAcquireUploadStorageLockSql, [storageKey]);
  return result.rows[0]?.locked === true;
}

export async function releaseUploadStorageLock(db: UploadStorageLockClient, storageKey: string): Promise<void> {
  await db.query(releaseUploadStorageLockSql, [storageKey]);
}
