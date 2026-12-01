import { useEffect, useRef } from "react";
import { bringDesktopWindowForward, isDesktopApp, subscribeDesktopBuilderEvent } from "@/lib/desktop-shell";

/**
 * Custom event the desktop app's tray menu and File > New Task (⌘N) fire. The name is
 * configured in ToDesktop Builder; keep the two in sync.
 */
export const DESKTOP_NEW_TASK_EVENT = "new-task";

/**
 * Starts a new task when the desktop app's native menu asks for one: brings the window
 * forward, then runs `onNewTask`. Does nothing in the browser.
 */
export function useDesktopNewTaskEvent(onNewTask: () => void): void {
  const onNewTaskRef = useRef(onNewTask);
  onNewTaskRef.current = onNewTask;

  useEffect(() => {
    if (!isDesktopApp()) return;
    return subscribeDesktopBuilderEvent(DESKTOP_NEW_TASK_EVENT, () => {
      bringDesktopWindowForward();
      onNewTaskRef.current();
    });
  }, []);
}
