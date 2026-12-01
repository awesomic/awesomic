/**
 * The project preview as a service of the project VM (L3 item 7): starting it
 * records its dev command on the Drive, stopping it clears that record, and
 * waking the VM relaunches it once, so the preview "comes back by itself".
 *
 * `.studio/preview` is the one sanctioned exception to the Drive contract's
 * `.studio/` refusal. The contract refuses `.studio/` because callers pass
 * paths; here no caller passes a path. Every read and write below uses the
 * fixed `PROJECT_PREVIEW_STATE_PATH` through fixed shell scripts that run as
 * the project app principal (`lease.runAsApp`), refuse a symlinked `.studio`
 * or record, and replace the record by rename. Nothing else may reach
 * `.studio/` through the Drive lease.
 *
 * Only the PATH is fixed by the server. The record lives on the shared Drive,
 * so any chat or the project's own code can rewrite its contents: it is
 * untrusted input. It is parsed once and bounded (`parseProjectPreviewState`),
 * and the command it names runs only as the project app principal, which the
 * project's own code already is, never with more authority.
 *
 * Wiring:
 * - a chat starts the preview on a `pvm-` VM while none was relaunched:
 *   `stopRelaunchedProjectPreview` first (the manager owns the one it starts),
 *   then `recordProjectPreviewStarted`
 * - a user or agent stops it: `stopRelaunchedProjectPreview` and `clearProjectPreviewState`
 * - a Drive lease reports `woke` (VM created or woken): `relaunchProjectPreviewOnWake`
 * - status and start find a relaunched preview: `readRunningRelaunchedPreview`
 *   (status reports it running; start returns it instead of restarting it)
 */

import type { ProjectDriveLease } from "@/sandbox/project-drive-access.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("project-preview-relaunch");

/** The fixed path of the running preview's record. The path is never caller input; the contents are untrusted. */
export const PROJECT_PREVIEW_STATE_PATH = ".studio/preview";
/**
 * VM-local run directory. It lives in the VM's `/tmp`, which a new or woken VM
 * starts without, so its lock admits exactly one relaunch per VM lifetime
 * across every worker and chat of the project.
 */
export const PROJECT_PREVIEW_RUN_DIRECTORY = "/tmp/somic-project-preview";
const MAX_PREVIEW_STATE_BYTES = 4096;
const MAX_PREVIEW_COMMAND_LENGTH = 2048;
const SCRIPT_TIMEOUT_MS = 15_000;
/** The script refused a symlinked `.studio` or record. */
const SYMLINK_REFUSED_EXIT = 70;
const LAUNCHED = "launched";
const ALREADY_RUNNING = "already_running";
const PREVIEW_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export interface ProjectPreviewState {
  /** The dev command as the dev-server config resolved it (`devCommand`). */
  command: string;
  host: string;
  port: number;
}

export type ProjectPreviewWakeOutcome =
  | "not_woken"
  | "no_preview"
  | "launched"
  | "already_running"
  | "exited"
  | "failed";

/**
 * How long a relaunched preview must stay up before the wake trusts it. A
 * recorded command that no longer starts (the config changed, an
 * `ignore`-only config now means a static site, the script was removed)
 * exits well within this.
 */
export const PREVIEW_STARTUP_CHECK_MS = 3_000;

const WRITE_SCRIPT = `set -eu
[ ! -L .studio ] || exit ${SYMLINK_REFUSED_EXIT}
mkdir -p .studio
[ ! -L .studio/preview ] || rm -f .studio/preview
[ ! -d .studio/preview ] || exit ${SYMLINK_REFUSED_EXIT}
tmp=$(mktemp .studio/preview.XXXXXXXX)
printf '%s' "$1" > "$tmp"
chmod 0644 "$tmp"
mv -f "$tmp" .studio/preview`;

