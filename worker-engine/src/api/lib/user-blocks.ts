/**
 * The one per-viewer creator-block predicate (Apple App Review guideline 1.2).
 * Every public Trends read and the public profile apply it, so a blocked
 * creator's work disappears for the viewer who blocked them and nobody else.
 *
 * `viewerParam` is the 1-based index of a nullable UUID parameter holding the
 * signed-in viewer. A NULL viewer (anonymous) matches no block, so the
 * predicate is TRUE and anonymous reads are unchanged.
 */
export function notBlockedByViewer(creatorColumn: string, viewerParam: number): string {
  return `NOT EXISTS (SELECT 1 FROM user_blocks viewer_block
                       WHERE viewer_block.blocker_id = $${viewerParam}::uuid
                         AND viewer_block.blocked_id = ${creatorColumn})`;
}

/**
 * Drop the Trends cards (`type: "made"`, `ref` = gallery item id) whose creator
 * `viewerId` blocked, for a list built outside a Trends query (Explore
 * Featured). Other card types, and every card for an anonymous viewer, pass.
 */
export async function withoutBlockedCreatorsWork<Card extends { type: string; ref: string }>(
  db: { query: (sql: string, values: unknown[]) => Promise<{ rows: unknown[] }> },
  viewerId: string | null,
  cards: Card[],
): Promise<Card[]> {
  const refs = cards.filter((card) => card.type === "made").map((card) => card.ref);
  if (!viewerId || refs.length === 0) return cards;
  const blocked = await db.query(
    `SELECT gi.id::text AS id FROM gallery_items gi
      WHERE gi.id::text = ANY($1::text[]) AND NOT ${notBlockedByViewer("gi.submitted_by", 2)}`,
    [refs, viewerId],
  );
  const hidden = new Set(blocked.rows.map((row) => (row as { id: string }).id));
  return cards.filter((card) => card.type !== "made" || !hidden.has(card.ref));
}
