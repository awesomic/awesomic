/**
 * Pure start disposition for the App panel / app_runtime start path.
 *
 * Start must observe the current command's process before replacing it.
 * Same-session already-running and already-starting reuse that process.
 * A stale command or another session taking over replaces it.
 * No prior live process starts fresh.
 */
export type AppRuntimeStartDisposition = "reuse" | "replace" | "start";

export interface AppRuntimeStartObservation {
  currentProcessRunning: boolean;
  runningCommand: string | null;
  configuredCommand: string;
  localOwnerSessionId: string | null;
  requestingSessionId: string;
}

export function decideAppRuntimeStart(input: AppRuntimeStartObservation): AppRuntimeStartDisposition {
  if (!input.currentProcessRunning) return "start";
  if (input.localOwnerSessionId !== input.requestingSessionId) return "replace";
  if (input.runningCommand !== null && input.runningCommand !== input.configuredCommand) return "replace";
  return "reuse";
}
