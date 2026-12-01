/**
 * One Linux user per person's browser on the VM: `b-<hex7>`, uid/gid from a
 * hash of `browser:<projectId>:<userId>` (the chat-user scheme in
 * `sandbox/backends/vercel-chat-principal.ts`). No project group, a private
 * group, and a 0700 home under `BROWSER_USER_ROOT`, outside the Drive. The
 * uid is a 28-bit hash slice, so a user records its owner and any other owner
 * is refused rather than shared.
 */
import { createHash } from "node:crypto";
import { BROWSER_USER_ROOT, isBrowserUuid } from "@/shared/browser-contract.ts";

/** Same base as chat and app uids: far above system ids, far below 2^31. */
const BROWSER_ID_BASE = 100_000;

/** The uid hash covers the id text, so only one spelling of an id is accepted. */
function isLowercaseUuid(value: string): boolean {
  return isBrowserUuid(value) && value === value.toLowerCase();
}

export interface BrowserUser {
  name: string;
  uid: number;
  /** `<BROWSER_USER_ROOT>/<name>`, 0700 and owned by the user. */
  dir: string;
}

export function browserUserFor(projectId: string, userId: string): BrowserUser {
  if (!isLowercaseUuid(projectId) || !isLowercaseUuid(userId))
    throw new Error("browser user ids must be lowercase uuids");
  const hex = createHash("sha256").update(`browser:${projectId}:${userId}`).digest("hex").slice(0, 7);
  const name = `b-${hex}`;
  return { name, uid: BROWSER_ID_BASE + Number.parseInt(hex, 16), dir: `${BROWSER_USER_ROOT}/${name}` };
}

/** Sub-directories of a browser user's home, all 0700 and owned by the user. */
export function browserUserPaths(user: BrowserUser) {
  return {
    home: `${user.dir}/home`,
    profile: `${user.dir}/profile`,
    downloads: `${user.dir}/downloads`,
    tmp: `${user.dir}/tmp`,
    /** Files the person picked for a page's file chooser (created on demand as the user). */
    uploads: `${user.dir}/tmp/uploads`,
    agent: `${user.dir}/agent`,
    xauth: `${user.dir}/home/.Xauthority`,
  };
}

export const BROWSER_USER_COLLISION_EXIT = 3;

/**
 * Script line, once every process of `$uid` is gone: removes the X lock files
 * and sockets its Xvfb left (a killed Xvfb never cleans up, and `pickDisplay`
 * skips a display whose files remain). Runs as the user, so in the sticky
 * `/tmp` it can only remove the user's own entries.
 */
const REMOVE_USER_X_FILES = [
  '/usr/bin/setpriv --reuid="$uid" --regid="$uid" --clear-groups -- /usr/bin/find /tmp -mindepth 1 -maxdepth 1 -name ".X[0-9]*-lock" -user "$uid" -delete 2>/dev/null || true',
  '/usr/bin/setpriv --reuid="$uid" --regid="$uid" --clear-groups -- /usr/bin/find /tmp/.X11-unix -mindepth 1 -maxdepth 1 -name "X[0-9]*" -user "$uid" -delete 2>/dev/null || true',
];

/** The sub-directories of a user's tree a stop (and a start) empties. */
const USER_TREE_DIRS = "home profile downloads tmp agent";

/** As the user, so a symlink it left is removed and never followed; `find` itself never follows one. */
const EMPTY_USER_DIR =
  '/usr/bin/setpriv --reuid="$uid" --regid="$uid" --clear-groups -- /usr/bin/find "$dir/$d" -mindepth 1 -delete';

/**
 * Root script: creates (or verifies) the user and its private tree. Arguments:
 * name, uid, owner user id. Idempotent; refuses foreign owners. Root never
 * follows a path someone else can change: shared `/tmp` entries are created
 * with `mkdir` and then checked with a non-following `stat`, and the user's
 * own tree is only touched after every process of the user is gone, so
 * nothing can swap an entry between the check and `install`. A symlink or file
 * the user left where a directory belongs is unlinked (never followed).
 * The tree is then emptied: a host killed before its wipe left the last
 * Chrome profile (cookie database included) behind, and a start must only
 * hold what the worker's saved state gives it — never a signed-out site's or
 * a revoked shared login's cookies from that profile. A tree that cannot be
 * emptied fails the start.
 */
