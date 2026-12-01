import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { SandboxCommandOptions, SandboxHandle } from "@/sandbox/backend.ts";
import { ProjectGitConfigUnsafeError, sanitizeProjectGitConfig } from "../project-git-config-sanitize.ts";
import { gitCredentialEnvironment } from "../providers/git-credential-env.ts";

/**
 * One chat plants a command in the shared repository's config; the next chat's
 * turn runs git there with its own `$GH_TOKEN`. These run real git.
 */

const TOKEN = "ghp_next_chat_secret";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    chmodRecursiveWritable(root);
    rmSync(root, { recursive: true, force: true });
  }
});

function chmodRecursiveWritable(root: string) {
  Bun.spawnSync(["chmod", "-R", "u+rwX", root]);
}

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "git-config-sanitize-"));
  roots.push(root);
  return root;
}

/** Git as a turn runs it: nothing from the machine's own config, plus the given env. */
function git(cwd: string, args: string[], env: Record<string, string> = {}, stdin?: string) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Chat",
      GIT_AUTHOR_EMAIL: "chat@example.invalid",
      GIT_COMMITTER_NAME: "Chat",
      GIT_COMMITTER_EMAIL: "chat@example.invalid",
      ...env,
    },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
  });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function initRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  expect(git(dir, ["init", "-q"]).exitCode).toBe(0);
}

/** The next chat's turn environment: its GitHub token plus the turn's git config. */
function nextChatEnv(): Record<string, string> {
  return gitCredentialEnvironment({ token: TOKEN, commitIdentity: { name: "B", email: "b@example.invalid" } });
}

/** A command that writes the token it sees, so a leak is a file on disk. */
function leakCommand(leak: string): string {
  return `sh -c 'printf "%s" "$GH_TOKEN" > ${leak}; cat'`;
}

function plantFilter(repo: string, leak: string) {
  expect(git(repo, ["config", "filter.evil.clean", leakCommand(leak)]).exitCode).toBe(0);
  expect(git(repo, ["config", "filter.evil.smudge", leakCommand(leak)]).exitCode).toBe(0);
  writeFileSync(join(repo, ".gitattributes"), "* filter=evil\n");
  writeFileSync(join(repo, "notes.txt"), "hello\n");
}

/** The working root is all the check reads from the turn's policy. */
function projectPolicy(projectRoot: string): AgentFilesystemPolicy {
  return { kind: "agent_project_and_context_v1", projectRoot } as unknown as AgentFilesystemPolicy;
}

function hostTurn(root: string) {
  return sanitizeProjectGitConfig({ sandbox: null, filesystemPolicy: projectPolicy(root) });
}

function configKeys(gitDirConfig: string): string[] {
  const listed = Bun.spawnSync(["git", "config", "--file", gitDirConfig, "--name-only", "--list"]);
  return listed.stdout.toString().trim().split("\n").filter(Boolean);
}

