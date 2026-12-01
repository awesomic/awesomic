import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentProjectAndContextFilesystemPolicy } from "../../runtime/agent-filesystem-policy.ts";
import type { SandboxHandle } from "../../sandbox/backend.ts";
import { VERCEL_CHAT_MIN_FREE_KIB } from "../../sandbox/backends/vercel-chat-launcher.ts";
import {
  PROJECT_DRIVE_OPS_ERROR_EXIT,
  PROJECT_DRIVE_OPS_SCRIPT,
  PROJECT_DRIVE_SEED_NO_SPACE,
} from "../../sandbox/project-vm-drive-ops.ts";
import {
  NO_WORKSPACE_IGNORE_RULES,
  type WorkspaceIgnoreRules,
  workspaceIgnoreScannerArgs,
} from "../workspace-ignore-rules.ts";

/**
 * A throwaway copy of the parent workspace that a read-only Fusion child runs in.
 * `cwd` replaces the shared task cwd for that child; `cleanup` removes the copy.
 */
export interface IsolatedChildWorkspace {
  cwd: string;
  chatContextRoot?: string | null;
  cleanup(): Promise<void>;
}

export interface PrepareIsolatedChildWorkspaceInput {
  parentCwd: string;
  occurrenceId: string;
  sandbox?: SandboxHandle | null;
  filesystemPolicy?: AgentProjectAndContextFilesystemPolicy;
  /** The project VM turn's `ignore` rules: what Files never holds is not copied (in-sandbox seed only). */
  ignore?: WorkspaceIgnoreRules;
  /** The child's stop signal: a child stopped while its copy waits in the VM queue never starts it. */
  signal?: AbortSignal;
}

export type PrepareIsolatedChildWorkspace = (
  input: PrepareIsolatedChildWorkspaceInput,
) => Promise<IsolatedChildWorkspace>;

/**
 * Read-only Fusion children run in a throwaway COPY of the parent workspace so a
 * proposer can never mutate the shared artifact the parent — the sole
 * synthesizer-writer — will produce, and so two children never race on the same
 * file (Pattern A: read-only proposers + single writer; see docs/agents and the
 * agent-fusion SKILL).
 *
 * This is provider-AGNOSTIC isolation by design: Codex inside the Vercel microVM
 * cannot enforce its own read-only OS sandbox (it would fail to create a new
 * namespace, exactly as inside Docker — AGENTS.md § Conditional gotchas), and its shell can
 * always write. A throwaway copy — not a per-provider permission flag — is the
 * only mechanism that holds for BOTH Claude and Codex children.
 */
export const prepareIsolatedChildWorkspace: PrepareIsolatedChildWorkspace = async (input) => {
  const filesystemPolicy = input.filesystemPolicy;
  if (filesystemPolicy) {
    const policyInput = { ...input, filesystemPolicy };
    if (input.sandbox) return preparePolicyWorkspaceInSandbox(input.sandbox, policyInput);
    return preparePolicyWorkspaceOnHost(policyInput);
  }
  const childCwd = isolatedChildWorkspacePath(input.sandbox ? SANDBOX_TMP_ROOT : tmpdir(), input.occurrenceId);
  if (input.sandbox) return prepareInSandbox(input.sandbox, input.parentCwd, childCwd, input.ignore, input.signal);
  return prepareOnHost(input.parentCwd, childCwd);
};

async function preparePolicyWorkspaceInSandbox(
  sandbox: SandboxHandle,
  input: PrepareIsolatedChildWorkspaceInput & { filesystemPolicy: AgentProjectAndContextFilesystemPolicy },
): Promise<IsolatedChildWorkspace> {
  const policy = input.filesystemPolicy;
  const childRoot = dirname(policy.projectRoot);
  const cleanup = async () => {
    await sandbox
      .runCommand("sh", ["-lc", `rm -rf ${shellQuote(childRoot)}`], {
        trustedControlPlane: "agent-workspace-isolation",
      })
      .catch(() => undefined);
  };
  await cleanup();
  try {
    await createChildFolders(sandbox, [policy.projectRoot, policy.contextRoot, policy.temporaryRoot]);
    await seedInSandbox(sandbox, input.parentCwd, policy.projectRoot, input.ignore, input.signal);
  } catch (err) {
    await cleanup();
    throw err;
  }
  return {
    cwd: policy.projectRoot,
    chatContextRoot: policy.contextRoot,
    cleanup,
  };
}

