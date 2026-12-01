/**
 * Whether a scheduled fire may use its creator's connected apps, decided once
 * when the fire's message is written and carried on that message.
 *
 * A fire runs as the schedule's creator, but a team owner or admin can change
 * a teammate's schedule. Their words must not run on the creator's apps, so a
 * fire gets them only while the creator is the last person who changed the
 * prompt or model (`instructions_edited_by`). Deciding it from the same
 * schedule snapshot the fire's prompt came from — and storing the answer on the
 * message — means an edit, a re-save or a deleted schedule landing while the
 * turn runs can never pair one person's prompt with another's verdict.
 */
import type { ScheduledRunRow } from "./scheduling-service.ts";

/** Server-written field on a scheduled fire's message content. Never accepted from a request body. */
export const SCHEDULED_FIRE_MESSAGE_FIELD = "scheduledFire";

export interface ScheduledFireMarker {
  /** True when the fire may use its creator's apps. */
  appsEnabled: boolean;
}

/** The creator wrote the instructions this fire runs, so their apps may serve it. */
export function scheduledFireUsesCreatorApps(
  schedule: Pick<ScheduledRunRow, "created_by" | "instructions_edited_by">,
): boolean {
  return schedule.created_by !== null && schedule.instructions_edited_by === schedule.created_by;
}

/** The marker on a persisted message's content; null when the message is not a marked fire. */
export function readScheduledFireMarker(content: Record<string, unknown>): ScheduledFireMarker | null {
  const raw = content[SCHEDULED_FIRE_MESSAGE_FIELD];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  // Anything but an explicit `true` is apps off: a malformed marker fails closed.
  return { appsEnabled: (raw as Record<string, unknown>).appsEnabled === true };
}

/** What the agent reads when a fire runs without apps because someone else changed the schedule. */
export const SCHEDULED_FIRE_APPS_OFF_NOTE =
  "Someone other than the schedule's creator last changed its prompt or model, so apps are off for this scheduled run. Do not try to use apps. Tell the creator in your reply that apps come back once they open the schedule and save it again.";
