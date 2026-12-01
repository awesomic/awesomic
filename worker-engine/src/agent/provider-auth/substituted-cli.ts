import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RUNTIME_PROVIDER_AUTH_ROOT, type RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { SandboxHandle, TrustedControlPlaneCaller } from "@/sandbox/backend.ts";

/**
 * One implementation of the host-authorized provider-binary substitution
 * protocol. Two stacks sit on top of it — scripted turns for
 * claude/codex/opencode, and the cursor fake broker — and each supplies only a
 * {@link SubstitutionDescriptor} of data. Everything that decides whether a
 * substitution may happen, and everything that materializes, verifies, rolls
 * back, retires, or cleans one up, lives here so the two stacks cannot drift
 * apart and silently lose a check.
 *
 * The authorization boundary is deliberately host-side: the enabling flags come
 * from the worker's own environment and `isTestProject` is loaded from the
 * persisted project row. No guest env, prompt, provider output, or public API
 * participates in the decision.
 */

export const SUBSTITUTION_SHA256 = /^[a-f0-9]{64}$/;
/** Strict RFC-4122 text form; the worker only ever scopes a swap by a generated session UUID. */
const SUBSTITUTION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Loose scope shape accepted inside a server-named marker filename. */
const MARKER_SCOPE = /^[a-f0-9-]{36}$/;
const CONSUMPTION_SUFFIX = ".consumed";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function strictBooleanEnv(env: Readonly<Record<string, string | undefined>>, key: string): boolean {
  const value = env[key];
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  throw new Error(`${key} must be exactly true or false when configured`);
}

export interface SubstitutionConfig {
  mode: string;
  /** Event count carried only by the descriptor's single counted mode. */
  count: number | null;
}

/** The fields every substitution authorization carries, whatever the stack. */
export interface SubstitutionAuthorization {
  isTestProject: true;
  commandPath: string;
  contractPath: string;
  consumptionPath: string;
  scriptSha256: string;
  contractSha256: string;
  mode: string;
}

export type SubstitutionSandbox = Pick<SandboxHandle, "runCommand" | "writePrivateAuthFile">;
export type SubstitutionHostFileOps = Pick<typeof import("node:fs/promises"), "chmod" | "rm" | "stat" | "writeFile">;

const DEFAULT_HOST_FILE_OPS: SubstitutionHostFileOps = { chmod, rm, stat, writeFile };

/**
 * The whole per-stack surface. Data only, plus three optional hooks for the
 * checks and process env one stack needs and the other does not.
 */
export interface SubstitutionDescriptor<Authorization extends SubstitutionAuthorization = SubstitutionAuthorization> {
  /** Doubles as the sandbox trusted-control-plane caller for every command this protocol runs. */
  readonly id: TrustedControlPlaneCaller;
  /** Message prefix for authorization-boundary errors, e.g. `Scripted turn`. */
  readonly authorizationLabel: string;
  /** Message prefix for materialization, retirement, and cleanup errors, e.g. `Scripted-turn`. */
  readonly lifecycleLabel: string;
  /** Every flag that must be exactly `true` before a swap is even considered. */
  readonly enabledEnvs: readonly string[];
  readonly modeEnv: string;
  readonly modes: readonly string[];
  readonly count: {
    readonly env: string;
    /** The only mode allowed to carry a count. */
    readonly mode: string;
    readonly fallback: number;
    readonly min: number;
    readonly max: number;
    read(authorization: Authorization): number | null;
  };
  /**
   * Existing per-stack outcome when the flags are off, the project is not a
   * persisted test project, or a stale authorization is not a test project.
   * `null` lets the real provider CLI run; `throw` fails the turn closed.
   */
  readonly onDisabled: "null" | "throw";
  /** Host source, copied per run; never spawned directly from this path. */
  readonly sourceFilename: string;
  /** Private per-run target; distinct from the source so a stale copy cannot be reused. */
  readonly targetFilename: string;
  readonly contractFilename: string;
  /** `mkdtemp` prefix for the private per-run host root. */
  readonly hostRootPrefix: string;
  /** Server-named one-time consumption marker prefix, relative to the mutable working root. */
  readonly consumptionPrefix: string;
  readonly processEnv: {
    readonly contractPath: string;
    readonly consumptionPath: string;
    readonly contractSha256: string;
    readonly scriptSha256: string;
  };
  /** Stack-specific authorization fields; `false` raises the shared incomplete-authorization error. */
  extraAuthorizationChecks?(authorization: Authorization): boolean;
  /** Stack-specific env handed to the substituted process. */
  extraProcessEnv?(authorization: Authorization): Record<string, string>;
}

