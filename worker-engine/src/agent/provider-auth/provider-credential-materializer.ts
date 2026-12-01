import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, type FileHandle, lstat, mkdir, open, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { withAgentFilesystemAuthReadRoots } from "@/agent/agent-filesystem-policy-builder.ts";
import { writeFileExclusiveAt } from "@/agent/directory-fd.ts";
import {
  CLAUDE_CONFIG_DIR_ENV,
  CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV,
  PROVIDER_AUTH_HOME_ENV,
} from "@/agent/providers/provider.ts";
import {
  CODEX_AGENTS_DIR,
  CODEX_SESSIONS_DIR,
  ensureProviderStateDirectories,
  providerStatePathsForPolicy,
} from "@/agent/providers/provider-state-paths.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import {
  PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES,
  type ProviderSubscriptionCredentialBundle,
  parseCodexAuthJson,
  readCodexAuthJsonFile,
} from "@/integrations/provider-subscription-crypto.ts";
import { type AgentFilesystemPolicy, agentFilesystemPolicyWorkingRoot } from "@/runtime/agent-filesystem-policy.ts";
import { PROVIDER_OUTPUT_DIRECTORY, PROVIDER_STATE_DIRECTORY } from "@/runtime/runner-filesystem-policy.ts";
import {
  isRunnerRuntimeProvider,
  RUNTIME_PROVIDER_AUTH_ROOT,
  type RuntimeBackendKind,
} from "@/runtime/runtime-wire.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import { createLogger } from "@/shared/logger.ts";
import { knownSecretForms } from "@/shared/redact-known-secret-forms.ts";
import { CODEX_ACCOUNT_OPERATION_LOCK_TTL_MS } from "./codex-account-lock.ts";
import { ProviderSubscriptionTurnError } from "./errors.ts";
import {
  assertHostDirectoryPathsPinned,
  closeHostDirectories,
  createOwnedHostChild,
  openOwnedHostChild,
  openOwnedHostRoot,
  type PinnedHostDirectory,
  removeOwnedHostChild,
} from "./host-auth-directory.ts";
import type { ProviderAuthMaterializationMarker } from "./materialization-marker.ts";
import { PROVIDER_DIRECT_EGRESS_DOMAINS } from "./provider-network-policy.ts";
import { SCRUB_PROVIDER_TRANSCRIPTS_SCRIPT } from "./provider-transcript-scrub.ts";

const log = createLogger("provider-credential-materializer");
const HOST_AUTH_ROOT = join(tmpdir(), "awesomic-provider-auth");
const REMOTE_AUTH_ROOT = RUNTIME_PROVIDER_AUTH_ROOT;
const HOST_CLAUDE_STATE_ROOT = join(tmpdir(), "awesomic-provider-claude-state");
const REMOTE_CLAUDE_STATE_ROOT = "/tmp/awesomic-provider-claude-state";
const CODEX_AUTH_FILE = "auth.json";
const CLAUDE_SETUP_TOKEN_FILE = "claude-setup-token";
const AUTH_SCOPE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MATERIALIZATION_OPERATION_TIMEOUT_MS = 30_000;
/**
 * Held for the whole turn, but an exclusive runtime lease (every Vercel turn, a
 * DigitalOcean turn holding its runtime turn lock) replaces it at any age. Only a
 * DigitalOcean turn without that lock waits for the TTL, the same crash bound as
 * an operation lock without takeover.
 */
const REMOTE_AUTH_LOCK_TTL_MS = CODEX_ACCOUNT_OPERATION_LOCK_TTL_MS;
const TRUSTED_CONTROL_PLANE_COMMAND = { trustedControlPlane: "provider-credential-materializer" as const };
const VERCEL_PROVIDER_AUTH_RUNTIME_DESTRUCTION_REQUIRED =
  "Vercel provider credentials require permanent runtime destruction";

export interface ProviderAuthAdapterInput {
  source: "user_subscription";
  provider: "claude" | "codex";
  providerEnv: Record<string, string>;
  redactionValues: readonly string[];
  scriptedCredentialSha256?: string;
  refreshRedactionValues?: () => Promise<void>;
}

export interface ProviderCredentialLease {
  authHome: string;
  authReadRoot?: string;
  writableStateRoot?: string | null;
  adapterInput: ProviderAuthAdapterInput;
  readCodexRefresh(deadlineAt?: number): Promise<unknown | null>;
  /**
   * Remove every known form of the credential from the provider transcripts the
   * chat keeps (`provider-transcript-scrub.ts`). Runs once the turn's processes
   * are gone and before its files sync; a rejection means a transcript may still
   * hold the credential.
   */
  scrubProviderTranscripts(deadlineAt?: number): Promise<void>;
  /** Release exact host/DO roots. Vercel rejects while credential-bearing runtime authority may remain. */
  release(deadlineAt?: number): Promise<void>;
  /** Logical Vercel release after the runtime owner accepts the opaque empty-generation receipt. */
  releaseAfterProcessGenerationEmpty(deadlineAt?: number): Promise<void>;
  /** Logical Vercel release after the lifecycle owner proves permanent runtime destruction. */
  releaseAfterRuntimeDestroyed(deadlineAt?: number): Promise<void>;
}

