/**
 * Wire shape of a turn's result card: what the turn made, stored on the final
 * assistant reply's `content.result` and mirrored by `ui/src/api/turn-result.ts`.
 * Rules that build and validate it live in `agent/turn-result.ts`.
 */

export const TURN_RESULT_VERSION = 1 as const;
/** Image and slide files named in one result; the rest only count. */
export const MAX_TURN_RESULT_FILES = 8;

/** A closed list: a kind this code does not know never becomes a card. */
export const TURN_RESULT_KINDS = ["website", "slides", "video", "image", "images", "document", "file"] as const;
export type TurnResultKind = (typeof TURN_RESULT_KINDS)[number];

/**
 * The kinds the chat draws a card for, and so the only ones that get next-step buttons. Documents, plain files
 * and video keep their file rows. `ui/src/components/chat/result-card/result-copy.ts` (`drawsResultCard`) holds
 * the same list; a UI test reads this file and fails if they differ.
 */
export const CARD_RESULT_KINDS = ["website", "slides", "image", "images"] as const satisfies readonly TurnResultKind[];

/** Longest chip, in words and characters; a chip is a nudge the user finishes typing, not a sentence. */
export const NEXT_STEP_MAX_WORDS = 3;
export const NEXT_STEP_MAX_CHARS = 32;
export const MAX_NEXT_STEPS = 3;
/** `keep_going` builds on the result; `new_direction` makes a second, clearly different version. */
export const NEXT_STEP_KINDS = ["keep_going", "new_direction"] as const;
export type NextStepKind = (typeof NEXT_STEP_KINDS)[number];

export interface NextStep {
  text: string;
  kind: NextStepKind;
}

export interface TurnResult {
  v: typeof TURN_RESULT_VERSION;
  kind: TurnResultKind;
  /** Workspace-relative path of the file the card previews and opens. */
  main: {
    path: string;
    /** Pages of a multi-page site, slides of a deck, or images in a set; absent for a single file. */
    count?: number;
  };
  /** Image and slide paths the card may show next to the main one (never longer than MAX_TURN_RESULT_FILES). */
  files: string[];
  /** Other deliverable files this turn made that the card does not show. */
  extraFiles: number;
  /** What the user could ask for next; written a moment after the card by a fast model, absent until then. */
  next?: NextStep[];
}

/** The result as it goes over the wire (REST transcript and `message_result` event): snake_case like every other field. */
export type TurnResultWire = Omit<TurnResult, "extraFiles"> & { extra_files: number };