export interface MaterializedSubstitutedCli<Authorization extends SubstitutionAuthorization> {
  authorization: Authorization;
  authReadRoot: string;
  /** Retires host-side one-use state only after the caller proves the remote sandbox vanished. */
  retireAfterSandboxVanishProof(): Promise<void>;
  cleanup(): Promise<void>;
}

/**
 * Host-side authorization gate. `isTestProject` is loaded from the persisted
 * project row by the worker; no guest env, prompt, or provider input reaches it.
 */
export function resolveSubstitutionConfig<Authorization extends SubstitutionAuthorization>(
  descriptor: SubstitutionDescriptor<Authorization>,
  env: Readonly<Record<string, string | undefined>>,
  isTestProject: boolean,
): SubstitutionConfig | null {
  // Every flag is parsed before the verdict so a malformed value is rejected
  // even when an earlier flag already turned the substitution off.
  const enabled = descriptor.enabledEnvs.map((key) => strictBooleanEnv(env, key));
  if (enabled.some((value) => !value)) return null;
  if (!isTestProject) {
    if (descriptor.onDisabled === "null") return null;
    throw new Error(`${descriptor.authorizationLabel} flags require a persisted test project`);
  }

  const rawMode = env[descriptor.modeEnv] ?? "success";
  if (!descriptor.modes.includes(rawMode)) throw new Error(`${descriptor.modeEnv} is invalid`);
  const rawCount = env[descriptor.count.env];
  if (rawMode !== descriptor.count.mode) {
    if (rawCount !== undefined) throw new Error(`${descriptor.count.env} is only valid for ${descriptor.count.mode}`);
    return { mode: rawMode, count: null };
  }
  const count = rawCount === undefined ? descriptor.count.fallback : Number(rawCount);
  if (!Number.isInteger(count) || count < descriptor.count.min || count > descriptor.count.max) {
    throw new Error(
      `${descriptor.count.env} must be an integer from ${descriptor.count.min} to ${descriptor.count.max}`,
    );
  }
  return { mode: rawMode, count };
}

/**
 * Re-run independently by each adapter immediately before any command
 * substitution, so a stale authorization object, cross-turn reuse, or host env
 * drift since materialization can never swap in a substituted binary.
 */