/** Only a file or link is a record, as `READ_SCRIPT` reads it; a directory there is left alone. */
const CLEAR_SCRIPT = `set -eu
[ ! -L .studio ] || exit ${SYMLINK_REFUSED_EXIT}
if [ -L .studio/preview ] || [ -f .studio/preview ]; then rm -f .studio/preview; fi`;

const READ_SCRIPT = `set -eu
[ -e .studio ] || exit 0
[ ! -L .studio ] && [ ! -L .studio/preview ] || exit ${SYMLINK_REFUSED_EXIT}
[ -f .studio/preview ] || exit 0
head -c ${MAX_PREVIEW_STATE_BYTES + 1} .studio/preview`;

/** `$1` run directory, `$2` dev command. `mkdir` is the atomic once-per-VM lock. */
const RELAUNCH_SCRIPT = `set -eu
mkdir -p "$1"
if ! mkdir "$1/lock" 2>/dev/null; then echo ${ALREADY_RUNNING}; exit 0; fi
nohup setsid sh -c "exec $2" </dev/null >"$1/preview.log" 2>&1 &
echo $! > "$1/pid"
echo ${LAUNCHED}`;

/**
 * `$1` run directory. Stops the relaunched preview's whole process group
 * (`setsid` made its pid the group id) and frees the lock, so a chat's own
 * start can take the port. Prints whether one was running.
 */
const STOP_RELAUNCHED_SCRIPT = `set -u
[ -f "$1/pid" ] || { echo none; exit 0; }
pid=$(cat "$1/pid")
case "$pid" in ''|*[!0-9]*) rm -rf "$1"; echo none; exit 0 ;; esac
kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; sleep 0.3; done
kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
rm -rf "$1"
echo stopped`;

/** `$1` run directory. Prints `running` while the preview this VM relaunched is alive. */
const RELAUNCHED_RUNNING_SCRIPT = `set -u
[ -f "$1/pid" ] || { echo none; exit 0; }
pid=$(cat "$1/pid")
case "$pid" in ''|*[!0-9]*) echo none; exit 0 ;; esac
if kill -0 "$pid" 2>/dev/null; then echo running; else echo none; fi`;

