import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  vercelAppUserForProject,
  vercelChatPrincipalForPolicy,
  vercelChatPrivateDirectoryOwner,
  vercelChatUserForSession,
} from "../sandbox/backends/vercel-chat-principal.ts";
import { ARTIFACT_PATHS } from "../shared/artifact-paths.ts";
import { type AgentFilesystemPolicy, agentFilesystemPolicyWorkingRoot } from "./agent-filesystem-policy.ts";
import { type HostChatLaneState, hostChatLaneState } from "./host-chat-isolation.ts";
import { HOST_CHAT_ROOT_PATH } from "./host-chat-launch.ts";
import { runnerFilesystemTemporaryRoot } from "./runner-filesystem-policy.ts";

/**
 * Turn end, eviction and preview stop for host chats: the host twin of the
 * project VM's `cgroup.kill`. Without cgroups a chat's leftovers are found by
 * its Linux user: every process of that uid is killed until none is left.
 * Only chat and Fusion child users (`c-`) and, for a preview stop, the
 * project's app user (`a-`) are ever targets; the worker itself never is.
 */

/** Kill every process of uid `$1` (a chat or app user) and wait until none is left (≤ 10 s). */
const KILL_USER_FUNCTION = [
  "kill_user() {",
  '  u="$1"; case "$u" in "" | *[!0-9]*) exit 64 ;; esac; test "$u" -ge 100000',
  "  i=0",
  "  while :; do",
  '    if pgrep -U "$u" >/dev/null; then :; else rc=$?; test "$rc" = 1; return 0; fi',
  `    setpriv "--reuid=$u" "--regid=$u" --clear-groups --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs -- /bin/bash -c 'kill -KILL -1 2>/dev/null; true'`,
  '    i=$((i + 1)); test "$i" -lt 200; sleep 0.05',
  "  done",
  "}",
].join("\n");

/**
 * `$1` project tree or `-`, `$2` project gid, `$3` chat uid; then every uid to
 * kill. After the kill, the chat's own files in the tree are shared with the
 * project group, walked as the chat (never as root), like the project VM does.
 */
export const HOST_CHAT_END_TURN_COMMAND = [
  "set -eu",
  'test "$(id -u)" = "0"',
  'test "$#" -ge 3',
  'shared="$1"; gid="$2"; uid="$3"; shift 3',
  KILL_USER_FUNCTION,
  'for u in "$@"; do kill_user "$u"; done',
  'if test "$shared" != "-" && test -d "$shared" && test ! -L "$shared"; then',
  '  case "$uid" in "" | *[!0-9]*) exit 64 ;; esac; case "$gid" in "" | *[!0-9]*) exit 64 ;; esac',
  '  setpriv "--reuid=$uid" "--regid=$uid" "--groups=$gid" --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs -- find -P "$shared" -mindepth 1 -xdev -user "$uid" \\( ! -group "$gid" -execdir chgrp -h "$gid" {} + -o -true \\) \\( -type d ! -perm -2070 -execdir chmod g+rwxs {} + -o -true \\) \\( -type f ! -perm -0060 -execdir chmod g+rw {} + -o -true \\) \\( -type f -perm -0100 ! -perm -0010 -execdir chmod g+x {} + -o -true \\) || echo "chat turn end: some project files could not be shared with the project group" >&2',
  "fi",
].join("\n");

/** Entries `<uid>:<chat temporary root or ->`: kill the user, then remove its private temporary root. */
export const HOST_CHAT_EVICT_COMMAND = [
  "set -eu",
  'test "$(id -u)" = "0"',
  KILL_USER_FUNCTION,
  'for entry in "$@"; do',
  '  kill_user "${entry%%:*}"; p="${entry#*:}"',
  '  if test "$p" != "-"; then',
  '    [[ "$p" =~ ^/.+/artifacts/(\\.somic-agent-turns/[0-9a-f-]{36}|\\.somic-agent-children/[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36})$ ]] || exit 64',
  '    if test -L "$p"; then rm -f -- "$p"; elif test -e "$p"; then rm -rf -- "$p"; fi',
  '    test ! -e "$p"; test ! -L "$p"',
  "  fi",
  "done",
].join("\n");

