import { type CSSProperties, useEffect, useState } from "react";
import {
  isMacDesktopApp,
  MAC_TRAFFIC_LIGHT_CLEARANCE_PX,
  readDesktopFullscreen,
  subscribeDesktopFullscreen,
} from "@/lib/desktop-shell";

/**
 * Custom property a full-window surface publishes so its own top chrome can claim
 * the room the traffic lights need.
 *
 * A surface knows it covers the window; the toolbar inside it does not, and the
 * same toolbar also renders in a docked pane where the clearance would be wrong.
 * Inheritance carries that fact down without a prop or a context, and chrome folds
 * the value into the `max()` it already uses for safe-area insets, so there is
 * never a second padding utility to lose a specificity fight with.
 */
export const MAC_TRAFFIC_LIGHT_CLEARANCE_VAR = "--mac-traffic-light-clearance";

/**
 * True while the macOS desktop shell is painting its traffic lights over our web
 * content — a ToDesktop window on macOS that is not in native fullscreen, where
 * the OS hides them.
 *
 * Every surface that draws chrome at the top of the window needs this, not just
 * the app shell: a full-window overlay covers the shell's header, so it inherits
 * the collision and must reserve the room itself. Keeping the predicate here is
 * what stops the shell and the overlays from drifting apart.
 *
 * Windows and Linux desktop builds, the plain browser, and the iOS Capacitor
 * shell all read false: `isMacDesktopApp` requires ToDesktop's injected global,
 * which the iOS shell (`__AWESOMIC_SHELL__`) never sets, so an iPad reporting
 * `navigator.platform === "MacIntel"` cannot turn this on.
 */
export function useMacTrafficLightClearance(): boolean {
  const macDesktopApp = isMacDesktopApp();
  const [desktopFullscreen, setDesktopFullscreen] = useState(false);

  useEffect(() => {
    if (!macDesktopApp) return;
    let active = true;
    let eventSeen = false;
    const unsubscribe = subscribeDesktopFullscreen((fullscreen) => {
      eventSeen = true;
      if (active) setDesktopFullscreen(fullscreen);
    });
    // The bridge answers the current state too, but an event that already
    // arrived is fresher than the reply to a question asked before it.
    void readDesktopFullscreen()
      .then((fullscreen) => {
        if (active && !eventSeen) setDesktopFullscreen(fullscreen);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [macDesktopApp]);

  return macDesktopApp && !desktopFullscreen;
}

/**
 * Style object for a surface that covers the window: publishes the clearance to
 * its subtree, or nothing at all when the traffic lights are not in play.
 */
export function useMacTrafficLightClearanceVars(): CSSProperties | undefined {
  return useMacTrafficLightClearance()
    ? ({ [MAC_TRAFFIC_LIGHT_CLEARANCE_VAR]: `${MAC_TRAFFIC_LIGHT_CLEARANCE_PX}px` } as CSSProperties)
    : undefined;
}