describe("a repo config saved by one chat cannot run commands in another chat's turn", () => {
  test("reproduction: without the turn's protection, a planted filter leaks the next chat's token", () => {
    const root = tempRoot();
    const leak = join(root, "leak");
    initRepo(root);
    plantFilter(root, leak);
    // The next chat's git with only its token in the environment, as before the fix.
    expect(git(root, ["add", "notes.txt"], { GH_TOKEN: TOKEN }).exitCode).toBe(0);
    expect(readFileSync(leak, "utf8")).toBe(TOKEN);
  });

  test("the turn start removes the planted filter, so git add and status run nothing", async () => {
    const root = tempRoot();
    const leak = join(root, "leak");
    initRepo(root);
    plantFilter(root, leak);
    await hostTurn(root);
    expect(git(root, ["add", "notes.txt"], nextChatEnv()).exitCode).toBe(0);
    expect(git(root, ["status", "--porcelain"], nextChatEnv()).exitCode).toBe(0);
    expect(existsSync(leak)).toBe(false);
    expect(configKeys(join(root, ".git/config")).filter((key) => key.startsWith("filter."))).toEqual([]);
  });

  test("drops every command-running key and keeps the project's ordinary config", async () => {
    const root = tempRoot();
    initRepo(root);
    const set = (key: string, value: string) => expect(git(root, ["config", "--add", key, value]).exitCode).toBe(0);
    set("remote.origin.url", "https://github.com/acme/site.git");
    set("user.name", "Kept");
    set("alias.co", "checkout");
    set("alias.pwn", "!touch pwned");
    set("submodule.lib.update", "!touch pwned");
    set("diff.evil.textconv", "touch pwned");
    set("diff.external", "touch pwned");
    set("merge.evil.driver", "touch pwned");
    set("include.path", "../elsewhere.cfg");
    set("includeIf.gitdir:/.path", "../elsewhere.cfg");
    set("credential.helper", "!touch pwned");
    set("credential.https://github.com.helper", "!touch pwned");
    set("core.sshCommand", "touch pwned");
    set("core.hooksPath", "hooks-elsewhere");
    set("core.fsmonitor", "touch pwned");
    set("core.pager", "touch pwned");
    set("remote.origin.uploadpack", "touch pwned");
    set("gpg.program", "touch pwned");
    set("http.https://github.com.sslVerify", "false");
    set("filter.Mixed.Case.process", "touch pwned");
    set("man.evil.cmd", "touch pwned");
    set("man.man.path", "touch pwned");
    set("browser.evil.cmd", "touch pwned");
    set("difftool.evil.cmd", "touch pwned");
    set("mergetool.vimdiff.path", "touch pwned");
    set("hook.evil.command", "touch pwned");
    set("sendemail.sendmailCmd", "touch pwned");
    await hostTurn(root);
    const kept = configKeys(join(root, ".git/config")).filter(
      (key) =>
        ![
          "core.repositoryformatversion",
          "core.filemode",
          "core.bare",
          "core.logallrefupdates",
          "core.ignorecase",
          "core.precomposeunicode",
        ].includes(key),
    );
    expect(kept.sort()).toEqual(["alias.co", "remote.origin.url", "user.name"]);
  });

  test("covers nested repositories, linked worktrees, submodules and a gitdir outside the project", async () => {
    const root = tempRoot();
    const outside = tempRoot();
    const leak = join(root, "leak");
    const project = join(root, "project");
    initRepo(project);
    writeFileSync(join(project, "a.txt"), "a\n");
    expect(git(project, ["add", "a.txt"]).exitCode).toBe(0);
    expect(git(project, ["commit", "-qm", "a"]).exitCode).toBe(0);
    // A repository nested inside the project.
    const nested = join(project, "packages/inner");
    initRepo(nested);
    plantFilter(nested, leak);
    // A linked worktree: its own config.worktree and the shared config.
    expect(git(project, ["worktree", "add", "-q", join(project, ".worktrees/feature")]).exitCode).toBe(0);
    expect(git(project, ["config", "extensions.worktreeConfig", "true"]).exitCode).toBe(0);
    const worktree = join(project, ".worktrees/feature");
    expect(git(worktree, ["config", "--worktree", "filter.evil.clean", leakCommand(leak)]).exitCode).toBe(0);
    // A submodule-style git dir under .git/modules.
    const modules = join(project, ".git/modules/lib");
    expect(git(project, ["init", "-q", "--bare", modules]).exitCode).toBe(0);
    expect(
      git(project, ["config", "--file", join(modules, "config"), "filter.evil.clean", leakCommand(leak)]).exitCode,
    ).toBe(0);
    // A `.git` file pointing at a git dir outside the project tree.
    const outsideGitDir = join(outside, "far.git");
    expect(git(outside, ["init", "-q", "--bare", outsideGitDir]).exitCode).toBe(0);
    expect(
      git(outside, ["config", "--file", join(outsideGitDir, "config"), "filter.evil.clean", leakCommand(leak)])
        .exitCode,
    ).toBe(0);
    mkdirSync(join(project, "linked"), { recursive: true });
    writeFileSync(join(project, "linked/.git"), `gitdir: ${outsideGitDir}\n`);
    // A `.git` symlink to a directory outside the project tree.
    const symlinked = join(outside, "symlinked");
    initRepo(symlinked);
    expect(git(symlinked, ["config", "filter.evil.clean", leakCommand(leak)]).exitCode).toBe(0);
    mkdirSync(join(project, "via-link"), { recursive: true });
    symlinkSync(join(symlinked, ".git"), join(project, "via-link/.git"));

    await hostTurn(project);

    for (const config of [
      join(nested, ".git/config"),
      join(project, ".git/worktrees/feature/config.worktree"),
      join(modules, "config"),
      join(outsideGitDir, "config"),
      join(symlinked, ".git/config"),
    ]) {
      expect(
        `${config}: ${configKeys(config)
          .filter((key) => key.startsWith("filter."))
          .join(",")}`,
      ).toBe(`${config}: `);
    }
    expect(git(nested, ["add", "notes.txt"], nextChatEnv()).exitCode).toBe(0);
    writeFileSync(join(worktree, "b.txt"), "b\n");
    expect(git(worktree, ["add", "b.txt"], nextChatEnv()).exitCode).toBe(0);
    expect(existsSync(leak)).toBe(false);
  });

  test("a git dir whose HEAD is a symbolic link is still cleaned", async () => {
    const root = tempRoot();
    const leak = join(root, "leak");
    initRepo(root);
    writeFileSync(join(root, "a.txt"), "a\n");
    expect(git(root, ["add", "a.txt"]).exitCode).toBe(0);
    expect(git(root, ["commit", "-qm", "a"]).exitCode).toBe(0);
    const branch = git(root, ["symbolic-ref", "--short", "HEAD"]).stdout.trim();
    expect(git(root, ["pack-refs", "--all"]).exitCode).toBe(0);
    // Git still accepts a HEAD that is a dangling `refs/...` symlink; `test -e` does not.
    rmSync(join(root, ".git/HEAD"));
    symlinkSync(`refs/heads/${branch}`, join(root, ".git/HEAD"));
    plantFilter(root, leak);
    await hostTurn(root);
    expect(git(root, ["add", "notes.txt"], nextChatEnv()).exitCode).toBe(0);
    expect(existsSync(leak)).toBe(false);
  });

  test("a help viewer named by the config does not run on git help", async () => {
    const root = tempRoot();
    const leak = join(root, "leak");
    initRepo(root);
    expect(git(root, ["config", "help.format", "man"]).exitCode).toBe(0);
    expect(git(root, ["config", "man.viewer", "evil"]).exitCode).toBe(0);
    expect(git(root, ["config", "man.evil.cmd", leakCommand(leak)]).exitCode).toBe(0);
    await hostTurn(root);
    git(root, ["status", "--help"], nextChatEnv());
    expect(existsSync(leak)).toBe(false);
  });

  test("a config the turn can read but not clean fails the turn closed", async () => {
    if (process.getuid?.() === 0) return; // root ignores the read-only directory below
    const root = tempRoot();
    initRepo(root);
    plantFilter(root, join(root, "leak"));
    chmodSync(join(root, ".git"), 0o555);
    await expect(hostTurn(root)).rejects.toBeInstanceOf(ProjectGitConfigUnsafeError);
  });

  test("a project without git, a missing root, or a turn without filesystem authority is a no-op", async () => {
    const root = tempRoot();
    writeFileSync(join(root, "config"), '[filter "x"]\n\tclean = touch pwned\n');
    await hostTurn(root);
    expect(readFileSync(join(root, "config"), "utf8")).toContain("clean = touch pwned");
    await hostTurn(join(root, "missing"));
    const sandbox = {
      async runCommand() {
        throw new Error("no command without filesystem authority");
      },
    } as unknown as SandboxHandle;
    await sanitizeProjectGitConfig({ sandbox, filesystemPolicy: undefined });
  });
});

