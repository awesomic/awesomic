// Not in the open-source edition. Private source: same path.
// The open-source edition posts no new-user digest: the daemon is never built.
import type { NewUserDigestDaemon } from "./daemon.ts";

export function createNewUserDigestComposition(_deps: { [dep: string]: unknown }): NewUserDigestDaemon | null {
  return null;
}
