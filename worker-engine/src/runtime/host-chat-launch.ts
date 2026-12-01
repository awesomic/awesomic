import { AGENT_WORKSPACE_DISK_FULL_ERROR_CODE } from "../sandbox/backends/vercel-chat-launcher.ts";
import { type VercelChatPrincipal, vercelChatPrincipalForPolicy } from "../sandbox/backends/vercel-chat-principal.ts";
import {
  AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE,
  AgentFilesystemConfinementUnavailableError,
  type AgentFilesystemPolicy,
  buildFilesystemConfinementArgv,
  parseAgentFilesystemPolicy,
  SOMIC_FS_CONFINEMENT_EXECUTABLE,
} from "./agent-filesystem-policy.ts";
import {
  HOST_CHAT_SETPRIV,
  type HostChatLaneState,
  hostChatLaneState,
  hostLaneUnavailableMessage,
} from "./host-chat-isolation.ts";
import { PROJECT_TREE_SHARE_SCRIPT } from "./project-tree-share-script.ts";

/**
 * Host chats run like chats on a project VM: each chat session is its own Linux
 * user (`c-<hex7>`, the same uid the Vercel lane derives), in the project's
 * shared group (`p-<hex7>`, setgid, group-writable tree); the project's preview
 * runs as its app user (`a-<hex7>`) and a Fusion child as its own user. On host
 * the Landlock helper keeps confining every command to its folders as before.
 *
 * Every host spawn first runs `HOST_CHAT_PREPARE_COMMAND` as the root worker,
 * then `somic-fs-confinement → setpriv → command`: the static helper starts as
 * root and installs Landlock, so the only dynamic root binary (setpriv) already
 * runs confined, and it drops to the chat user with no capabilities and
 * no_new_privs before the command starts.
 */

/** The PATH of every root step: system directories only. */
export const HOST_CHAT_ROOT_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
export const HOST_CHAT_DISK_FULL_EXIT_CODE = 75;
export const HOST_CHAT_UID_COLLISION_ERROR =
  "AGENT_CHAT_UID_COLLISION: another chat already holds this chat's Linux user on this machine";
export const HOST_CHAT_AUTH_HANDOVER_ERROR =
  "AGENT_PROVIDER_AUTH_HANDOVER_FAILED: a provider credential root for this chat is not a plain directory";
/** Minimum free space on the artifacts volume before a chat command may start. */
const HOST_CHAT_MIN_FREE_KIB = 1024 * 1024;
const HOST_CHAT_STATE_DIRECTORY = "/var/lib/awesomic-chat";
const CHAT_USER_PATTERN = "[ca]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]";

export class HostChatDiskFullError extends Error {
  readonly code = AGENT_WORKSPACE_DISK_FULL_ERROR_CODE;

  constructor() {
    super(`${AGENT_WORKSPACE_DISK_FULL_ERROR_CODE}: the project disk has less than 1 GiB free`);
    this.name = "HostChatDiskFullError";
  }
}

/**
 * Root shell, idempotent, run before every host chat command (users live in the
 * container's /etc and are recreated after a container recreate). Every `find`
 * is `-P -execdir`, so a chat cannot redirect a root chown through a symlink.
 */