export const ACQUIRE_REMOTE_AUTH_LOCK_SCRIPT = `
import { constants } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { dirname } from "node:path";
const [lockPath, expiresRaw, scopeId, ownerToken, exclusiveRuntimeLeaseRaw] = process.argv.slice(1);
const expiresAt = Number(expiresRaw);
const exclusiveRuntimeLease = exclusiveRuntimeLeaseRaw === "1";
if (!lockPath || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || !scopeId || !ownerToken) process.exit(2);
// One lock per session, beside its auth home; the root stays traversable for chat uids.
await mkdir(dirname(lockPath), { recursive: true, mode: 0o711 });
const parent = await lstat(dirname(lockPath));
if (!parent.isDirectory() || parent.isSymbolicLink()) process.exit(3);
try {
  await mkdir(lockPath, { mode: 0o700 });
} catch (error) {
  if (error?.code !== "EEXIST") throw error;
  const metadata = await lstat(lockPath);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) process.exit(3);
  const owner = await open(lockPath + "/owner.json", constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let stale = false;
  try {
    const ownerMetadata = await owner.stat();
    if (!ownerMetadata.isFile() || ownerMetadata.size < 1 || ownerMetadata.size > 1024) process.exit(3);
    const bytes = Buffer.alloc(ownerMetadata.size);
    const result = await owner.read(bytes, 0, ownerMetadata.size, 0);
    if (result.bytesRead !== ownerMetadata.size) process.exit(3);
    const parsed = JSON.parse(bytes.toString("utf8"));
    // The Vercel SDK re-sends a command whose answer it lost: this call's own
    // token means an earlier run of this same acquire already holds the lock.
    if (parsed.owner_token === ownerToken && parsed.scope_id === scopeId) process.exit(0);
    stale = Number.isSafeInteger(parsed.expires_at) && parsed.expires_at <= Date.now();
  } finally {
    await owner.close();
  }
  if (!stale && !exclusiveRuntimeLease) process.exit(5);
  await rm(lockPath, { recursive: true, force: true });
  await mkdir(lockPath, { mode: 0o700 });
}
const owner = await open(lockPath + "/owner.json", constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
try {
  await owner.writeFile(JSON.stringify({ scope_id: scopeId, owner_token: ownerToken, expires_at: expiresAt }));
  await owner.sync();
} finally {
  await owner.close();
}
`;

export const RELEASE_REMOTE_AUTH_LOCK_SCRIPT = `
import { constants } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
const [lockPath, ownerToken] = process.argv.slice(1);
if (!lockPath || !ownerToken) process.exit(2);
// No lock is a released one: the Vercel SDK re-sends a command whose answer it
// lost, and the first run of this release already removed it.
const metadata = await lstat(lockPath).catch((error) => {
  if (error?.code === "ENOENT") process.exit(0);
  throw error;
});
if (!metadata.isDirectory() || metadata.isSymbolicLink()) process.exit(3);
const owner = await open(lockPath + "/owner.json", constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
try {
  const ownerMetadata = await owner.stat();
  if (!ownerMetadata.isFile() || ownerMetadata.size < 1 || ownerMetadata.size > 1024) process.exit(3);
  const bytes = Buffer.alloc(ownerMetadata.size);
  const result = await owner.read(bytes, 0, ownerMetadata.size, 0);
  if (result.bytesRead !== ownerMetadata.size) process.exit(3);
  const parsed = JSON.parse(bytes.toString("utf8"));
  if (parsed.owner_token !== ownerToken) process.exit(6);
} finally {
  await owner.close();
}
await rm(lockPath, { recursive: true, force: true });
`;

/**
 * The state root must already belong to this (root) process: on a shared VM it
 * lives in world-writable /tmp and preparation creates it root-owned 0711, so a
 * chat-made root fails closed and its mode is never rewritten. Below it, each
 * directory is opened without following links and fixed through that handle,
 * because the session directory belongs to its chat.
 */
export const ENSURE_REMOTE_CLAUDE_STATE_SCRIPT = `
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
const [stateHome, stateRoot] = process.argv.slice(1);
const resolvedRoot = resolve(stateRoot || "");
const resolvedHome = resolve(stateHome || "");
const resolvedConfig = resolve(join(resolvedHome, ".claude"));
if (!stateHome || !stateRoot || !resolvedHome.startsWith(resolvedRoot + sep) || !resolvedConfig.startsWith(resolvedHome + sep)) process.exit(2);
await mkdir(resolvedRoot, { recursive: true, mode: 0o700 });
const rootMetadata = await lstat(resolvedRoot);
if (
  !rootMetadata.isDirectory() ||
  rootMetadata.isSymbolicLink() ||
  rootMetadata.uid !== process.getuid() ||
  (rootMetadata.mode & 0o022) !== 0
) process.exit(3);
const ensurePrivateDirectory = async (path) => {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await directory.chmod(0o700);
  } finally {
    await directory.close();
  }
};
await ensurePrivateDirectory(resolvedHome);
await ensurePrivateDirectory(resolvedConfig);
`;