export function authorizeSubstitutionSwap<Authorization extends SubstitutionAuthorization>(
  descriptor: SubstitutionDescriptor<Authorization>,
  authorization: Authorization | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Authorization | null {
  if (!authorization) return null;
  if (authorization.isTestProject !== true) {
    if (descriptor.onDisabled === "null") return null;
    throw new Error(`${descriptor.authorizationLabel} authorization is invalid`);
  }
  const config = resolveSubstitutionConfig(descriptor, env, authorization.isTestProject);
  if (!config) {
    if (descriptor.onDisabled === "null") return null;
    throw new Error(`${descriptor.authorizationLabel} authorization is no longer enabled by host configuration`);
  }
  if (
    config.mode !== authorization.mode ||
    config.count !== descriptor.count.read(authorization) ||
    !SUBSTITUTION_SHA256.test(authorization.scriptSha256) ||
    !SUBSTITUTION_SHA256.test(authorization.contractSha256) ||
    !authorization.commandPath ||
    !authorization.contractPath ||
    !isConsumptionMarker(descriptor.consumptionPrefix, authorization.consumptionPath) ||
    descriptor.extraAuthorizationChecks?.(authorization) === false
  ) {
    throw new Error(
      `${descriptor.authorizationLabel} authorization is incomplete or no longer matches host configuration`,
    );
  }
  return authorization;
}

export function substitutionProcessEnv<Authorization extends SubstitutionAuthorization>(
  descriptor: SubstitutionDescriptor<Authorization>,
  authorization: Authorization,
): Record<string, string> {
  const count = descriptor.count.read(authorization);
  return {
    [descriptor.modeEnv]: authorization.mode,
    [descriptor.processEnv.contractPath]: authorization.contractPath,
    [descriptor.processEnv.consumptionPath]: authorization.consumptionPath,
    [descriptor.processEnv.contractSha256]: authorization.contractSha256,
    [descriptor.processEnv.scriptSha256]: authorization.scriptSha256,
    ...(descriptor.extraProcessEnv?.(authorization) ?? {}),
    ...(count === null ? {} : { [descriptor.count.env]: String(count) }),
  };
}

export async function materializeSubstitutedCli<Authorization extends SubstitutionAuthorization>(
  descriptor: SubstitutionDescriptor<Authorization>,
  input: {
    scopeId: string;
    mode: string;
    runtimeKind: RuntimeBackendKind;
    /** Mutable project root; only the one-time consumption marker is removed from it. */
    workingRoot?: string;
    sandbox: SubstitutionSandbox | null;
    /** Stack-specific authorization fields, already derived from the host configuration. */
    extra: Omit<Authorization, keyof SubstitutionAuthorization>;
    /** Fences remote runtime reuse when partial materialization cannot be removed and verified. */
    onUnverifiedRollback?: () => void | Promise<void>;
    /** Injectable only so failure-path tests can prove host rollback. */
    hostFileOps?: SubstitutionHostFileOps;
  },
): Promise<MaterializedSubstitutedCli<Authorization>> {
  if (!SUBSTITUTION_UUID.test(input.scopeId)) {
    throw new Error(`${descriptor.authorizationLabel} scope must be a server-derived UUID`);
  }
  const hostFileOps = input.hostFileOps ?? DEFAULT_HOST_FILE_OPS;
  const source = await readFile(join(import.meta.dir, descriptor.sourceFilename), "utf8");
  const root =
    input.runtimeKind === "host"
      ? await mkdtemp(`${descriptor.hostRootPrefix}${input.scopeId}-`)
      : join(RUNTIME_PROVIDER_AUTH_ROOT, input.scopeId, randomUUID());
  const commandPath = join(root, descriptor.targetFilename);
  const contractPath = join(root, descriptor.contractFilename);
  const consumptionPath = `${descriptor.consumptionPrefix}${input.scopeId}${CONSUMPTION_SUFFIX}`;
  const consumptionCleanupPath = input.workingRoot ? join(input.workingRoot, consumptionPath) : null;
  const contract = randomUUID();
  const authorization = {
    isTestProject: true,
    commandPath,
    contractPath,
    consumptionPath,
    scriptSha256: sha256(source),
    contractSha256: sha256(contract),
    mode: input.mode,
    ...input.extra,
  } as Authorization;
  try {
    if (input.runtimeKind === "host") {
      await hostFileOps.chmod(root, 0o700);
      await hostFileOps.writeFile(commandPath, source, { mode: 0o700, flag: "wx" });
      await hostFileOps.writeFile(contractPath, contract, { mode: 0o600, flag: "wx" });
      await hostFileOps.chmod(commandPath, 0o700);
      await hostFileOps.chmod(contractPath, 0o600);
    } else {
      if (!input.sandbox?.writePrivateAuthFile) throw new Error("Runtime private-file support is unavailable");
      await input.sandbox.writePrivateAuthFile(commandPath, RUNTIME_PROVIDER_AUTH_ROOT, Buffer.from(source), 0o700);
      await input.sandbox.writePrivateAuthFile(contractPath, RUNTIME_PROVIDER_AUTH_ROOT, Buffer.from(contract), 0o600);
    }
  } catch (materializationError) {
    let rollbackError: unknown = null;
    try {
      if (input.runtimeKind === "host") {
        await removeAndVerifyHostRoot(descriptor, root, hostFileOps);
      } else {
        if (!input.sandbox) {
          throw new Error(`Runtime sandbox is unavailable for ${descriptor.lifecycleLabel.toLowerCase()} rollback`);
        }
        await removeAndVerifySandboxRoot(descriptor, root, consumptionCleanupPath, input.sandbox);
      }
    } catch (error) {
      rollbackError = error;
    }
    if (rollbackError) {
      let fenceError: unknown = null;
      try {
        await input.onUnverifiedRollback?.();
      } catch (error) {
        fenceError = error;
      }
      throw new Error(`${descriptor.lifecycleLabel} materialization rollback failed`, {
        cause: new AggregateError(
          [materializationError, rollbackError, ...(fenceError ? [fenceError] : [])],
          `Partial ${descriptor.lifecycleLabel.toLowerCase()} materialization was not safely removed`,
        ),
      });
    }
    throw materializationError;
  }
  return {
    authorization,
    authReadRoot: root,
    async retireAfterSandboxVanishProof() {
      if (!consumptionCleanupPath) return;
      await hostFileOps.rm(consumptionCleanupPath, { force: true });
      const retirementFailed = `${descriptor.lifecycleLabel} vanished-sandbox retirement failed`;
      await verifyAbsent(consumptionCleanupPath, hostFileOps, {
        unverified: retirementFailed,
        present: retirementFailed,
      });
    },
    async cleanup() {
      if (input.runtimeKind === "host") {
        await Promise.all([
          removeAndVerifyHostRoot(descriptor, root, hostFileOps),
          ...(consumptionCleanupPath ? [hostFileOps.rm(consumptionCleanupPath, { force: true })] : []),
        ]);
        return;
      }
      if (!input.sandbox) {
        throw new Error(`Runtime sandbox is unavailable for ${descriptor.lifecycleLabel.toLowerCase()} cleanup`);
      }
      await removeAndVerifySandboxRoot(descriptor, root, consumptionCleanupPath, input.sandbox);
    },
  };
}

/** The identity and message prefix the private lifecycle helpers need. */
type SubstitutionLifecycle = Pick<SubstitutionDescriptor, "id" | "lifecycleLabel">;

/** A server-named marker filename: literal prefix, scope, `.consumed`, nothing else. */
function isConsumptionMarker(prefix: string, value: string): boolean {
  if (!value.startsWith(prefix) || !value.endsWith(CONSUMPTION_SUFFIX)) return false;
  return MARKER_SCOPE.test(value.slice(prefix.length, value.length - CONSUMPTION_SUFFIX.length));
}

/**
 * Only a real ENOENT proves absence. A stat that fails for any other reason
 * says nothing about whether the path is gone, so it fails closed too.
 */
async function verifyAbsent(
  path: string,
  fileOps: SubstitutionHostFileOps,
  messages: { unverified: string; present: string },
): Promise<void> {
  try {
    await fileOps.stat(path);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
    throw new Error(messages.unverified, { cause: error });
  }
  throw new Error(messages.present);
}

async function removeAndVerifyHostRoot(
  descriptor: SubstitutionLifecycle,
  root: string,
  fileOps: SubstitutionHostFileOps,
): Promise<void> {
  await fileOps.rm(root, { recursive: true, force: true });
  await verifyAbsent(root, fileOps, {
    unverified: `${descriptor.lifecycleLabel} cleanup verification failed`,
    present: `${descriptor.lifecycleLabel} cleanup failed`,
  });
}

async function removeAndVerifySandboxRoot(
  descriptor: SubstitutionLifecycle,
  root: string,
  consumptionCleanupPath: string | null,
  sandbox: SubstitutionSandbox,
): Promise<void> {
  const options = { cwd: ".", trustedControlPlane: descriptor.id };
  const removed = await sandbox.runCommand(
    "rm",
    ["-rf", root, ...(consumptionCleanupPath ? [consumptionCleanupPath] : [])],
    options,
  );
  if (removed.exitCode !== 0) throw new Error(`${descriptor.lifecycleLabel} cleanup failed`);
  const checked = await sandbox.runCommand("test", ["!", "-e", root], options);
  if (checked.exitCode !== 0) throw new Error(`${descriptor.lifecycleLabel} cleanup failed`);
  if (consumptionCleanupPath) {
    const consumptionChecked = await sandbox.runCommand("test", ["!", "-e", consumptionCleanupPath], options);
    if (consumptionChecked.exitCode !== 0) throw new Error(`${descriptor.lifecycleLabel} cleanup failed`);
  }
}
