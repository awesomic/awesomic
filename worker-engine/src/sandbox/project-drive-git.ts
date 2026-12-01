/**
 * Whether the project Drive holds a git repository. On a Drive turn the Drive
 * is the project; the worker's host folder is only a cache and may lack `.git`
 * (it is a Drive-only ignore entry), so the turn's git hint asks the Drive.
 */

import type { ProjectDriveLease } from "./project-drive-access.ts";

const PROBE_SCRIPT = `if [ -e .git ]; then echo yes; else echo no; fi`;
const PROBE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const PROBE_TIMEOUT_MS = 10_000;

/** Never throws: an unreadable Drive only drops the soft git hint for this turn. */
export async function driveHasGitRepository(lease: ProjectDriveLease): Promise<boolean> {
  try {
    const result = await lease.runAsApp({
      cmd: "sh",
      args: ["-c", PROBE_SCRIPT, "somic-git-probe"],
      env: { PATH: PROBE_PATH },
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    return result.exitCode === 0 && result.stdout.trim() === "yes";
  } catch {
    return false;
  }
}