export const HOST_CHAT_PREPARE_COMMAND = [
  "set -eu",
  `HOST_CHAT_SHARE_TREE='${PROJECT_TREE_SHARE_SCRIPT}'`,
  'user="$1"; uid="$2"; group="$3"; gid="$4"; shared="$5"; artifacts="$6"; owner="$7"; shift 7',
  '[[ "$owner" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || exit 64',
  'create=(); n="$1"; shift; while test "${#create[@]}" -lt "$n"; do create+=("$1"); shift; done',
  'present=(); n="$1"; shift; while test "${#present[@]}" -lt "$n"; do present+=("$1"); shift; done',
  'auth=(); n="$1"; shift; while test "${#auth[@]}" -lt "$n"; do auth+=("$1"); shift; done',
  'test "$#" = 0',
  'for n in "$uid" "$gid"; do case "$n" in "" | *[!0-9]*) exit 64 ;; esac; test "$n" -ge 100000; done',
  `case "$user" in ${CHAT_USER_PATTERN}) ;; *) exit 64 ;; esac`,
  'case "$artifacts" in /*/artifacts) ;; *) exit 64 ;; esac',
  'test "$(id -u)" = "0"',
  `avail="$(df -Pk -- "$artifacts" | awk 'NR==2 {print $4}')"; test -n "$avail"`,
  `if test "$avail" -lt ${HOST_CHAT_MIN_FREE_KIB}; then echo ${AGENT_WORKSPACE_DISK_FULL_ERROR_CODE} >&2; exit ${HOST_CHAT_DISK_FULL_EXIT_CODE}; fi`,
  "umask 022",
  `install -d -o root -g root -m 0700 ${HOST_CHAT_STATE_DIRECTORY}`,
  `exec 9>${HOST_CHAT_STATE_DIRECTORY}/launch.lock`,
  "flock -w 30 9",
  'ensure_group() { if entry="$(getent group "$1")"; then test "$(printf "%s" "$entry" | cut -d: -f3)" = "$2"; else groupadd -g "$2" "$1"; fi; }',
  'ensure_group "$group" "$gid"',
  'ensure_group "$user" "$uid"',
  // The uid is a 28-bit hash slice: the user records its owner, any other owner is refused.
  'if entry="$(getent passwd "$user")"; then',
  '  test "$(printf "%s" "$entry" | cut -d: -f3-4)" = "$uid:$uid"',
  `  if test "$(printf "%s" "$entry" | cut -d: -f5)" != "$owner"; then echo "${HOST_CHAT_UID_COLLISION_ERROR}" >&2; exit 1; fi`,
  'else useradd -l -M -N -u "$uid" -g "$uid" -c "$owner" -d /nonexistent -s /bin/bash "$user"; fi',
  // Same system git rules as the project VM: every chat is its own uid in one shared tree.
  'if test "$shared" != "-"; then for safe in "$shared" "$shared/*"; do git config --file /etc/gitconfig --get-all safe.directory 2>/dev/null | grep -qxF -- "$safe" || git config --file /etc/gitconfig --add safe.directory "$safe"; done; fi',
  'test "$(git config --file /etc/gitconfig --get gc.auto 2>/dev/null || true)" = "0" || git config --file /etc/gitconfig gc.auto 0',
  'test "$(git config --file /etc/gitconfig --get core.sharedRepository 2>/dev/null || true)" = "group" || git config --file /etc/gitconfig core.sharedRepository group',
  "exec 9>&-",
  // Each directory from the artifacts root down to a root's parent: searchable by
  // chats, writable only by its root owner. None of them is chat-writable.
  'reach() { case "$1" in "$artifacts"/*) ;; *) exit 64 ;; esac; d="$artifacts"; rest="${1#"$artifacts"/}"; while :; do test -d "$d"; test ! -L "$d"; chmod o+x,go-w "$d"; case "$rest" in */*) d="$d/${rest%%/*}"; rest="${rest#*/}" ;; *) break ;; esac; done; }',
  'if test "$shared" != "-"; then',
  '  mkdir -p -- "${shared%/*}"; reach "$shared"',
  '  if test ! -e "$shared" && test ! -L "$shared"; then mkdir -- "$shared"; fi',
  '  test -d "$shared"; test ! -L "$shared"',
  '  chgrp "$gid" "$shared"; chmod g+rwxs "$shared"',
  `  boot="$(cat /proc/sys/kernel/random/boot_id)"; test -n "$boot"; marker="${HOST_CHAT_STATE_DIRECTORY}/tree-$gid"`,
  '  if test "$(cat "$marker" 2>/dev/null || true)" != "$boot"; then',
  '    exec 8>"$marker.lock"; flock 8',
  '    if test "$(cat "$marker" 2>/dev/null || true)" != "$boot"; then',
  '      python3 -I -S -c "$HOST_CHAT_SHARE_TREE" "$shared" "$gid"',
  '      printf "%s" "$boot" > "$marker"',
  "    fi",
  "    exec 8>&-",
  "  fi",
  "fi",
  // Private roots: the chat's alone. Setgid to its private group, so a file the
  // root worker writes there mid-turn (umask 0007) stays readable to the chat.
  'for p in "${create[@]}"; do',
  '  mkdir -p -- "${p%/*}"; reach "$p"',
  '  if test -e "$p" || test -L "$p"; then test -d "$p"; test ! -L "$p"; else mkdir -m 2770 -- "$p"; fi',
  '  find -P "$p" -xdev \\( ! -user "$uid" -o ! -group "$uid" \\) -execdir chown -h "$uid:$uid" {} +',
  '  chmod 2770 "$p"',
  "done",
  'for p in ${present[@]+"${present[@]}"}; do',
  '  if test -d "$p" && test ! -L "$p"; then find -P "$p" -xdev \\( ! -user "$uid" -o ! -group "$uid" \\) -execdir chown -h "$uid:$uid" {} +; chmod 0700 "$p"; fi',
  "done",
  // Provider auth the root worker materialized for this turn (subscription
  // credentials, scripted-turn roots; the policy's server-derived authReadRoots):
  // handed to the chat alone, 0700. Its parent becomes searchable, never listable
  // or writable; a world-writable sticky parent (/tmp) is left as it is.
  'for p in ${auth[@]+"${auth[@]}"}; do',
  '  case "$p" in /*/*) ;; *) exit 64 ;; esac; case "$p" in "$artifacts" | "$artifacts"/*) exit 64 ;; esac',
  `  if test ! -d "$p" || test -L "$p"; then echo "${HOST_CHAT_AUTH_HANDOVER_ERROR}" >&2; exit 1; fi`,
  '  parent="${p%/*}"; test -d "$parent"; test ! -L "$parent"',
  '  if test "$(stat -c %a "$parent")" != 1777; then test "$(stat -c %u "$parent")" = 0; chmod o+x,go-rw "$parent"; fi',
  '  find -P "$p" -xdev \\( ! -user "$uid" -o ! -group "$uid" \\) -execdir chown -h "$uid:$uid" {} +',
  '  chmod 0700 "$p"',
  "done",
].join("\n");

