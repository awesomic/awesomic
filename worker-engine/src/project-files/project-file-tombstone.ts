/** How long a deleted file or folder stays restorable before retention purges it. */
export const PROJECT_FILE_TOMBSTONE_RETENTION_DAYS = 30;

/**
 * True when a deletion is past retention (or its time is unreadable). The file
 * and folder restores both refuse such a tombstone: retention may already have
 * purged rows of it, so a restore could no longer bring back what was deleted.
 */
export function isExpiredTombstone(deletedAt: string, now = Date.now()): boolean {
  const deletedAtMs = Date.parse(deletedAt);
  return !Number.isFinite(deletedAtMs) || deletedAtMs <= now - PROJECT_FILE_TOMBSTONE_RETENTION_DAYS * 86_400_000;
}