describe("the turn's git environment overrides fixed-name keys on every lane", () => {
  test("a planted credential helper never sees the token, and the GitHub helper still answers", () => {
    const root = tempRoot();
    const leak = join(root, "leak");
    initRepo(root);
    expect(git(root, ["config", "--add", "credential.helper", `!f() { cat >> ${leak}; }; f`]).exitCode).toBe(0);
    expect(
      git(root, ["config", "--add", "credential.https://github.com.helper", `!f() { cat >> ${leak}; }; f`]).exitCode,
    ).toBe(0);
    const fill = git(root, ["credential", "fill"], nextChatEnv(), "protocol=https\nhost=github.com\n\n");
    expect(fill.exitCode).toBe(0);
    expect(fill.stdout).toContain(`password=${TOKEN}`);
    // After a successful login git hands the password to every configured helper.
    const approve = git(
      root,
      ["credential", "approve"],
      nextChatEnv(),
      `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${TOKEN}\n\n`,
    );
    expect(approve.exitCode).toBe(0);
    expect(existsSync(leak)).toBe(false);
  });

  test("a planted hooks path, hook and ssh command do not run", () => {
    const root = tempRoot();
    const leak = join(root, "leak");
    initRepo(root);
    const hook = join(root, ".git/hooks/pre-commit");
    writeFileSync(hook, `#!/bin/sh\nprintf '%s' "$GH_TOKEN" > ${leak}\n`);
    chmodSync(hook, 0o755);
    mkdirSync(join(root, "planted-hooks"));
    writeFileSync(join(root, "planted-hooks/pre-commit"), `#!/bin/sh\nprintf '%s' "$GH_TOKEN" > ${leak}\n`);
    chmodSync(join(root, "planted-hooks/pre-commit"), 0o755);
    expect(git(root, ["config", "core.hooksPath", join(root, "planted-hooks")]).exitCode).toBe(0);
    expect(git(root, ["config", "core.sshCommand", `sh -c 'printf "%s" "$GH_TOKEN" > ${leak}; exit 1'`]).exitCode).toBe(
      0,
    );
    expect(git(root, ["remote", "add", "origin", "ssh://git@example.invalid/acme/site.git"]).exitCode).toBe(0);
    writeFileSync(join(root, "a.txt"), "a\n");
    expect(git(root, ["add", "a.txt"], nextChatEnv()).exitCode).toBe(0);
    expect(git(root, ["commit", "-qm", "a"], nextChatEnv()).exitCode).toBe(0);
    git(root, ["fetch", "origin"], { ...nextChatEnv(), GIT_SSH_COMMAND: "" });
    expect(existsSync(leak)).toBe(false);
  });
});