export const PREPARE_BROWSER_USER_SCRIPT = [
  "set -eu",
  'user="$1"; uid="$2"; owner="$3"',
  `root="${BROWSER_USER_ROOT}"`,
  'test "$(id -u)" = 0',
  'case "$user" in b-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;; *) exit 64 ;; esac',
  'case "$uid" in "" | *[!0-9]*) exit 64 ;; esac',
  '[[ "$owner" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || exit 64',
  // Root-owned, traversable, not listable: a user reaches only its own home.
  'mkdir -m 0711 "$root" 2>/dev/null || true',
  'test "$(stat -c %F:%u:%a "$root")" = "directory:0:711" || exit 65',
  "mkdir -m 1777 /tmp/.X11-unix 2>/dev/null || true",
  'test "$(stat -c %F:%u:%a /tmp/.X11-unix)" = "directory:0:1777" || exit 65',
  'exec 9>"$root/.users.lock"',
  "flock -w 30 9",
  'if entry="$(getent group "$user")"; then test "$(printf "%s" "$entry" | cut -d: -f3)" = "$uid" || exit 3;',
  'elif getent group "$uid" >/dev/null; then exit 3;',
  'else groupadd -g "$uid" "$user"; fi',
  'if entry="$(getent passwd "$user")"; then',
  '  test "$(printf "%s" "$entry" | cut -d: -f3-4)" = "$uid:$uid" || exit 3',
  '  test "$(printf "%s" "$entry" | cut -d: -f5)" = "$owner" || exit 3',
  'elif getent passwd "$uid" >/dev/null; then exit 3;',
  'else useradd -l -M -N -u "$uid" -g "$uid" -c "$owner" -d "$root/$user/home" -s /sbin/nologin "$user"; fi',
  "exec 9>&-",
  // No process of the user may run while root touches its tree (see above).
  'for i in 1 2 3; do /usr/bin/setpriv --reuid="$uid" --regid="$uid" --clear-groups -- /bin/kill -KILL -1 2>/dev/null || true; sleep 0.1; done',
  'if ps -o stat= -u "$uid" | grep -qv "^Z"; then exit 65; fi',
  ...REMOVE_USER_X_FILES,
  'dir="$root/$user"',
  'for d in "$dir" "$dir/home" "$dir/profile" "$dir/downloads" "$dir/tmp" "$dir/agent"; do',
  '  if test -L "$d" || { test -e "$d" && test ! -d "$d"; }; then rm -f -- "$d"; fi',
  '  install -d -o "$uid" -g "$uid" -m 0700 "$d"',
  '  test "$(stat -c %u:%a "$d")" = "$uid:700"',
  "done",
  `for d in ${USER_TREE_DIRS}; do`,
  `  ${EMPTY_USER_DIR} || exit 65`,
  "done",
].join("\n");

/** Root script: ends every process of the user, then removes its tree as the user. */
export const WIPE_BROWSER_USER_SCRIPT = [
  "set -u",
  'user="$1"; uid="$2"',
  `root="${BROWSER_USER_ROOT}"`,
  'case "$user" in b-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;; *) exit 64 ;; esac',
  'case "$uid" in "" | *[!0-9]*) exit 64 ;; esac',
  'test "$(id -u "$user" 2>/dev/null)" = "$uid" || exit 0',
  // As the user, `kill -1` reaches exactly the user's own processes.
  'for i in 1 2 3; do /usr/bin/setpriv --reuid="$uid" --regid="$uid" --clear-groups -- /bin/kill -KILL -1 2>/dev/null || true; sleep 0.2; done',
  ...REMOVE_USER_X_FILES,
  'dir="$root/$user"',
  'if test -d "$dir" && test ! -L "$dir"; then',
  `  for d in ${USER_TREE_DIRS}; do`,
  `    if test -d "$dir/$d" && test ! -L "$dir/$d"; then ${EMPTY_USER_DIR} 2>/dev/null || true; fi`,
  "  done",
  "fi",
].join("\n");

/** argv prefix that runs a command as the browser user (Chrome's sandbox stays on). */
export function runAsUserArgv(user: BrowserUser): string[] {
  return ["/usr/bin/setpriv", `--reuid=${user.uid}`, `--regid=${user.uid}`, "--init-groups", "--"];
}
