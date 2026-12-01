import { useSyncExternalStore } from "react";
import { STORY_STAGE } from "@/lib/onboarding/welcome-stories";

/**
 * A touch screen with a tablet's room: an iPad, including an iPad mini held
 * upright (744px), which keeps the phone shell. A desktop with a mouse never
 * matches, whatever its window size.
 */
const ROOMY_TOUCH_QUERY = "(pointer: coarse) and (min-width: 640px) and (min-height: 501px)";

type WelcomeSurface = "stories" | "dialog";

/**
 * Where the welcome opens. The full-screen stories are drawn for a phone held
 * in the hand; on an iPad mini in the phone shell they blew a 436px scene up to
 * the whole 744×1133 screen, so a roomy touch screen gets the centred dialog
 * every other tablet gets.
 */
export function welcomeSurface({
  phoneShell,
  roomyTouch,
}: {
  phoneShell: boolean;
  roomyTouch: boolean;
}): WelcomeSurface {
  return phoneShell && !roomyTouch ? "stories" : "dialog";
}

/** The dialog stage is drawn at the stories' 436px width; a wider frame scales the whole scene up. */
export const WELCOME_STAGE_WIDTH = STORY_STAGE.width;

interface WelcomeStageFit {
  scale: number;
  stageHeight: number;
}

/**
 * Scale a frame's scene uniformly so its composition stays the one drawn for
 * the desktop dialog: the full frame width maps to the 436px stage, and the
 * height it covers is whatever the frame leaves at that scale.
 */
export function fitWelcomeStage(width: number, height: number): WelcomeStageFit {
  if (!(width > 0) || !(height > 0)) return { scale: 1, stageHeight: Math.max(0, height) };
  const scale = width / WELCOME_STAGE_WIDTH;
  return { scale, stageHeight: height / scale };
}

function subscribe(query: string) {
  return (onChange: () => void): (() => void) => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
    const media = window.matchMedia(query);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  };
}

const subscribeRoomyTouch = subscribe(ROOMY_TOUCH_QUERY);

function readRoomyTouch(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(ROOMY_TOUCH_QUERY).matches;
}

/** True on a touch tablet — the case the welcome dialog enlarges its scene for. */
export function useRoomyTouch(): boolean {
  return useSyncExternalStore(subscribeRoomyTouch, readRoomyTouch, () => false);
}
