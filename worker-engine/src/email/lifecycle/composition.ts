// Not in the open-source edition. Private source: same path.
// The open-source edition sends no lifecycle journeys: neither daemon is built.
import type { LifecycleEmailDaemon } from "./sweep.ts";

export function createLifecycleEmailComposition(_deps: { [dep: string]: unknown }): {
  trialEndingEmailDaemon: { start(): void; stop(): Promise<void> } | null;
  lifecycleEmailDaemon: LifecycleEmailDaemon | null;
} {
  return { trialEndingEmailDaemon: null, lifecycleEmailDaemon: null };
}
