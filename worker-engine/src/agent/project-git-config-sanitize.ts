// biome-ignore-all lint/suspicious/noTemplateCurlyInString: These constants contain shell parameter expansions.
/**
 * Strip command-running settings from every git config in the project tree
 * before a turn's agent runs.
 *
 * WHY. Every chat of a project works in one shared tree, `.git/` included: a
 * Drive the chats share live, a host folder, or files restored from the last
 * save. So a repository config is data another chat wrote. Git runs commands
 * that config names: a `filter.<driver>.clean` plus a `.gitattributes` line runs
 * on `git add` and `git status`, `diff.<driver>.textconv` on `git diff`, a
 * `credential.helper` receives the password git just used. One chat (or a
 * prompt-injected agent in it) could plant one and have it run in the next
 * chat's turn, with that chat's `$GH_TOKEN` in the environment.
 *
 * WHY HERE AND NOT ONLY IN THE ENVIRONMENT. `gitCredentialEnvironment` already
 * overrides every fixed-name key (`core.hooksPath`, `core.sshCommand`,
 * `credential.helper`, ...) for every git the turn runs. A driver name is chosen
 * by whoever writes the config, so no environment override can reach
 * `filter.<anything>.clean`, and `.git/info/attributes` outranks every
 * attributes file Studio could supply. Removing the driver is what disarms it: a
 * `filter=` attribute with no configured command does nothing.
 *
 * WHY A REJECT-LIST. Git config keys are an open set and almost all of them are
 * plain data the project legitimately keeps (remotes, branches, user.*). The
 * keys git runs as commands are a documented, closed family (git-config(1)),
 * listed in `DROP_KEYS`; an unknown key is inert data, so it stays.
 *
 * It runs as the turn's own principal and under its filesystem policy, so it
 * reaches exactly the configs that turn's git could read. A config it can read
 * but cannot clean fails the turn closed.
 */

import { type AgentFilesystemPolicy, agentFilesystemPolicyWorkingRoot } from "@/runtime/agent-filesystem-policy.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";

export const PROJECT_GIT_CONFIG_UNSAFE_ERROR_CODE = "AGENT_PROJECT_GIT_CONFIG_UNSAFE" as const;

/** Keys git runs as a command (or that let a man-in-the-middle read the token). Names are lowercase except subsections. */
const DROP_KEYS = [
  "filter\\..+\\.(clean|smudge|process)",
  "diff\\..+\\.(textconv|command)",
  "diff\\.external",
  "merge\\..+\\.driver",
  "include\\.path",
  "includeif\\..+\\.path",
  "credential\\.(.+\\.)?helper",
  "core\\.(sshcommand|pager|editor|askpass|fsmonitor|hookspath|gitproxy|alternaterefscommand)",
  "sequence\\.editor",
  "gpg\\.(.+\\.)?program",
  "gpg\\.ssh\\.defaultkeycommand",
  "remote\\..+\\.(uploadpack|receivepack)",
  "uploadpack\\.packobjectshook",
  "(difftool|mergetool|man|browser)\\..+\\.(cmd|path)",
  "hook\\..+\\.command",
  "pager\\..+",
  "sendemail\\.(.+\\.)?(smtpserver|tocmd|cccmd|headercmd|sendmailcmd)",
  "http\\.(.+\\.)?(sslverify|sslcainfo|sslcapath)",
] as const;

/** Keys that are data unless the value starts with `!`, which git runs through the shell. */
const SHELL_VALUE_KEYS = ["alias\\..+", "submodule\\..+\\.update"] as const;

const UNSAFE_MARKER = "AWESOMIC_GIT_CONFIG_UNSAFE";

/**
 * Runs with the paths `find` passed it. A git directory is found by its config
 * (with `HEAD` beside it), through a `.git` file or symlink, or through a
 * `commondir` file, so linked worktrees, submodules and bare repositories are
 * covered, including a gitdir a pointer places outside the project tree.
 */
