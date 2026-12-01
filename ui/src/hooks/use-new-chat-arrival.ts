import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigationType } from "react-router-dom";
import { newChatPath } from "@/lib/new-chat-destination";
import { isNewTaskNavigationState, NEW_TASK_PATH } from "@/lib/new-task-path";
import {
  consumeNewTaskPromptFocusRequest,
  dispatchNewTaskPromptFocus,
  hasNewTaskPromptFocusRequest,
  NEW_TASK_PROMPT_FOCUS_REQUESTED_EVENT,
  newTaskPromptFocusRequestDestination,
} from "@/lib/new-task-prompt-events";

const FOCUS_DELAY_MS = 100;
/** Focus timers armed and not yet fired, across pages: tells a page that left from an effect that re-runs. */
let armedFocusTimers = 0;

/** Whether the waiting launcher request was made for `path`: the page the launcher opened, else the current answer. */
function isRequestFor(path: string): boolean {
  return (newTaskPromptFocusRequestDestination() ?? newChatPath()) === path;
}

/**
 * What the New chat page does when someone arrives to start a chat: back to the top with the prompt
 * focused. Two arrivals count — a "New chat" press (history state `newTask`, never a Back to that
 * entry) and a tab opened from the "+" launcher (a focus request the page claims once it has mounted,
 * since the page is lazily loaded and the tab layer carries no state). Returns whether the page
 * arrived to start a chat, so it can skip restoring an old scroll position and stay at the top.
 * `disabled` (a phone) still
 * scrolls but never focuses, so the keyboard does not open by itself.
 */
export function useNewChatArrival({
  scrollToTop,
  disabled,
  launcherDestination = true,
  destinationPath = NEW_TASK_PATH,
}: {
  scrollToTop: () => void;
  disabled: boolean;
  /** Whether this page is the one the "+" launcher opens; another view of the same route (Chats) must leave its request alone. */
  launcherDestination?: boolean;
  /**
   * The page "New chat" opens now: Recents, or Explore for an account with no chat yet. Asked when the request
   * arrives, so a page kept mounted in a hidden tab leaves the request to the one the launcher really opens.
   */
  destinationPath?: string;
}): boolean {
  const location = useLocation();
  const navigationType = useNavigationType();
  const pressed = isNewTaskNavigationState(location.state) && navigationType !== "POP";
  // Read before the first paint, so restoration (which waits for the list) already knows how this page began.
  const [launched, setLaunched] = useState(
    () => launcherDestination && isRequestFor(destinationPath) && hasNewTaskPromptFocusRequest(),
  );

  // A hidden tab keeps this page mounted and React re-runs its effects when the tab is shown again, with the
  // same history state, so the key of a press that has done its work is remembered: showing the tab again is
  // not a second New chat. Marked when the focus fires, not when the timer is armed, so an effect that re-runs
  // before that (Strict Mode) still gets its press.
  const handledKey = useRef<string | null>(null);
  // The latest scroller, so a new function identity never re-runs the effects below.
  const scrollToTopRef = useRef(scrollToTop);
  scrollToTopRef.current = scrollToTop;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per press (location.key), not per render.
  useEffect(() => {
    if (!pressed || handledKey.current === location.key) return;
    scrollToTopRef.current();
    if (disabled) {
      handledKey.current = location.key;
      return;
    }
    const timer = window.setTimeout(() => {
      handledKey.current = location.key;
      dispatchNewTaskPromptFocus();
    }, FOCUS_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [location.key]);

  // The launcher's request: claimed when the page mounts after it, or at once when the page is already here
  // (which also marks this visit as a New chat arrival, so a list still loading does not scroll it back down).
  // With the prompt left unfocused (a phone) the request is simply spent. Otherwise it is claimed when the
  // timer fires, not when it is armed, so an effect that re-runs (Strict Mode, a viewport change) cancels the
  // timer without losing the request.
  useEffect(() => {
    if (!launcherDestination) return;
    let timer: number | undefined;
    const disarm = () => {
      if (timer === undefined) return false;
      window.clearTimeout(timer);
      timer = undefined;
      armedFocusTimers -= 1;
      return true;
    };
    const claim = () => {
      if (!hasNewTaskPromptFocusRequest() || !isRequestFor(destinationPath)) return;
      setLaunched(true);
      scrollToTopRef.current();
      if (disabled) {
        consumeNewTaskPromptFocusRequest();
        return;
      }
      disarm();
      armedFocusTimers += 1;
      timer = window.setTimeout(() => {
        timer = undefined;
        armedFocusTimers -= 1;
        if (consumeNewTaskPromptFocusRequest()) dispatchNewTaskPromptFocus();
      }, FOCUS_DELAY_MS);
    };
    claim();
    window.addEventListener(NEW_TASK_PROMPT_FOCUS_REQUESTED_EVENT, claim);
    return () => {
      window.removeEventListener(NEW_TASK_PROMPT_FOCUS_REQUESTED_EVENT, claim);
      // A page that goes away with its timer pending takes the request with it, so it cannot steal focus
      // on an unrelated visit later. An effect that merely re-runs re-arms before this check.
      if (disarm()) {
        window.setTimeout(() => {
          if (armedFocusTimers === 0) consumeNewTaskPromptFocusRequest();
        }, 0);
      }
    };
  }, [disabled, launcherDestination, destinationPath]);

  return pressed || launched;
}
