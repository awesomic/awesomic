/**
 * A chat archived in this browser is hidden locally until every list has caught
 * up with the server. Releasing that suppression is the delicate part:
 *
 * - too early and a request that started before the archive lands afterwards
 *   and puts the row back;
 * - never, and a chat unarchived from another device stays invisible here
 *   until a full reload.
 *
 * So an id is released only once the archive request itself has been confirmed
 * AND a sidebar projection has arrived since that confirmation. Absence from
 * the projection is not evidence on its own — a collapsed project reports no
 * chats at all.
 */
export interface PendingArchivedChat {
  /** True once `POST /tasks/:id/archive` resolved. */
  confirmed: boolean;
  /** Projection revision observed at the moment of confirmation. */
  confirmedAtRevision: number;
}

export function selectSettledArchivedChatIds(
  pending: ReadonlyMap<string, PendingArchivedChat>,
  projectionRevision: number,
): string[] {
  const settled: string[] = [];
  for (const [chatId, entry] of pending) {
    if (!entry.confirmed) continue;
    if (projectionRevision <= entry.confirmedAtRevision) continue;
    settled.push(chatId);
  }
  return settled;
}

/**
 * Which pre-server archive ids must stay in local storage. An id leaves only
 * once its own `POST /tasks/:id/archive` has succeeded — if the migration is
 * interrupted (reload, background kill, lost network) everything unconfirmed
 * remains, so the next load retries it instead of dropping the archive intent
 * and returning the chat to the sidebar.
 */
export function selectRemainingLegacyArchiveIds(stored: readonly string[], migrated: readonly string[]): string[] {
  return stored.filter((id) => !migrated.includes(id));
}