const PER_FILE_SCRIPT = [
  `drop='^(${DROP_KEYS.join("|")})$'`,
  `bang='^(${SHELL_VALUE_KEYS.join("|")})$'`,
  `unsafe() { printf '%s %s\\n' ${UNSAFE_MARKER} "$1"; }`,
  'unset_all() { git config --file "$1" --unset-all "$2" ${3:+"$3"}; rc=$?; test "$rc" = 0 || test "$rc" = 5; }',
  "clean() {",
  '  f="$1"',
  '  test -f "$f" && test -r "$f" || return 0',
  // A config git cannot parse is one git refuses to run with, so nothing in it runs.
  '  names="$(git config --file "$f" --no-includes --name-only --list 2>/dev/null)" || return 0',
  '  printf \'%s\\n\' "$names" | grep -Ei "$drop" | sort -u | while IFS= read -r n; do unset_all "$f" "$n" || exit 1; done || unsafe "$f"',
  '  printf \'%s\\n\' "$names" | grep -Ei "$bang" | sort -u | while IFS= read -r n; do unset_all "$f" "$n" \'^[[:space:]]*!\' || exit 1; done || unsafe "$f"',
  '  left="$(git config --file "$f" --no-includes --name-only --list 2>/dev/null)" || { unsafe "$f"; return 0; }',
  '  if printf \'%s\\n\' "$left" | grep -Eiq "$drop"; then unsafe "$f"; fi',
  '  if git config --file "$f" --no-includes --get-regexp "$bang" \'^[[:space:]]*!\' >/dev/null 2>&1; then unsafe "$f"; fi',
  "}",
  'under() { case "$2" in /*) printf "%s" "$2" ;; *) printf "%s/%s" "$1" "$2" ;; esac; }',
  "gitdir() {",
  '  test -d "$1" || return 0',
  '  clean "$1/config"; clean "$1/config.worktree"',
  '  if test -f "$1/commondir"; then c="$(head -n 1 "$1/commondir")"; test -n "$c" && clean "$(under "$1" "$c")/config"; fi',
  "}",
  "for f do",
  '  d="${f%/*}"',
  '  case "${f##*/}" in',
  '    .git) if test -d "$f"; then gitdir "$f"; else g="$(sed -n "1s/^gitdir: *//p" "$f")"; test -n "$g" && gitdir "$(under "$d" "$g")"; fi ;;',
  '    commondir) gitdir "$d" ;;',
  '    *) if test -e "$d/HEAD" || test -L "$d/HEAD"; then clean "$f"; fi ;;',
  "  esac",
  "done",
].join("\n");

/**
 * `sh -c` body; `$1` is the project root. Prints one marker line per config it
 * could not clean. `find` errors (a file another chat removed mid-walk) are not
 * failures: a config `find` cannot reach is one this principal's git cannot
 * read either.
 */
export const PROJECT_GIT_CONFIG_SANITIZE_SCRIPT = [
  'root="$1"',
  'test -d "$root" || exit 0',
  "command -v git >/dev/null 2>&1 || exit 0",
  // Never inside a repository, so `git config --file` reads only that file.
  "cd /",
  `find -P "$root" -xdev \\( -name config -o -name config.worktree -o -name .git -o -name commondir \\) \\( -type f -o -type l \\) -exec sh -c '${PER_FILE_SCRIPT.replaceAll("'", "'\\''")}' awesomic-git-config-sanitize {} + 2>/dev/null`,
  "exit 0",
].join("\n");

const SANITIZE_TIMEOUT_MS = 120_000;

export class ProjectGitConfigUnsafeError extends Error {
  readonly code = PROJECT_GIT_CONFIG_UNSAFE_ERROR_CODE;

  constructor(detail: string) {
    super(`${PROJECT_GIT_CONFIG_UNSAFE_ERROR_CODE}: ${detail}`);
    this.name = "ProjectGitConfigUnsafeError";
  }
}

export interface ProjectGitConfigSanitizeInput {
  /** The turn's runtime; null on the host lane. */
  sandbox: SandboxHandle | null;
  /**
   * The turn's server-derived filesystem authority: its working root is the
   * tree checked, and on a runtime the check runs under it. A turn without one
   * has no project root to check, and on a runtime it can run no command at all
   * (`requireSandboxCommandFilesystemAuthority`), so its provider never starts.
   */
  filesystemPolicy: AgentFilesystemPolicy | undefined;
}

/** Throws `ProjectGitConfigUnsafeError` when a config the turn's git could read still names a command. */
export async function sanitizeProjectGitConfig(input: ProjectGitConfigSanitizeInput): Promise<void> {
  const policy = input.filesystemPolicy;
  if (!policy) return;
  const root = agentFilesystemPolicyWorkingRoot(policy);
  const args = ["-c", PROJECT_GIT_CONFIG_SANITIZE_SCRIPT, "awesomic-git-config-sanitize", root];
  const result = input.sandbox
    ? await input.sandbox.runCommand("sh", args, {
        cwd: root,
        env: { LC_ALL: "C" },
        timeoutMs: SANITIZE_TIMEOUT_MS,
        filesystemPolicy: policy,
      })
    : await runOnHost(args);
  if (result.exitCode !== 0) {
    throw new ProjectGitConfigUnsafeError(`the git config check exited ${result.exitCode}`);
  }
  const unsafe = result.stdout
    .split("\n")
    .filter((line) => line.startsWith(`${UNSAFE_MARKER} `))
    .map((line) => line.slice(UNSAFE_MARKER.length + 1));
  if (unsafe.length > 0) {
    throw new ProjectGitConfigUnsafeError(
      `a git config in the project names a command and could not be cleaned: ${unsafe.slice(0, 5).join(", ")}`,
    );
  }
}

async function runOnHost(args: string[]): Promise<{ exitCode: number; stdout: string }> {
  const child = Bun.spawn(["sh", ...args], {
    cwd: "/",
    // Explicit allowlist: the worker's own environment never reaches this child.
    env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", LC_ALL: "C" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: SANITIZE_TIMEOUT_MS,
  });
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { exitCode, stdout };
}
