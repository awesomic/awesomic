/**
 * Per-tab origin identifier for SSE self-echo suppression.
 *
 * The `artifact` SSE event is broadcast to every subscriber on a run, including
 * the tab that just caused it by committing an inline edit / Monaco save. That
 * tab already reflected the change locally (optimistic DOM mutation or local
 * triggerRefresh), so its own echo is redundant. OTHER tabs on the same run
 * have not seen the change and DO need the echo to refresh.
 *
 * The client sends this ID with every edit POST; the server echoes it in the
 * artifact event payload as `origin_client_id`. The dispatcher compares and
 * skips `triggerRefresh` only when the event's origin matches this tab's ID.
 *
 * - Generated ONCE per tab at module load — not persisted. A new tab / reload
 *   gets a new ID; multi-tab users never collide.
 * - In-memory only. Never written to storage — no cross-tab leakage, no PII.
 * - UUID v4 — 122 bits of randomness, safe against guessing by other clients.
 *
 * Not a security control: a malicious client could forge any ID in its own
 * commits, but the worst case is its own tab skipping its own refresh (normal
 * behavior). Forging another tab's ID would require knowing that tab's random
 * UUID, which is never exposed over the wire to anyone else.
 */

import { secureUuid } from "../utils/uuid";

export const ORIGIN_CLIENT_ID: string = secureUuid();