/** Root argv for the prepare step. */
export function buildHostChatPrepareArgs(principal: VercelChatPrincipal, authRoots: readonly string[] = []): string[] {
  const anchor = principal.sharedRoot ?? principal.privateRoots[0];
  const marker = anchor?.indexOf("/artifacts/") ?? -1;
  if (!anchor || marker <= 0) throw new Error("host chat principal has no workspace anchor");
  return [
    "/bin/bash",
    "-ceu",
    HOST_CHAT_PREPARE_COMMAND,
    "awesomic-host-chat-prepare",
    principal.user,
    String(principal.uid),
    principal.projectGroup,
    String(principal.projectGid),
    principal.sharedRoot ?? "-",
    anchor.slice(0, marker + "/artifacts".length),
    principal.owner,
    String(principal.privateRoots.length),
    ...principal.privateRoots,
    String(principal.privateRootsIfPresent.length),
    ...principal.privateRootsIfPresent,
    String(authRoots.length),
    ...authRoots,
  ];
}

/**
 * The host command starts as root (helper, then setpriv), so names that make a
 * privileged process load or read files the caller chose never reach it: the
 * dynamic loader's `LD_*` and glibc's other unsafe-for-privileged names (glibc
 * `UNSECURE_ENVVARS`, minus TMPDIR, which the chat itself uses), the same set
 * the project VM's root lane strips.
 */