/**
 * Moves a crashed turn's provider state aside inside a chat's temp root on a
 * VM. The agent can write in that root, so `provider-state` is opened once with
 * O_NOFOLLOW and the rename goes through that descriptor: a planted or swapped
 * link is refused, never followed. Nothing is created or deleted here; release
 * removes `provider-state`, stale copies included.
 */
export const RESET_REMOTE_PROVIDER_STATE_SCRIPT = `
import { constants } from "node:fs";
import { lstat, open, rename } from "node:fs/promises";
import { resolve, sep } from "node:path";
const [stateRoot, provider, staleName] = process.argv.slice(1);
const staleSuffix = (staleName || "").slice((provider || "").length + ".stale-".length);
if (!stateRoot || !staleName || !["codex", "claude"].includes(provider) || !staleName.startsWith(provider + ".stale-") || !/^[0-9a-f-]{36}$/.test(staleSuffix)) process.exit(2);
let directory;
try {
  directory = await open(resolve(stateRoot) + sep + "${PROVIDER_STATE_DIRECTORY}", constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
} catch (error) {
  process.exit(error?.code === "ENOENT" ? 0 : 3);
}
try {
  const pinned = "/proc/self/fd/" + directory.fd;
  const present = await lstat(pinned + "/" + provider).then(
    () => true,
    (error) => {
      if (error?.code === "ENOENT") return false;
      throw error;
    },
  );
  if (present) await rename(pinned + "/" + provider, pinned + "/" + staleName);
} finally {
  await directory.close();
}
`;

export const REMOVE_OWNED_REMOTE_AUTH_SCRIPT = `
import { lstat, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
const [authHome, authRoot] = process.argv.slice(1);
const resolvedRoot = resolve(authRoot || "");
const resolvedHome = resolve(authHome || "");
if (!authHome || !authRoot || !resolvedHome.startsWith(resolvedRoot + sep)) process.exit(2);
try {
  const metadata = await lstat(resolvedHome);
  if (metadata.isSymbolicLink()) process.exit(3);
} catch (error) {
  if (error?.code === "ENOENT") process.exit(0);
  throw error;
}
await rm(resolvedHome, { recursive: true, force: true });
try {
  await lstat(resolvedHome);
  process.exit(4);
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}
`;

