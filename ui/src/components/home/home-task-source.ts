import type { HomeTask } from "@/api/home";
import { TALENT_MODE_AVAILABLE } from "@/lib/hosted-surfaces";
import { STORAGE_KEYS } from "@/lib/storage-keys";

/** The My Tasks Agent / Human switch: which half of the board is shown. */
export type HomeTaskSource = HomeTask["source"];

/** A first visit, or a stored value that is missing or unreadable, shows human tasks. */
export const DEFAULT_HOME_TASK_SOURCE: HomeTaskSource = "human";

/** Whether the board offers the Agent / Human switch; without Talent mode it shows agent tasks only. */
export const HOME_TASK_SOURCE_SWITCH: boolean = TALENT_MODE_AVAILABLE;

/** The last choice, so a refresh keeps it. Admits exactly `agent` and `human`. */
export function readHomeTaskSource(): HomeTaskSource {
  if (!HOME_TASK_SOURCE_SWITCH) return "agent";
  try {
    const stored = localStorage.getItem(STORAGE_KEYS.homeTaskSource);
    return stored === "agent" || stored === "human" ? stored : DEFAULT_HOME_TASK_SOURCE;
  } catch {
    return DEFAULT_HOME_TASK_SOURCE;
  }
}

/** Swallows quota/security errors: the switch still works for this visit. */
export function rememberHomeTaskSource(source: HomeTaskSource): void {
  try {
    localStorage.setItem(STORAGE_KEYS.homeTaskSource, source);
  } catch {
    /* storage unavailable — the choice lasts until reload. */
  }
}