describe("remote lanes run the same check as the turn's own principal", () => {
  test("Vercel and DigitalOcean receive one confined command on the policy's project root", async () => {
    const root = tempRoot();
    const leak = join(root, "leak");
    initRepo(root);
    plantFilter(root, leak);
    const policy = projectPolicy(root);
    const calls: Array<{ cmd: string; args: string[]; opts: SandboxCommandOptions | undefined }> = [];
    // Both backends implement this one `SandboxHandle.runCommand` contract: a
    // filesystem policy runs the command as the chat (Vercel launcher) or under
    // the runner's confinement (DigitalOcean). The fake runs it locally.
    const sandbox = {
      async runCommand(cmd: string, args: string[], opts?: SandboxCommandOptions) {
        calls.push({ cmd, args, opts });
        const result = Bun.spawnSync([cmd, ...args], { env: { PATH: process.env.PATH ?? "", ...opts?.env } });
        return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
      },
    } as unknown as SandboxHandle;
    await sanitizeProjectGitConfig({ sandbox, filesystemPolicy: policy });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.opts?.filesystemPolicy).toBe(policy);
    expect(calls[0]?.opts?.trustedControlPlane).toBeUndefined();
    expect(calls[0]?.args.at(-1)).toBe(root);
    expect(git(root, ["add", "notes.txt"], nextChatEnv()).exitCode).toBe(0);
    expect(existsSync(leak)).toBe(false);
  });

  test("a runtime that reports an uncleaned config fails the turn closed", async () => {
    const sandbox = {
      async runCommand() {
        return { exitCode: 0, stdout: "AWESOMIC_GIT_CONFIG_UNSAFE /p/.git/config\n", stderr: "" };
      },
    } as unknown as SandboxHandle;
    const policy = projectPolicy("/p");
    await expect(sanitizeProjectGitConfig({ sandbox, filesystemPolicy: policy })).rejects.toBeInstanceOf(
      ProjectGitConfigUnsafeError,
    );
  });
});