function credentialRedactionValues(credential: ProviderSubscriptionCredentialBundle): string[] {
  const values =
    credential.provider === "claude"
      ? [credential.setup_token]
      : [
          credential.auth_json.tokens.id_token,
          credential.auth_json.tokens.access_token,
          credential.auth_json.tokens.refresh_token,
          credential.auth_json.tokens.account_id,
        ];
  return [...new Set(values.filter((value): value is string => typeof value === "string" && value.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
}

function assertContained(root: string, path: string): void {
  const resolvedRoot = resolve(root);
  const resolvedPath = resolve(path);
  if (!resolvedPath.startsWith(`${resolvedRoot}${sep}`)) throw new Error("Provider auth path escaped its root");
}

/**
 * The chat's provider-state directory, opened once and reached only through
 * that descriptor from here on: the agent can write in the chat's temp root,
 * so a name it swaps for a link later never redirects the worker. A turn whose
 * worker died before release leaves its state behind; that is moved aside, not
 * deleted, and this turn's release removes `provider-state` with it. A chat
 * materializes one turn at a time.
 */
async function pinHostProviderState(
  stateRoot: string,
  providerStateRoot: string,
  beforeReset?: () => Promise<void>,
): Promise<{ path: string; close(): Promise<void> }> {
  const parent = dirname(providerStateRoot);
  assertContained(stateRoot, parent);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  let handle: FileHandle;
  try {
    handle = await open(parent, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    throw new Error("Provider state directory is unsafe", { cause: error });
  }
  try {
    await beforeReset?.();
    const pinnedParent = `/proc/self/fd/${handle.fd}`;
    const name = basename(providerStateRoot);
    const path = join(pinnedParent, name);
    const leftover = await lstat(path).then(
      () => true,
      (error: unknown) => {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
        throw error;
      },
    );
    if (leftover) await rename(path, join(pinnedParent, `${name}.stale-${randomUUID()}`));
    await mkdir(path, { mode: 0o700 });
    const leaf = await open(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    await leaf.chmod(0o700).catch(async (error: unknown) => {
      await leaf.close();
      throw error;
    });
    return {
      path: `/proc/self/fd/${leaf.fd}`,
      close: async () => {
        await leaf.close();
        await handle.close();
      },
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function removeExactHostDirectory(root: string, path: string): Promise<void> {
  assertContained(root, path);
  try {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink()) {
      await rm(path, { force: true });
      throw new Error("Provider auth directory was replaced by a symlink");
    }
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  await rm(path, { recursive: true, force: true });
  if (
    await stat(path).then(
      () => true,
      () => false,
    )
  )
    throw new Error("Provider auth directory removal was not confirmed");
}

export function createProviderCredentialMaterializer(
  deps: {
    /** Test seam: runs with this turn's auth home once its root is checked, before the home is made. */
    onHostRoot?: (path: string) => void;
    /** Test seam: runs after the provider-state directory is pinned, before it is reset. */
    onProviderStatePinned?: () => Promise<void>;
    operationTimeoutMs?: number;
    hostAuthRoot?: string;
    remoteAuthRoot?: string;
    /** Test override for the per-session lock path. */
    remoteAuthLock?: string;
    hostClaudeStateRoot?: string;
    remoteClaudeStateRoot?: string;
  } = {},
) {
  const operationTimeoutMs = Math.max(1, deps.operationTimeoutMs ?? MATERIALIZATION_OPERATION_TIMEOUT_MS);
  const hostAuthRoot = deps.hostAuthRoot ?? HOST_AUTH_ROOT;
  const remoteAuthRoot = deps.remoteAuthRoot ?? REMOTE_AUTH_ROOT;
  const hostClaudeStateRoot = deps.hostClaudeStateRoot ?? HOST_CLAUDE_STATE_ROOT;
  const remoteClaudeStateRoot = deps.remoteClaudeStateRoot ?? REMOTE_CLAUDE_STATE_ROOT;
  const deadline = (deadlineAt?: number) =>
    Math.min(deadlineAt ?? Number.POSITIVE_INFINITY, Date.now() + operationTimeoutMs);

  async function withinDeadline<T>(promise: Promise<T>, deadlineAt: number): Promise<T> {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) throw new Error("Provider credential operation deadline exceeded");
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Provider credential operation deadline exceeded")), remainingMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function materialize(input: {
    provider: "claude" | "codex";
    scopeId: string;
    runtimeKind: RuntimeBackendKind;
    cwd: string;
    sandbox: SandboxHandle | null;
    credential: ProviderSubscriptionCredentialBundle;
    /** The turn's filesystem authority: its temporary root and the chat's own provider state. */
    filesystemPolicy?: AgentFilesystemPolicy;
    exclusiveRuntimeLease?: boolean;
    marker: ProviderAuthMaterializationMarker;
  }): Promise<ProviderCredentialLease> {
    if (input.provider !== input.credential.provider) throw new Error("Provider credential mismatch");
    const remote = input.runtimeKind !== "host";
    if ((remote && !input.sandbox) || (!remote && input.sandbox)) {
      throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed);
    }
    if (
      input.marker.provider !== input.provider ||
      input.marker.runtimeKind !== input.runtimeKind ||
      !AUTH_SCOPE_PATTERN.test(input.scopeId)
    ) {
      throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed);
    }

    const remoteScope = remote ? join(remoteAuthRoot, input.scopeId) : null;
    const remoteHome = remoteScope ? join(remoteScope, input.marker.generation) : null;
    const authHome = remoteHome ?? join(hostAuthRoot, input.marker.generation);
    const writableStateRoot = input.filesystemPolicy ? resolve(input.filesystemPolicy.temporaryRoot) : null;
    // The chat's provider state outlives the turn so the next one resumes it.
    const chatState = input.filesystemPolicy ? providerStatePathsForPolicy(input.filesystemPolicy) : null;
    const providerWritableStateRoot = writableStateRoot
      ? join(writableStateRoot, PROVIDER_STATE_DIRECTORY, input.provider)
      : null;
    const claudeStateHome =
      input.provider === "claude"
        ? (providerWritableStateRoot ?? join(remote ? remoteClaudeStateRoot : hostClaudeStateRoot, input.scopeId))
        : null;
    // Only the credential is per turn. Claude keeps no login in its config dir
    // (the token rides the environment), so its transcripts stay in the chat's
    // own state; without a filesystem authority there is none, and the private
    // per-session state keeps them.
    const claudeConfigDir =
      input.provider === "claude" ? (chatState?.claudeConfigDir ?? join(claudeStateHome as string, ".claude")) : null;
    const codexWorkingHome = input.provider === "codex" ? (providerWritableStateRoot ?? authHome) : null;
    // Codex keeps its login in its home, so the per-turn home links `sessions/`
    // and the `agents/` specialist roles to the chat's (`codex/personal-sessions.ts`).
    const chatCodexSessions =
      input.provider === "codex" && chatState ? join(chatState.codexHome, CODEX_SESSIONS_DIR) : null;
    const transcriptRoot = chatState ? (input.provider === "claude" ? claudeConfigDir : chatCodexSessions) : null;
    const authPath = join(authHome, CODEX_AUTH_FILE);
    const codexWorkingAuthPath = codexWorkingHome ? join(codexWorkingHome, CODEX_AUTH_FILE) : null;
    const claudeTokenPath = join(authHome, CLAUDE_SETUP_TOKEN_FILE);
    const activeRedactionValues = credentialRedactionValues(input.credential);
    // Per-session lock: chats sharing one VM never wait on each other's login.
    const remoteAuthLock = deps.remoteAuthLock ?? join(remoteAuthRoot, `${input.scopeId}.lock`);
    const remoteLockOwnerToken = randomUUID();
    let remoteLockOwned = false;
    let egressLease: { restore(): Promise<void> } | null = null;
    let released = false;
    let credentialRootWritten = false;
    // Release removes the host auth home only once this turn made it: a name
    // that already existed belongs to whoever made it first.
    let hostAuthHomeCreated = false;
    let refreshInFlight: Promise<unknown | null> | null = null;

    function rememberCredentialValues(credential: ProviderSubscriptionCredentialBundle): void {
      for (const value of credentialRedactionValues(credential)) {
        if (!activeRedactionValues.includes(value)) activeRedactionValues.push(value);
      }
      activeRedactionValues.sort((a, b) => b.length - a.length);
    }

    async function readCodexRefresh(deadlineAt?: number): Promise<unknown | null> {
      if (input.provider !== "codex") return null;
      const operationDeadline = deadline(deadlineAt);
      let authJson: unknown;
      if (remoteHome && input.sandbox) {
        if (!codexWorkingAuthPath)
          throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed);
        const bytes = providerWritableStateRoot
          ? await withinDeadline(input.sandbox.readFile(codexWorkingAuthPath), operationDeadline)
          : input.sandbox.readPrivateFile
            ? await withinDeadline(
                input.sandbox.readPrivateFile(authPath, remoteAuthRoot, PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES),
                operationDeadline,
              )
            : null;
        if (!bytes || bytes.byteLength < 1 || bytes.byteLength > PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES) {
          throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed);
        }
        authJson = parseCodexAuthJson(JSON.parse(bytes.toString("utf8")) as unknown);
      } else {
        authJson = await withinDeadline(readCodexAuthJsonFile(codexWorkingAuthPath ?? authPath), operationDeadline);
      }
      rememberCredentialValues({ bundle_version: 1, provider: "codex", auth_json: parseCodexAuthJson(authJson) });
      return authJson;
    }

    async function refreshRedactionValues(): Promise<void> {
      refreshInFlight ??= readCodexRefresh();
      try {
        await refreshInFlight;
      } finally {
        refreshInFlight = null;
      }
    }

    async function scrubProviderTranscripts(deadlineAt?: number): Promise<void> {
      if (!transcriptRoot || !input.filesystemPolicy) return;
      const operationDeadline = deadline(deadlineAt);
      // A rotated Codex login is in the transcript too; an unreadable refresh keeps the values already known.
      if (input.provider === "codex") await refreshRedactionValues().catch(() => undefined);
      const forms = knownSecretForms(activeRedactionValues);
      if (forms.length === 0) return;
      const payload = Buffer.from(JSON.stringify(forms), "utf8");
      if (input.runtimeKind === "host") {
        const formsPath = join(authHome, `transcript-scrub-${randomUUID()}.json`);
        await writeFile(formsPath, payload, { mode: 0o600, flag: "wx" });
        try {
          const child = Bun.spawn(
            [process.execPath, "-e", SCRUB_PROVIDER_TRANSCRIPTS_SCRIPT, transcriptRoot, formsPath],
            {
              env: { PATH: process.env.PATH ?? "" },
              stdout: "ignore",
              stderr: "ignore",
            },
          );
          const exitCode = await withinDeadline(child.exited, operationDeadline).catch((error) => {
            child.kill("SIGKILL");
            throw error;
          });
          if (exitCode !== 0) throw new Error("Provider transcript scrub failed");
        } finally {
          await rm(formsPath, { force: true });
        }
        return;
      }
      // Remote: the chat itself scrubs its own state; the forms reach it through a private file, never argv.
      if (!input.sandbox?.writePrivateFile || !providerWritableStateRoot) {
        throw new Error("Runtime private-file support is unavailable");
      }
      const formsPath = join(providerWritableStateRoot, `.transcript-scrub-${randomUUID()}.json`);
      // The turn's own command already prepared the chat; preparing again would refuse a
      // nearly full disk and wait on the VM-wide lock, failing the sync for no credential reason.
      const spawn =
        input.sandbox.runPreparedChatCommandDetached?.bind(input.sandbox) ??
        input.sandbox.runCommandDetached.bind(input.sandbox);
      // The runner admits a policy-bearing command only at the policy's working root, and only
      // with this login's home among its auth roots while the login is live: the provider launch's policy.
      const chatCommand = {
        cwd: agentFilesystemPolicyWorkingRoot(input.filesystemPolicy),
        filesystemPolicy: withAgentFilesystemAuthReadRoots(input.filesystemPolicy, [authHome]),
      };
      try {
        await withinDeadline(input.sandbox.writePrivateFile(formsPath, payload), operationDeadline);
        const scrub = await withinDeadline(
          spawn("bun", ["-e", SCRUB_PROVIDER_TRANSCRIPTS_SCRIPT, transcriptRoot, formsPath], chatCommand),
          operationDeadline,
        );
        const { exitCode } = await withinDeadline(scrub.wait(), operationDeadline).catch(async (error) => {
          await scrub.kill("SIGKILL").catch(() => undefined);
          throw error;
        });
        if (exitCode !== 0) throw new Error("Provider transcript scrub failed");
      } finally {
        // The forms never stay for the rest of the turn, whether the scrub ran,
        // failed or never launched (release removes provider-state too).
        await withinDeadline(
          spawn("rm", ["-f", "--", formsPath], chatCommand).then((removal) => removal.wait()),
          deadline(),
        ).catch(() => undefined);
      }
    }

    /**
     * True once `home` is removed and read back. A Vercel chat owns its session
     * auth directory, so the backend stops the chat (once a credential was
     * written) and deletes as the chat; root never walks a tree the chat can
     * still change.
     */
    async function removeRemoteAuthHome(home: string, operationDeadline: number): Promise<boolean> {
      const sandbox = input.sandbox as SandboxHandle;
      const timeoutMs = Math.max(1, operationDeadline - Date.now());
      if (input.runtimeKind === "vercel") {
        if (!sandbox.removePrivateAuthHome) throw new Error("Runtime private-file support is unavailable");
        await sandbox.removePrivateAuthHome(home, remoteAuthRoot, { stopOwner: credentialRootWritten, timeoutMs });
        return true;
      }
      const removed = await sandbox.runCommand("bun", ["-e", REMOVE_OWNED_REMOTE_AUTH_SCRIPT, home, remoteAuthRoot], {
        cwd: ".",
        timeoutMs,
        ...TRUSTED_CONTROL_PLANE_COMMAND,
      });
      return removed.exitCode === 0;
    }

    async function releaseWithAuthority(
      deadlineAt: number | undefined,
      authority: "ordinary" | "process_generation_empty" | "runtime_destroyed",
    ): Promise<void> {
      if (released) return;
      const operationDeadline = deadline(deadlineAt);
      const errors: unknown[] = [];
      // Every file of the login outside its auth home is in provider-state (the turn's
      // Codex home and Claude HOME, the scrub's forms file, stale copies of a crashed
      // turn). Provider-output holds the CLI's raw stdout/stderr, which can print the
      // login; its own cleanup is best effort, and nothing reads it once the turn's
      // processes are gone (the next command recreates it). The session root around
      // them is the chat's: it outlives the turn, and on a runner the trusted command's
      // user may empty it but not unlink it.
      const releasedStateRoots = writableStateRoot
        ? [join(writableStateRoot, PROVIDER_STATE_DIRECTORY), join(writableStateRoot, PROVIDER_OUTPUT_DIRECTORY)]
        : [];
      if (input.runtimeKind === "host") {
        if (hostAuthHomeCreated) {
          await withinDeadline(removeExactHostDirectory(hostAuthRoot, authHome), operationDeadline).catch((error) =>
            errors.push(error),
          );
        }
        for (const stateRoot of releasedStateRoots) {
          await withinDeadline(removeExactHostDirectory(dirname(stateRoot), stateRoot), operationDeadline).catch(
            (error) => errors.push(error),
          );
        }
      } else if (
        input.sandbox &&
        remoteHome &&
        (isRunnerRuntimeProvider(input.runtimeKind) ||
          (input.runtimeKind === "vercel" && (authority === "process_generation_empty" || !credentialRootWritten)))
      ) {
        // On Vercel the VM outlives the turn (and is shared by a project's chats), so
        // an attested-empty generation removes this session's auth and reads it back.
        const removed = await withinDeadline(
          removeRemoteAuthHome(remoteHome, operationDeadline),
          operationDeadline,
        ).catch((error) => {
          errors.push(error);
          return true;
        });
        if (!removed) errors.push(new Error("Remote provider auth release failed"));
        if (releasedStateRoots.length > 0) {
          const stateRemoved = await withinDeadline(
            input.sandbox.runCommand("rm", ["-rf", "--", ...releasedStateRoots], {
              cwd: ".",
              timeoutMs: Math.max(1, operationDeadline - Date.now()),
              ...TRUSTED_CONTROL_PLANE_COMMAND,
            }),
            operationDeadline,
          ).catch((error) => {
            errors.push(error);
            return null;
          });
          if (stateRemoved && stateRemoved.exitCode !== 0)
            errors.push(new Error(`Remote provider state release failed (exit ${stateRemoved.exitCode})`));
        }
        if (remoteLockOwned) {
          const lockReleased = await withinDeadline(
            input.sandbox.runCommand(
              "bun",
              ["-e", RELEASE_REMOTE_AUTH_LOCK_SCRIPT, remoteAuthLock, remoteLockOwnerToken],
              {
                cwd: ".",
                timeoutMs: Math.max(1, operationDeadline - Date.now()),
                ...TRUSTED_CONTROL_PLANE_COMMAND,
              },
            ),
            operationDeadline,
          ).catch((error) => {
            errors.push(error);
            return null;
          });
          if (lockReleased && lockReleased.exitCode !== 0)
            errors.push(new Error("Remote provider auth lock release failed"));
          remoteLockOwned = false;
        }
      }
      if (egressLease) {
        await withinDeadline(egressLease.restore(), operationDeadline).catch((error) => errors.push(error));
        egressLease = null;
      }
      if (input.runtimeKind === "vercel" && credentialRootWritten && authority === "ordinary") {
        errors.push(new Error(VERCEL_PROVIDER_AUTH_RUNTIME_DESTRUCTION_REQUIRED));
      }
      released = errors.length === 0;
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "Provider credential release failed");
    }

    const release = (deadlineAt?: number): Promise<void> => releaseWithAuthority(deadlineAt, "ordinary");
    const releaseAfterProcessGenerationEmpty = (deadlineAt?: number): Promise<void> =>
      releaseWithAuthority(deadlineAt, "process_generation_empty");
    const releaseAfterRuntimeDestroyed = (deadlineAt?: number): Promise<void> =>
      releaseWithAuthority(deadlineAt, "runtime_destroyed");

    try {
      egressLease =
        (await input.sandbox?.allowProviderEgress?.(PROVIDER_DIRECT_EGRESS_DOMAINS[input.provider])) ?? null;
      if (remote && input.sandbox) {
        if (!remoteScope || !input.sandbox.writePrivateAuthFile)
          throw new Error("Runtime private-file support is unavailable");
        if (isRunnerRuntimeProvider(input.runtimeKind) || input.runtimeKind === "vercel") {
          const lock = await input.sandbox.runCommand(
            "bun",
            [
              "-e",
              ACQUIRE_REMOTE_AUTH_LOCK_SCRIPT,
              remoteAuthLock,
              String(Date.now() + REMOTE_AUTH_LOCK_TTL_MS),
              input.scopeId,
              remoteLockOwnerToken,
              input.exclusiveRuntimeLease ? "1" : "0",
            ],
            { cwd: ".", timeoutMs: operationTimeoutMs, ...TRUSTED_CONTROL_PLANE_COMMAND },
          );
          if (lock.exitCode === 5) throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.AccountInUse);
          if (lock.exitCode !== 0) throw new Error("Runtime provider-auth lock failed");
          remoteLockOwned = true;
        }
        if (writableStateRoot && providerWritableStateRoot) {
          // A turn whose worker died before release left its provider state in
          // the chat's temp root on the VM, where the exclusive write below
          // would fail. It is moved aside through a pinned directory, as on host.
          const reset = await input.sandbox.runCommand(
            "bun",
            [
              "-e",
              RESET_REMOTE_PROVIDER_STATE_SCRIPT,
              writableStateRoot,
              input.provider,
              `${input.provider}.stale-${randomUUID()}`,
            ],
            { cwd: ".", timeoutMs: operationTimeoutMs, ...TRUSTED_CONTROL_PLANE_COMMAND },
          );
          if (reset.exitCode !== 0) throw new Error("Remote provider state reset failed");
          await input.sandbox.mkdir(providerWritableStateRoot, true);
        } else if (claudeStateHome) {
          const stateDirectory = await input.sandbox.runCommand(
            "bun",
            ["-e", ENSURE_REMOTE_CLAUDE_STATE_SCRIPT, claudeStateHome, remoteClaudeStateRoot],
            { cwd: ".", timeoutMs: operationTimeoutMs, ...TRUSTED_CONTROL_PLANE_COMMAND },
          );
          if (stateDirectory.exitCode !== 0) throw new Error("Runtime Claude session state setup failed");
        }
        if (input.provider === "codex") {
          if (input.credential.provider !== "codex") throw new Error("Provider credential mismatch");
          await input.sandbox.writePrivateAuthFile(
            authPath,
            remoteAuthRoot,
            Buffer.from(JSON.stringify(input.credential.auth_json), "utf8"),
            0o600,
          );
          credentialRootWritten = true;
          if (codexWorkingAuthPath && codexWorkingAuthPath !== authPath) {
            await input.sandbox.mkdir(codexWorkingHome as string, true);
            await input.sandbox.writeFile(
              codexWorkingAuthPath,
              Buffer.from(JSON.stringify(input.credential.auth_json), "utf8"),
              0o600,
            );
          }
        } else {
          if (input.credential.provider !== "claude") throw new Error("Provider credential mismatch");
          await input.sandbox.writePrivateAuthFile(
            claudeTokenPath,
            remoteAuthRoot,
            Buffer.from(input.credential.setup_token, "utf8"),
            0o600,
          );
          credentialRootWritten = true;
        }
      } else {
        assertContained(hostAuthRoot, authHome);
        // Every host directory below is reached through its own descriptor and
        // checked again by path before the provider CLI is told that path.
        const pinnedDirectories: PinnedHostDirectory[] = [];
        let createdHome: { root: PinnedHostDirectory; home: PinnedHostDirectory } | null = null;
        try {
          const authRoot = openOwnedHostRoot(hostAuthRoot);
          pinnedDirectories.push(authRoot);
          deps.onHostRoot?.(authHome);
          const home = createOwnedHostChild(authRoot, input.marker.generation);
          pinnedDirectories.push(home);
          createdHome = { root: authRoot, home };
          hostAuthHomeCreated = true;
          const providerState =
            writableStateRoot && providerWritableStateRoot
              ? await pinHostProviderState(writableStateRoot, providerWritableStateRoot, deps.onProviderStatePinned)
              : null;
          try {
            if (claudeStateHome && !providerWritableStateRoot) {
              assertContained(hostClaudeStateRoot, claudeStateHome);
              const stateRoot = openOwnedHostRoot(hostClaudeStateRoot);
              pinnedDirectories.push(stateRoot);
              const sessionHome = openOwnedHostChild(stateRoot, input.scopeId);
              pinnedDirectories.push(sessionHome);
              pinnedDirectories.push(openOwnedHostChild(sessionHome, ".claude"));
            }
            if (input.provider === "codex") {
              if (input.credential.provider !== "codex") throw new Error("Provider credential mismatch");
              writeFileExclusiveAt(home.fd, CODEX_AUTH_FILE, JSON.stringify(input.credential.auth_json));
              credentialRootWritten = true;
              if (providerState) {
                // The working copy is the pinned provider-state directory (CODEX_HOME).
                const pinnedWorkingAuthPath = join(providerState.path, CODEX_AUTH_FILE);
                await writeFile(pinnedWorkingAuthPath, JSON.stringify(input.credential.auth_json), {
                  mode: 0o600,
                  flag: "wx",
                });
                await chmod(pinnedWorkingAuthPath, 0o600);
                // Linked before any agent runs, inside the pinned working home so no
                // path component is re-resolved; the chat's sessions dir is made
                // without following links.
                if (chatState && chatCodexSessions) {
                  ensureProviderStateDirectories(chatState, "codex");
                  await symlink(chatCodexSessions, join(providerState.path, CODEX_SESSIONS_DIR));
                  await linkChatCodexAgents(join(chatState.codexHome, CODEX_AGENTS_DIR), providerState.path);
                }
              }
            } else {
              if (input.credential.provider !== "claude") throw new Error("Provider credential mismatch");
              writeFileExclusiveAt(home.fd, CLAUDE_SETUP_TOKEN_FILE, input.credential.setup_token);
              credentialRootWritten = true;
            }
            assertHostDirectoryPathsPinned(pinnedDirectories);
          } finally {
            await providerState?.close();
          }
        } catch (error) {
          // Taken back through the descriptors it was made with: after a swap
          // its path may name someone else's directory.
          if (createdHome) {
            try {
              removeOwnedHostChild(createdHome.root, createdHome.home);
              hostAuthHomeCreated = false;
            } catch (cleanupError) {
              log.warn("host provider auth directory rollback through its descriptor failed", {
                error: String(cleanupError),
              });
            }
          }
          throw error;
        } finally {
          closeHostDirectories(pinnedDirectories);
        }
      }
    } catch (error) {
      let releaseBlocked = remote && input.runtimeKind === "vercel" && credentialRootWritten;
      await release().catch(() => {
        releaseBlocked = true;
      });
      const code =
        error instanceof ProviderSubscriptionTurnError ? error.code : ProviderSubscriptionErrorCode.MaterializeFailed;
      throw new ProviderSubscriptionTurnError(code, {
        releaseBlocked,
        ...(releaseBlocked ? { retryCredentialRelease: release } : {}),
      });
    }

    const providerEnv: Record<string, string> =
      input.provider === "claude"
        ? {
            [CLAUDE_SUBSCRIPTION_TOKEN_FILE_ENV]: claudeTokenPath,
            [PROVIDER_AUTH_HOME_ENV]: claudeStateHome as string,
            [CLAUDE_CONFIG_DIR_ENV]: claudeConfigDir as string,
          }
        : { CODEX_HOME: codexWorkingHome ?? authHome };

    return {
      authHome,
      authReadRoot: authHome,
      writableStateRoot: providerWritableStateRoot,
      adapterInput: {
        source: "user_subscription",
        provider: input.provider,
        providerEnv,
        redactionValues: activeRedactionValues,
        scriptedCredentialSha256: createHash("sha256")
          .update(
            input.credential.provider === "claude"
              ? input.credential.setup_token
              : input.credential.auth_json.tokens.access_token,
          )
          .digest("hex"),
        ...(input.provider === "codex" ? { refreshRedactionValues } : {}),
      },
      readCodexRefresh,
      scrubProviderTranscripts,
      release,
      releaseAfterProcessGenerationEmpty,
      releaseAfterRuntimeDestroyed,
    };
  }

  return { materialize };
}

export type ProviderCredentialMaterializer = ReturnType<typeof createProviderCredentialMaterializer>;

/**
 * Links the chat's Studio specialist roles (`agents/`, #3888) into a personal
 * turn's per-turn Codex home. Optional turn setup: a failure costs this turn its
 * specialist roster, never its login, so it warns and continues. A missing
 * target is linked anyway (Codex skips a dangling `agents/`, and roles generated
 * later resolve through it); a target that exists but is not a directory is not
 * linked, because Codex refuses to start when `$CODEX_HOME/agents` is a file.
 */
async function linkChatCodexAgents(chatAgentsDir: string, codexHome: string): Promise<void> {
  try {
    const target = await lstat(chatAgentsDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (target && !target.isDirectory()) {
      log.warn("chat Codex agents path is not a directory; the turn continues without the specialist roster");
      return;
    }
    await symlink(chatAgentsDir, join(codexHome, CODEX_AGENTS_DIR));
  } catch (error) {
    log.warn("personal Codex home agents link failed; the turn continues without the specialist roster", {
      code: (error as NodeJS.ErrnoException).code ?? "unknown",
    });
  }
}
