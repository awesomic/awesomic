import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { SandboxCommandOptions } from "@/sandbox/backend.ts";
import {
  resolveScriptedTurnConfig,
  SCRIPTED_TURN_DESCRIPTOR,
  type ScriptedTurnConfig,
} from "./staging-fake-provider.ts";
import {
  authorizeSubstitutionSwap,
  type MaterializedSubstitutedCli,
  materializeSubstitutedCli,
  SUBSTITUTION_SHA256,
  type SubstitutionSandbox,
  substitutionProcessEnv,
} from "./substituted-cli.ts";

/**
 * Scripted turns are one of the two stacks on the shared host-authorized
 * substitution protocol in `substituted-cli.ts`. Everything here is the
 * scripted-turn shape of that protocol; the protocol itself is not duplicated.
 */

export type ScriptedTurnProvider = "claude" | "codex" | "opencode";

export interface ScriptedTurnAuthorization {
  provider: ScriptedTurnProvider;
  isTestProject: true;
  commandPath: string;
  contractPath: string;
  consumptionPath: string;
  scriptSha256: string;
  contractSha256: string;
  mode: ScriptedTurnConfig["mode"];
  crashAfterEvents: number | null;
  fixture?: ScriptedTurnConfig["fixture"];
  /** Server-derived per-session artifact path; never prompt or provider input. */
  artifactPath: string;
  /** Digest only; set from the trusted personal credential materializer. */
  credentialSha256?: string;
}

export type MaterializedScriptedTurn = MaterializedSubstitutedCli<ScriptedTurnAuthorization>;

export function authorizeScriptedTurnSwap(
  authorization: ScriptedTurnAuthorization | undefined,
  provider: ScriptedTurnProvider,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ScriptedTurnAuthorization | null {
  // A swap authorized for another provider simply does not apply to this
  // adapter; that is not an error, so it never reaches the shared gate.
  if (authorization && authorization.provider !== provider) return null;
  const authorized = authorizeSubstitutionSwap(SCRIPTED_TURN_DESCRIPTOR, authorization, env);
  if (!authorized) return null;
  const config = resolveScriptedTurnConfig(env, authorized.isTestProject);
  if ((authorized.fixture ?? "none") !== (config?.fixture ?? "none")) {
    throw new Error("Scripted turn authorization is incomplete or no longer matches host configuration");
  }
  return authorized;
}

export function scriptedTurnProcessEnv(authorization: ScriptedTurnAuthorization): Record<string, string> {
  return substitutionProcessEnv(SCRIPTED_TURN_DESCRIPTOR, authorization);
}

/**
 * The substituted CLI and its one-use contract live below the root-owned
 * provider-auth directory. Only the host-authorized fake command may use the
 * matching trusted control-plane lane; real provider commands retain the
 * ordinary tenant filesystem policy.
 */
export function scriptedTurnSandboxCommandAuthority(
  authorization: ScriptedTurnAuthorization | null,
  filesystemPolicy: AgentFilesystemPolicy | undefined,
): Pick<SandboxCommandOptions, "filesystemPolicy" | "trustedControlPlane"> {
  return authorization ? { trustedControlPlane: SCRIPTED_TURN_DESCRIPTOR.id } : { filesystemPolicy };
}

export function withScriptedTurnCredentialDigest(
  authorization: ScriptedTurnAuthorization,
  credentialSha256: string | undefined,
): ScriptedTurnAuthorization {
  if (credentialSha256 !== undefined && !SUBSTITUTION_SHA256.test(credentialSha256)) {
    throw new Error("Scripted turn credential digest is invalid");
  }
  return credentialSha256 ? { ...authorization, credentialSha256 } : authorization;
}

export async function materializeScriptedTurn(input: {
  provider: ScriptedTurnProvider;
  scopeId: string;
  runtimeKind: RuntimeBackendKind;
  workingRoot: string;
  sandbox: SubstitutionSandbox | null;
  config: ScriptedTurnConfig;
  /** Fences remote runtime reuse when partial materialization cannot be removed and verified. */
  onUnverifiedRollback?: () => void | Promise<void>;
}): Promise<MaterializedScriptedTurn> {
  return materializeSubstitutedCli(SCRIPTED_TURN_DESCRIPTOR, {
    scopeId: input.scopeId,
    mode: input.config.mode,
    runtimeKind: input.runtimeKind,
    workingRoot: input.workingRoot,
    sandbox: input.sandbox,
    extra: {
      provider: input.provider,
      crashAfterEvents: input.config.crashAfterEvents,
      fixture: input.config.fixture ?? "none",
      artifactPath: `scripted-${input.scopeId}.txt`,
    },
    onUnverifiedRollback: input.onUnverifiedRollback,
  });
}