/** Parse the record once at the Drive boundary; anything malformed reads as no preview. */
export function parseProjectPreviewState(raw: string): ProjectPreviewState | null {
  if (raw.length === 0 || raw.length > MAX_PREVIEW_STATE_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { command, host, port } = value as Record<string, unknown>;
  if (typeof command !== "string" || command.trim().length === 0 || command.length > MAX_PREVIEW_COMMAND_LENGTH) {
    return null;
  }
  if (command.includes("\0") || command.includes("\n")) return null;
  if (typeof host !== "string" || !/^[A-Za-z0-9.:-]{1,253}$/.test(host)) return null;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { command, host, port };
}

async function runScript(
  lease: ProjectDriveLease,
  name: string,
  script: string,
  extra: {
    args?: readonly string[];
    env?: Record<string, string>;
  } = {},
) {
  // Arguments only: a Vercel command takes no stdin.
  const result = await lease.runAsApp({
    cmd: "sh",
    args: ["-c", script, name, ...(extra.args ?? [])],
    env: { PATH: PREVIEW_PATH, ...extra.env },
    timeoutMs: SCRIPT_TIMEOUT_MS,
  });
  if (result.exitCode === SYMLINK_REFUSED_EXIT) throw new Error(`${name}: .studio/preview is a link; refused`);
  if (result.exitCode !== 0) throw new Error(`${name} exited ${result.exitCode}`);
  return result.stdout;
}

/** Record the running preview. Same content from two chats is a harmless replace. */
export async function recordProjectPreviewStarted(lease: ProjectDriveLease, state: ProjectPreviewState): Promise<void> {
  const json = JSON.stringify({ command: state.command, host: state.host, port: state.port });
  if (!parseProjectPreviewState(json)) throw new Error("project preview state is invalid");
  await runScript(lease, "somic-preview-write", WRITE_SCRIPT, { args: [json] });
}

/**
 * Stop a preview this VM relaunched on wake, so the dev-server manager can
 * start the chat's own one on the same port instead of failing on "port in use".
 */
export async function stopRelaunchedProjectPreview(
  lease: ProjectDriveLease,
  options: { runDirectory?: string } = {},
): Promise<"stopped" | "none"> {
  const out = await runScript(lease, "somic-preview-stop", STOP_RELAUNCHED_SCRIPT, {
    args: [options.runDirectory ?? PROJECT_PREVIEW_RUN_DIRECTORY],
  });
  return out.trim() === "stopped" ? "stopped" : "none";
}

/** Forget the preview so the next wake does not relaunch it. */
export async function clearProjectPreviewState(lease: ProjectDriveLease): Promise<void> {
  await runScript(lease, "somic-preview-clear", CLEAR_SCRIPT);
}

export async function readProjectPreviewState(lease: ProjectDriveLease): Promise<ProjectPreviewState | null> {
  return parseProjectPreviewState(await runScript(lease, "somic-preview-read", READ_SCRIPT));
}

/**
 * The recorded preview while the one this VM relaunched on wake is still
 * running; null when none runs (a chat's own preview is the manager's, not this).
 */
export async function readRunningRelaunchedPreview(
  lease: ProjectDriveLease,
  options: { runDirectory?: string } = {},
): Promise<ProjectPreviewState | null> {
  if (!(await relaunchedPreviewRunning(lease, options.runDirectory))) return null;
  return readProjectPreviewState(lease);
}

async function relaunchedPreviewRunning(lease: ProjectDriveLease, runDirectory?: string): Promise<boolean> {
  const out = await runScript(lease, "somic-preview-running", RELAUNCHED_RUNNING_SCRIPT, {
    args: [runDirectory ?? PROJECT_PREVIEW_RUN_DIRECTORY],
  });
  return out.trim() === "running";
}

/**
 * The "VM woke" hook. Relaunches the recorded preview once per VM lifetime as
 * the project app principal. Safe to call on every open: it acts only when the
 * lease woke the VM, and the VM-local lock makes a second worker's call a
 * no-op. It never throws, so a broken preview never blocks the wake.
 *
 * A relaunch that exits within `PREVIEW_STARTUP_CHECK_MS` forgets its record,
 * so a stale command is never replayed on every later wake; the next Start
 * records the command the project's config resolves to now.
 */
export async function relaunchProjectPreviewOnWake(
  lease: ProjectDriveLease,
  options: { runDirectory?: string; startupCheckMs?: number } = {},
): Promise<ProjectPreviewWakeOutcome> {
  if (!lease.woke) return "not_woken";
  try {
    const state = await readProjectPreviewState(lease);
    if (!state) return "no_preview";
    const out = await runScript(lease, "somic-preview-relaunch", RELAUNCH_SCRIPT, {
      args: [options.runDirectory ?? PROJECT_PREVIEW_RUN_DIRECTORY, state.command],
      env: { HOST: state.host, PORT: String(state.port), SOMIC_DEV_SERVER_PORT: String(state.port) },
    });
    if (out.trim() === ALREADY_RUNNING) return "already_running";
    await Bun.sleep(options.startupCheckMs ?? PREVIEW_STARTUP_CHECK_MS);
    if (await relaunchedPreviewRunning(lease, options.runDirectory)) return "launched";
    // Clear only the record this wake replayed: a chat may have recorded a new one meanwhile.
    const current = await readProjectPreviewState(lease);
    if (current?.command === state.command && current.port === state.port) await clearProjectPreviewState(lease);
    log.warn("relaunched project preview exited at startup; its record was forgotten", {
      projectId: lease.projectId,
    });
    return "exited";
  } catch (error) {
    log.warn("project preview relaunch failed; the project wakes without it", {
      projectId: lease.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return "failed";
  }
}