export interface HostChatEndDeps {
  laneState(): HostChatLaneState;
  run(argv: readonly string[]): Promise<{ exitCode: number; stderr: string }>;
  /** Directory entries, or [] when the directory does not exist. */
  list(dir: string): string[];
  /** The host artifacts root (`<cwd>/artifacts`). */
  artifactsRoot: string;
}

export const systemHostChatEndDeps: HostChatEndDeps = {
  laneState: hostChatLaneState,
  async run(argv) {
    const child = Bun.spawn([...argv], {
      env: { PATH: HOST_CHAT_ROOT_PATH },
      cwd: "/",
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { exitCode, stderr };
  },
  list(dir) {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  artifactsRoot: resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR),
};

/** The Fusion children a session ran on this host: their temporary roots and users. */
function sessionChildren(sessionId: string, deps: HostChatEndDeps): { uid: number; root: string }[] {
  const childrenRoot = join(deps.artifactsRoot, ".somic-agent-children");
  const found: { uid: number; root: string }[] = [];
  for (const authority of deps.list(childrenRoot)) {
    for (const child of deps.list(join(childrenRoot, authority, sessionId))) {
      const root = join(childrenRoot, authority, sessionId, child);
      const owner = vercelChatPrivateDirectoryOwner(join(root, "temporary"));
      if (owner) found.push({ uid: owner.uid, root });
    }
  }
  return found;
}

async function runRoot(deps: HostChatEndDeps, script: string, name: string, args: readonly string[]): Promise<void> {
  const result = await deps.run(["/bin/bash", "-ceu", script, name, ...args]);
  if (result.exitCode !== 0) {
    throw new Error(`${name} failed${result.stderr.trim() ? `: ${result.stderr.trim().slice(0, 300)}` : ""}`);
  }
}

/**
 * A host turn ended (done, failed or paused): kill what its chat and its Fusion
 * children left running, then share the chat's own project files with the
 * project group. A policy outside the host artifacts root (a remote turn that
 * lost its runtime) and a lane that is not ready have nothing to end here.
 */
export async function hostEndChatTurn(
  sessionId: string,
  policy: AgentFilesystemPolicy,
  deps: HostChatEndDeps = systemHostChatEndDeps,
): Promise<void> {
  if (deps.laneState().kind !== "ready") return;
  if (!agentFilesystemPolicyWorkingRoot(policy).startsWith(`${deps.artifactsRoot}/`)) return;
  const principal = vercelChatPrincipalForPolicy(policy);
  if (!principal.user.startsWith("c-")) return;
  const uids = [principal.uid, ...sessionChildren(sessionId, deps).map((child) => child.uid)];
  const shared = principal.sharedRoot ?? "-";
  await runRoot(deps, HOST_CHAT_END_TURN_COMMAND, "awesomic-host-chat-end", [
    shared,
    String(principal.projectGid),
    String(principal.uid),
    ...uids.map(String),
  ]);
}

/**
 * A chat was deleted or its member removed: kill its sessions' (and their Fusion
 * children's) processes and remove their private temporary roots. Other chats
 * keep running. Throws when the kill or removal did not complete.
 */
export async function hostEvictChatSessions(
  sessionIds: readonly string[],
  deps: HostChatEndDeps = systemHostChatEndDeps,
): Promise<void> {
  if (deps.laneState().kind !== "ready" || sessionIds.length === 0) return;
  const workspaceRoot = resolve(deps.artifactsRoot, "..");
  const entries = sessionIds.flatMap((sessionId) => [
    `${vercelChatUserForSession(sessionId).uid}:${runnerFilesystemTemporaryRoot(workspaceRoot, sessionId)}`,
    ...sessionChildren(sessionId, deps).map((child) => `${child.uid}:${child.root}`),
  ]);
  await runRoot(deps, HOST_CHAT_EVICT_COMMAND, "awesomic-host-chat-evict", entries);
}

/** A member was removed: stop the project's preview (its app user's processes), whoever started it. */
export async function hostStopProjectAppLane(
  projectId: string,
  deps: HostChatEndDeps = systemHostChatEndDeps,
): Promise<void> {
  if (deps.laneState().kind !== "ready") return;
  await runRoot(deps, HOST_CHAT_EVICT_COMMAND, "awesomic-host-app-stop", [
    `${vercelAppUserForProject(projectId).uid}:-`,
  ]);
}