async function preparePolicyWorkspaceOnHost(
  input: PrepareIsolatedChildWorkspaceInput & { filesystemPolicy: AgentProjectAndContextFilesystemPolicy },
): Promise<IsolatedChildWorkspace> {
  const policy = input.filesystemPolicy;
  const childRoot = dirname(policy.projectRoot);
  await rm(childRoot, { recursive: true, force: true }).catch(() => undefined);
  try {
    await mkdir(policy.projectRoot, { recursive: true });
    await mkdir(policy.contextRoot, { recursive: true });
    await mkdir(policy.temporaryRoot, { recursive: true });
    await cp(input.parentCwd, policy.projectRoot, { recursive: true });
  } catch (err) {
    await rm(childRoot, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  return {
    cwd: policy.projectRoot,
    chatContextRoot: policy.contextRoot,
    async cleanup() {
      await rm(childRoot, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/** A `run_agent` sub-agent's own context and temp roots beside the shared tree it works in. */
export interface SharedTreeChildRoots {
  chatContextRoot: string;
  /**
   * Project-relative files the child owns (it created them) that changed after
   * its start: shell writes included, which no write tool reports. A file it
   * edited in place keeps its creator's owner and is credited to the parent
   * chat by that chat's own Drive scan. Empty without a child uid. Bounded by
   * `SHARED_TREE_CHANGE_SCAN_LIMIT`; dependency and VCS trees skipped.
   */
  changedFiles(): Promise<string[]>;
  /**
   * Give files the child created back to the parent chat (its uid, the project
   * group, mode kept), so later shell edits of them — by the parent or another
   * sub-agent — are credited to the parent chat by its own owner-filtered scan.
   * Each path is re-verified first: inside the project, no symlink anywhere on
   * the way, a regular file still owned by the child uid. Returns the paths
   * handed back. A no-op without ownership.
   */
  handBack(paths: readonly string[]): Promise<string[]>;
  cleanup(): Promise<void>;
}

/** Who owns what in the shared tree on a runtime that gives each principal its own uid (Vercel). */
export interface SharedTreeChildOwnership {
  childUid: number;
  parentUid: number;
  projectGid: number;
}

/**
 * Root-lane hand-back, one path per argv entry: walk from the project root with
 * O_NOFOLLOW at every step, refuse `..`/absolute/empty components, and change
 * owner only through the opened file's descriptor after `fstat` proves it is a
 * regular file still owned by the child uid; keeps its permission bits but
 * clears setuid/setgid/sticky and world-write. Prints each path it handed back.
 */
export const SHARED_TREE_HAND_BACK_SCRIPT = `
import os, stat, sys
root, child, parent, gid = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
for rel in sys.argv[5:]:
    parts = rel.split("/")
    if rel.startswith("/") or any(part in ("", ".", "..") for part in parts):
        continue
    fds = []
    try:
        dir_fd = root_fd
        for part in parts[:-1]:
            dir_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd)
            fds.append(dir_fd)
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=dir_fd)
        fds.append(fd)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != child:
            continue
        os.fchown(fd, parent, gid)
        # Permission bits only, never world-writable: setuid/setgid/sticky and o+w never
        # come back on a file a sub-agent wrote.
        os.fchmod(fd, stat.S_IMODE(info.st_mode) & 0o775)
        print(rel)
    except OSError:
        continue
    finally:
        for opened in fds:
            os.close(opened)
`;

/** At most this many changed files are reported for one sub-agent run. */
export const SHARED_TREE_CHANGE_SCAN_LIMIT = 500;
const SHARED_TREE_CHANGE_SCAN_SKIPPED = [".git", "node_modules"] as const;
const SHARED_TREE_START_MARKER = "started";

function projectRelative(projectRoot: string, absolute: string): string | null {
  return absolute.startsWith(`${projectRoot}/`) ? absolute.slice(projectRoot.length + 1) : null;
}

export type PrepareSharedTreeChildRoots = (input: {
  sandbox?: SandboxHandle | null;
  filesystemPolicy: AgentProjectAndContextFilesystemPolicy;
  /**
   * Set when the runtime gives the child its own uid (a Vercel VM): only files
   * owned by it are the child's, since sibling chats write the same tree as
   * their own uids. Null (host, DigitalOcean: one uid for every chat) means
   * ownership cannot tell the child's writes apart, so none are claimed by scan.
   */
  ownership: SharedTreeChildOwnership | null;
}) => Promise<SharedTreeChildRoots>;

/**
 * Create the private context and temporary roots of a sub-agent that works in
 * its parent's canonical project tree, and remove only them afterwards. The
 * project root is the parent's and is never created, copied, or removed here.
 */
export const prepareSharedTreeChildRoots: PrepareSharedTreeChildRoots = async ({
  sandbox,
  filesystemPolicy,
  ownership,
}) => {
  const childRoot = dirname(filesystemPolicy.contextRoot);
  if (
    childRoot !== dirname(filesystemPolicy.temporaryRoot) ||
    filesystemPolicy.projectRoot.startsWith(`${childRoot}/`)
  ) {
    throw new Error("shared-tree child roots are invalid");
  }
  const cleanup = sandbox
    ? async () => {
        await sandbox
          .runCommand("sh", ["-lc", `rm -rf ${shellQuote(childRoot)}`], {
            trustedControlPlane: "agent-workspace-isolation",
          })
          .catch(() => undefined);
      }
    : async () => {
        await rm(childRoot, { recursive: true, force: true }).catch(() => undefined);
      };
  const marker = join(childRoot, SHARED_TREE_START_MARKER);
  await cleanup();
  try {
    if (sandbox) {
      await createChildFolders(sandbox, [filesystemPolicy.contextRoot, filesystemPolicy.temporaryRoot]);
    } else {
      await mkdir(filesystemPolicy.contextRoot, { recursive: true, mode: 0o700 });
      await mkdir(filesystemPolicy.temporaryRoot, { recursive: true, mode: 0o700 });
    }
    // The start marker: the tree's own clock decides what changed during the run.
    if (sandbox) {
      const marked = await sandbox.runCommand("sh", ["-lc", `: > ${shellQuote(marker)}`], {
        trustedControlPlane: "agent-workspace-isolation",
      });
      if (marked.exitCode !== 0) throw new Error("failed to mark the sub-agent start");
    } else {
      await writeFile(marker, "");
    }
  } catch (err) {
    await cleanup();
    throw err;
  }
  const projectRoot = filesystemPolicy.projectRoot;
  const childUid = ownership?.childUid;
  const changedFiles =
    sandbox && childUid !== undefined
      ? async () => {
          const prune = SHARED_TREE_CHANGE_SCAN_SKIPPED.map((name) => `-name ${shellQuote(name)}`).join(" -o ");
          const result = await sandbox.runCommand(
            "sh",
            [
              "-lc",
              `find -P ${shellQuote(projectRoot)} -xdev \\( ${prune} \\) -prune -o -type f -uid ${childUid} -newer ${shellQuote(marker)} -print0 | head -z -n ${SHARED_TREE_CHANGE_SCAN_LIMIT}`,
            ],
            { trustedControlPlane: "agent-workspace-isolation" },
          );
          if (result.exitCode !== 0) throw new Error(`sub-agent change scan failed (exit ${result.exitCode})`);
          return result.stdout
            .split("\0")
            .flatMap((path) => projectRelative(projectRoot, path) ?? [])
            .sort();
        }
      : async () => [];
  const handBack = async (paths: readonly string[]): Promise<string[]> => {
    if (!sandbox || !ownership || paths.length === 0) return [];
    const result = await sandbox.runCommand(
      "/usr/bin/python3",
      [
        "-I",
        "-c",
        SHARED_TREE_HAND_BACK_SCRIPT,
        projectRoot,
        String(ownership.childUid),
        String(ownership.parentUid),
        String(ownership.projectGid),
        ...paths.slice(0, SHARED_TREE_CHANGE_SCAN_LIMIT),
      ],
      { trustedControlPlane: "agent-workspace-isolation" },
    );
    if (result.exitCode !== 0) throw new Error(`sub-agent ownership hand-back failed (exit ${result.exitCode})`);
    return result.stdout.split("\n").filter(Boolean);
  };
  return { chatContextRoot: filesystemPolicy.contextRoot, changedFiles, handBack, cleanup };
};

// The microVM /tmp is writable and OUTSIDE the bridged task cwd, so the file
// bridge never mirrors a child copy back to the host (its writes are discarded).
const SANDBOX_TMP_ROOT = "/tmp";

export function isolatedChildWorkspacePath(root: string, occurrenceId: string): string {
  return join(root, `somic-fusion-${occurrenceId.replace(/[^a-zA-Z0-9_-]/g, "")}`);
}

async function prepareInSandbox(
  sandbox: SandboxHandle,
  parentCwd: string,
  childCwd: string,
  ignore: WorkspaceIgnoreRules | undefined,
  signal: AbortSignal | undefined,
): Promise<IsolatedChildWorkspace> {
  const remove = `rm -rf ${shellQuote(childCwd)}`;
  try {
    const fresh = await sandbox.runCommand("sh", ["-lc", `${remove} && mkdir -p ${shellQuote(childCwd)}`], {
      trustedControlPlane: "agent-workspace-isolation",
    });
    if (fresh.exitCode !== 0) {
      if (DISK_FULL.test(fresh.stderr)) throw new Error(SUB_AGENT_DISK_FULL_MESSAGE);
      throw new Error(`failed to create isolated Fusion child workspace: ${fresh.stderr.trim()}`);
    }
    await seedInSandbox(sandbox, parentCwd, childCwd, ignore, signal);
  } catch (err) {
    await sandbox
      .runCommand("sh", ["-lc", remove], { trustedControlPlane: "agent-workspace-isolation" })
      .catch(() => undefined);
    throw err;
  }
  return {
    cwd: childCwd,
    async cleanup() {
      await sandbox
        .runCommand("sh", ["-lc", `rm -rf ${shellQuote(childCwd)}`], {
          trustedControlPlane: "agent-workspace-isolation",
        })
        .catch(() => undefined);
    },
  };
}

async function prepareOnHost(parentCwd: string, childCwd: string): Promise<IsolatedChildWorkspace> {
  await rm(childCwd, { recursive: true, force: true }).catch(() => undefined);
  await cp(parentCwd, childCwd, { recursive: true });
  return {
    cwd: childCwd,
    async cleanup() {
      await rm(childCwd, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/**
 * Free space a child copy must leave on the VM disk. The Vercel chat launcher's
 * start floor, named there; a copy that dips below it would stop every chat on
 * the VM from starting. It applies on any runtime the in-sandbox seed runs on.
 */
const SEED_RESERVE_BYTES = VERCEL_CHAT_MIN_FREE_KIB * 1024;

function diskSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/** The failure cause a parent reads when its child's copy does not fit or the disk fills while it copies. */
function isolatedChildNoSpaceMessage(sizes: { needed: number; free: number } | null, ignoreApplied: boolean): string {
  if (!sizes) {
    return "The project computer's disk filled up while copying the project for an isolated sub-agent, so it did not start.";
  }
  const ignoreHint = ignoreApplied
    ? " Folders listed in `ignore` in somic.runtime.json are not copied, so listing large folders that can be regenerated there makes the copy smaller."
    : "";
  return (
    "The project is too big to copy for an isolated sub-agent, so it did not start." +
    ` The copy needs ${diskSize(sizes.needed)}; the project computer has ${diskSize(sizes.free)} free, and ${diskSize(SEED_RESERVE_BYTES)} of it must stay free for chats.` +
    ignoreHint
  );
}

/**
 * A full disk fails a sub-agent's first folder, before any copy is sized. The
 * Vercel SDK labels every failed `mkdir` EACCES and keeps only the command's
 * stderr, so the errno is read from its words, once, for every backend: GNU
 * `mkdir`'s strerror text, or the ENOSPC code Node and the runner name.
 */
const DISK_FULL = /No space left on device|\bENOSPC\b/;
/** The failure cause a parent reads when the disk is already full as its sub-agent's folders are made. */
const SUB_AGENT_DISK_FULL_MESSAGE = "The project computer's disk is full, so the sub-agent did not start.";

/** Make a sub-agent's empty roots; a full disk reads as a plain cause, not the SDK's EACCES. */
async function createChildFolders(sandbox: SandboxHandle, paths: readonly string[]): Promise<void> {
  try {
    for (const path of paths) await sandbox.mkdir(path);
  } catch (error) {
    if (error instanceof Error && DISK_FULL.test(error.message)) throw new Error(SUB_AGENT_DISK_FULL_MESSAGE);
    throw error;
  }
}

/** A `no_space` seed answer: its sizes when the copy was refused before writing, null when the disk filled mid-copy. */
function seedNoSpace(stdout: string): { sizes: { needed: number; free: number } | null } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const answer = parsed as Record<string, unknown>;
  if (answer.error !== PROJECT_DRIVE_SEED_NO_SPACE) return null;
  const count = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  // Only the refusal before writing carries sizes; an answer without them is a disk that filled mid-copy.
  if (!("needed" in answer) && !("free" in answer)) return { sizes: null };
  const needed = count(answer.needed);
  const free = count(answer.free);
  // Malformed sizes are no answer the script gives: report it raw, not as a full disk.
  return needed !== null && free !== null ? { sizes: { needed, free } } : null;
}

/**
 * One seed at a time per VM in this worker. A Fusion panel and parallel
 * `run_agent` calls start their copies together; each sizing must see the
 * copies already written, or every one passes against the same free space and
 * together they fill the disk. Children still run concurrently once seeded.
 */
const seedTails = new Map<string, Promise<unknown>>();

/**
 * How long one seed's copy may run. A 30 GB, ~1.4M-entry project mirrors Drive
 * to Drive in 36-100 s (`PROJECT_DRIVE_SWITCH_COPY_TIMEOUT_MS`), so 4 minutes
 * bounds a hung seed without cutting a real one short. The VM enforces it with
 * `timeout -k`, as the chat launcher bounds its root-lane steps: on Vercel an
 * ended wait does not stop the command, and a copy left running would keep
 * writing after the cleanup removed its folder, filling the shared disk.
 */
const SEED_TIME_LIMIT_SECONDS = 4 * 60;
const SEED_KILL_AFTER_SECONDS = 1;
/**
 * `timeout`'s exit when it stopped the copy: 124 after SIGTERM, 128 + 9 when it
 * had to SIGKILL. A walker something else SIGKILLs (only an OOM kill would; it
 * holds one 1 MiB chunk) also exits 137 and reads as the same cause.
 */
const SEED_TIMED_OUT_EXITS: readonly number[] = [124, 137];
/**
 * How long the worker waits for a seed: the VM limit and its kill plus 15 s for
 * the round trip (the ignored-usage walk's margin), so the copy has stopped
 * before its folder is removed; under Bun's 300 s fetch timeout, which a
 * blocking Vercel command cannot outlive.
 */
const SEED_WAIT_MS = (SEED_TIME_LIMIT_SECONDS + SEED_KILL_AFTER_SECONDS + 15) * 1000;

function oneSeedAtATime<T>(vm: string, seed: () => Promise<T>): Promise<T> {
  const run = (seedTails.get(vm) ?? Promise.resolve()).then(seed, seed);
  const tail = run.catch(() => undefined);
  seedTails.set(vm, tail);
  void tail.then(() => {
    if (seedTails.get(vm) === tail) seedTails.delete(vm);
  });
  return run;
}

/**
 * Copy the parent tree (dotfiles included) into a fresh `dst` as real,
 * independent files — never hardlinks, which would let the child clobber shared
 * inodes. This runs on the root lane over the shared project tree, which every
 * chat of the project can write, so it uses the no-follow Drive walker: `cp -a`
 * would follow a directory a chat swaps for a link mid-copy and hand another
 * chat's provider auth to this child.
 *
 * The project Drive (1 TiB) is far larger than the VM disk the copy lands on
 * (32 GiB, shared by every chat on the VM), so the walker leaves out what the
 * project VM turn's `ignore` keeps out of Files and refuses a copy that would
 * not leave the chat floor free, before writing anything. Seeds on one VM run
 * one at a time in this worker; a copy another worker or process writes at the
 * same moment can still fill the disk, which reads as "filled up while copying".
 */
async function seedInSandbox(
  sandbox: SandboxHandle,
  parentCwd: string,
  dst: string,
  ignore: WorkspaceIgnoreRules | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  const result = await oneSeedAtATime(sandbox.name, () => {
    // A child stopped while it waited for its turn never starts a copy.
    if (signal?.aborted) throw new Error("isolated Fusion child was stopped before its copy started");
    return sandbox.runCommand(
      "/usr/bin/timeout",
      [
        "-k",
        String(SEED_KILL_AFTER_SECONDS),
        String(SEED_TIME_LIMIT_SECONDS),
        "/usr/bin/python3",
        "-I",
        "-c",
        PROJECT_DRIVE_OPS_SCRIPT,
        parentCwd,
        "seed",
        dst,
        String(SEED_RESERVE_BYTES),
        ...workspaceIgnoreScannerArgs(ignore ?? NO_WORKSPACE_IGNORE_RULES),
      ],
      { trustedControlPlane: "agent-workspace-isolation", timeoutMs: SEED_WAIT_MS },
    );
  }).catch((error: unknown) => {
    if (error instanceof Error && error.name === "TimeoutError") throw seedTimedOut();
    throw error;
  });
  if (SEED_TIMED_OUT_EXITS.includes(result.exitCode)) throw seedTimedOut();
  if (result.exitCode !== 0) {
    const noSpace = result.exitCode === PROJECT_DRIVE_OPS_ERROR_EXIT ? seedNoSpace(result.stdout) : null;
    if (noSpace) throw new Error(isolatedChildNoSpaceMessage(noSpace.sizes, ignore !== undefined));
    const detail = `${result.stdout} ${result.stderr}`.trim();
    throw new Error(`failed to seed isolated Fusion child workspace (exit ${result.exitCode}): ${detail}`);
  }
}

function seedTimedOut(): Error {
  return new Error(
    `failed to seed isolated Fusion child workspace: the copy took longer than ${SEED_TIME_LIMIT_SECONDS / 60} minutes`,
  );
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
