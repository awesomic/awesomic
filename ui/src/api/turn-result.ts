import * as v from "valibot";

/**
 * What a turn made, as the worker stores it on the final reply
 * (`worker-engine/src/shared/types/turn-result.ts`). Parsed once here, at the
 * boundary; an unknown version or kind parses to nothing rather than failing
 * the whole transcript, so an older client simply shows no card.
 */

/** Mirrors the worker's TURN_RESULT_EVENT_TYPE (`worker-engine/src/agent/turn-result.ts`). */
export const TURN_RESULT_EVENT_TYPE = "message_result";

const RelativePathSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(4096),
  v.check((path) => !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes("..")),
);

const NextStepSchema = v.object({
  // Counted in characters, as the worker counts them (an emoji is one, though two UTF-16 units).
  text: v.pipe(
    v.string(),
    v.minLength(1),
    v.check((text) => Array.from(text).length <= 32),
  ),
  kind: v.picklist(["keep_going", "new_direction"]),
});
export type NextStep = v.InferOutput<typeof NextStepSchema>;

export const TurnResultSchema = v.object({
  v: v.literal(1),
  kind: v.picklist(["website", "slides", "video", "image", "images", "document", "file"]),
  main: v.object({ path: RelativePathSchema, count: v.optional(v.pipe(v.number(), v.integer(), v.minValue(2))) }),
  files: v.pipe(v.array(RelativePathSchema), v.maxLength(8)),
  extraFiles: v.pipe(v.number(), v.integer(), v.minValue(0)),
  /** Written a moment after the card; a malformed list costs the chips, not the card. */
  next: v.fallback(v.optional(v.pipe(v.array(NextStepSchema), v.minLength(1), v.maxLength(3))), undefined),
});
export type TurnResult = v.InferOutput<typeof TurnResultSchema>;
export type TurnResultKind = TurnResult["kind"];

/** A stored result that does not parse is treated as absent. */
export const OptionalTurnResultSchema = v.fallback(v.optional(TurnResultSchema), undefined);

export function parseTurnResult(value: unknown): TurnResult | null {
  const parsed = v.safeParse(TurnResultSchema, value);
  return parsed.success ? parsed.output : null;
}

/**
 * The newer of a result that arrived live and one read from the stored row. The next-step buttons are
 * written once, a moment after the card, so a result that has them is never older than one that lacks them:
 * a live event can be missed while the connection is down, and a row can be read before the buttons exist.
 */
export function pickResult(live: TurnResult | undefined, stored: TurnResult | undefined): TurnResult | null {
  if (live && stored) return stored.next && !live.next ? stored : live;
  return live ?? stored ?? null;
}