const ROOT_UNSAFE_ENV_NAMES = new Set([
  "GCONV_PATH",
  "GETCONF_DIR",
  "HOSTALIASES",
  "LOCALDOMAIN",
  "LOCPATH",
  "MALLOC_TRACE",
  "NIS_PATH",
  "NLSPATH",
  "RESOLV_HOST_CONF",
  "RES_OPTIONS",
  "TZDIR",
]);

/** A copy of `env` without the names unsafe for the root start of a host chat command. */
export function hostChatSpawnEnv<Env extends Record<string, string | undefined>>(env: Env): Env {
  const safe = { ...env };
  for (const name of Object.keys(safe)) {
    if (name.startsWith("LD_") || ROOT_UNSAFE_ENV_NAMES.has(name)) delete safe[name];
  }
  return safe;
}

/** setpriv flags that leave the chat user with its private and project groups only, and no capabilities. */
export function hostChatDropArgs(principal: Pick<VercelChatPrincipal, "uid" | "projectGid">): string[] {
  return [
    `--reuid=${principal.uid}`,
    `--regid=${principal.uid}`,
    `--groups=${principal.projectGid}`,
    "--bounding-set=-all",
    "--inh-caps=-all",
    "--ambient-caps=-all",
    "--no-new-privs",
  ];
}

export interface HostChatLaunchDeps {
  laneState(): HostChatLaneState;
  /** Runs the root prepare argv; exit code and stderr. */
  runPrepare(argv: readonly string[]): { exitCode: number; stderr: string };
}

const systemHostChatLaunchDeps: HostChatLaunchDeps = {
  laneState: hostChatLaneState,
  runPrepare(argv) {
    const result = Bun.spawnSync([...argv], {
      env: { PATH: HOST_CHAT_ROOT_PATH },
      cwd: "/",
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    return { exitCode: result.exitCode ?? 1, stderr: result.stderr.toString() };
  },
};

/**
 * Prepare the chat that owns `policy` and return its principal, or null when
 * the worker runs outside its image (the caller keeps today's behaviour, and the
 * spawn fails closed with the helper's ENOENT). Throws when the lane is
 * unavailable or preparation fails; there is no shared-user fallback.
 */
export function prepareHostChat(
  policy: AgentFilesystemPolicy,
  deps: HostChatLaunchDeps = systemHostChatLaunchDeps,
): VercelChatPrincipal | null {
  const state = deps.laneState();
  if (state.kind === "outside-image") return null;
  if (state.kind === "unavailable") {
    throw new AgentFilesystemConfinementUnavailableError(
      `${AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE}: ${hostLaneUnavailableMessage(state.reason)}`,
    );
  }
  const principal = vercelChatPrincipalForPolicy(policy);
  const result = deps.runPrepare(buildHostChatPrepareArgs(principal, parseAgentFilesystemPolicy(policy).authReadRoots));
  if (result.exitCode === HOST_CHAT_DISK_FULL_EXIT_CODE) throw new HostChatDiskFullError();
  if (result.exitCode !== 0) {
    const stderr = result.stderr.trim().slice(0, 500);
    throw new AgentFilesystemConfinementUnavailableError(
      `${AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE}: host chat preparation failed${stderr ? `: ${stderr}` : ""}`,
    );
  }
  return principal;
}

/** argv for one host command under `policy`: confinement helper → setpriv (chat user) → command. */
export function hostChatSpawnCommand(
  policy: AgentFilesystemPolicy,
  principal: VercelChatPrincipal | null,
  command: string,
  args: readonly string[],
): string[] {
  const confined = principal
    ? buildFilesystemConfinementArgv(policy, HOST_CHAT_SETPRIV, [
        ...hostChatDropArgs(principal),
        "--",
        command,
        ...args,
      ])
    : buildFilesystemConfinementArgv(policy, command, args);
  return [SOMIC_FS_CONFINEMENT_EXECUTABLE, ...confined];
}
