export const STORY_TAP_SLOP_PX = 10;

export type StoryTap = "back" | "next" | "none";

export interface StoryPress {
  x: number;
  width: number;
  movedPx: number;
}

export function resolveStoryTap({ x, width, movedPx }: StoryPress): StoryTap {
  if (movedPx > STORY_TAP_SLOP_PX || width <= 0) return "none";
  return x < width / 2 ? "back" : "next";
}

export function stepStory(index: number, count: number, tap: StoryTap): number {
  if (tap === "back") return Math.max(0, index - 1);
  if (tap === "next") return Math.min(count - 1, index + 1);
  return index;
}

// The visuals are drawn for a 436px-wide stage (361px tall in the desktop dialog). On a phone
// the stage becomes a 3:4 portrait card, and some scenes enlarge their content to fill it. The
// tallest enlarged scene (the talent card) needs 424px, so the stage never gets shorter than that.
export const STORY_STAGE = { width: 436, minHeight: 424, maxHeight: 581 } as const;

export interface StoryStageFit {
  scale: number;
  stageHeight: number;
}

// Keep the card at full width; on a short screen it loses height first (down to the minimum
// stage height), and only then shrinks as a whole so the scene and the buttons always fit.
export function fitStoryStage(width: number, height: number): StoryStageFit {
  const scale = width / STORY_STAGE.width;
  const stageHeight = height / scale;
  if (stageHeight >= STORY_STAGE.minHeight) {
    return { scale, stageHeight: Math.min(stageHeight, STORY_STAGE.maxHeight) };
  }
  return { scale: height / STORY_STAGE.minHeight, stageHeight: STORY_STAGE.minHeight };
}
