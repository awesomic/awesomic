/**
 * Self-echo policy for `video_graph_updated`: decides whether an incoming graph
 * revision is this client's own work or a genuine remote edit.
 *
 * Why this is its own module: the graph-save route publishes the SSE event after
 * `COMMIT` but BEFORE writing the PUT's HTTP response, so a client's own commit
 * reliably races ahead of its own response. At that instant the store's
 * `graphRevision` is still the pre-save value and `graphDirty` is true — exactly
 * the shape conflict detection keys on — so without this policy a successful
 * save surfaces to the user as "the canvas changed elsewhere".
 *
 * The decision is pure and injected with the two pieces of store state it needs,
 * so it can be tested directly instead of through the store's module-scoped save
 * internals. Only the issued-mutation ledger lives here as state, because this
 * module is its sole writer and reader.
 */

/**
 * How many recently-issued mutation ids to remember. Only the newest can still
 * be in flight, so the ledger is bounded rather than unbounded-growing.
 */
export const SELF_MUTATION_MEMORY = 50;

const issuedMutationIds: string[] = [];

/**
 * Record a `clientMutationId` this client is about to send. Must be called
 * BEFORE the PUT is awaited: the server's echo can arrive first, and it has to
 * be recognisable as ours by then.
 */
export function rememberSelfMutation(id: string): void {
  issuedMutationIds.push(id);
  if (issuedMutationIds.length > SELF_MUTATION_MEMORY) {
    issuedMutationIds.splice(0, issuedMutationIds.length - SELF_MUTATION_MEMORY);
  }
}

/** True when this client issued that mutation id (and it is still remembered). */
export function hasIssuedMutation(id: string | null | undefined): boolean {
  return id != null && issuedMutationIds.includes(id);
}

/** Drop the ledger. Test-only seam so cases cannot leak ids into each other. */
export function resetSelfMutationLedger(): void {
  issuedMutationIds.length = 0;
}

/**
 * Is this revision our own echo rather than a remote edit? Two independent
 * layers, so the guarantee survives a server old enough to omit the origin id:
 *   1. origin identity — the event echoes back a `clientMutationId` we issued;
 *   2. in-flight suppression — a save of ours has not settled yet AND the
 *      revision is no higher than the one that save will produce.
 *
 * Layer 2 is deliberately SCOPED to `pendingSaveExpectedRevision`. Suppressing
 * every event during an in-flight save loses a genuine remote edit outright:
 * the reconcile path also declines to hydrate, nothing re-runs once the PUT
 * settles, and a user who then stops editing keeps a stale canvas with no
 * conflict notice. (The server's revision CAS does NOT save us there — it only
 * fires if the user happens to save again.) A revision ABOVE the one our save
 * will produce cannot be ours, so it must still surface as a conflict.
 */
export function isSelfOriginatedGraphRevision(input: {
  originClientMutationId: string | null | undefined;
  savePending: boolean;
  incomingRevision?: number;
  pendingSaveExpectedRevision?: number | null;
}): boolean {
  if (hasIssuedMutation(input.originClientMutationId)) return true;
  if (!input.savePending) return false;
  // Without a revision to compare (or an unknown expected revision) fall back to
  // the unscoped behaviour: the save is ours and we cannot tell them apart.
  if (input.incomingRevision == null || input.pendingSaveExpectedRevision == null) return true;
  return input.incomingRevision <= input.pendingSaveExpectedRevision;
}

/**
 * Highest revision this client already owns — the store's revision or the last
 * one the server acknowledged, whichever is further ahead. A revision at or
 * below this watermark cannot be news.
 */
export function graphRevisionWatermark(storeRevision: number, acknowledgedRevision: number | null): number {
  return Math.max(storeRevision, acknowledgedRevision ?? 0);
}

/**
 * The whole decision in one call: should this incoming revision be surfaced to
 * the user as "the canvas changed elsewhere"?
 *
 * Consumers pass the store state they already hold, so neither SSE provider has
 * to reach into the store's private save internals.
 */
export function shouldMarkGraphConflict(input: {
  graphDirty: boolean;
  incomingRevision: number;
  storeRevision: number;
  acknowledgedRevision: number | null;
  originClientMutationId: string | null | undefined;
  savePending: boolean;
  pendingSaveExpectedRevision?: number | null;
}): boolean {
  if (!input.graphDirty) return false;
  if (isSelfOriginatedGraphRevision(input)) return false;
  return input.incomingRevision > graphRevisionWatermark(input.storeRevision, input.acknowledgedRevision);
}
