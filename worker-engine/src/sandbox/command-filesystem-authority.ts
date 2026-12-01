import {
  AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE,
  AgentFilesystemConfinementUnavailableError,
  type AgentFilesystemPolicy,
  parseAgentFilesystemPolicy,
} from "../runtime/agent-filesystem-policy.ts";
import type { SandboxCommandOptions } from "./backend.ts";
import { TRUSTED_CONTROL_PLANE_CALLERS } from "./backend.ts";

type FilesystemAuthorityOptions = Pick<SandboxCommandOptions, "filesystemPolicy" | "trustedControlPlane">;

/** Resolve the only valid sandbox command authorities. */
export function requireSandboxCommandFilesystemAuthority(
  backend: string,
  opts: FilesystemAuthorityOptions,
): AgentFilesystemPolicy | undefined {
  if (
    opts.trustedControlPlane &&
    (TRUSTED_CONTROL_PLANE_CALLERS as readonly string[]).includes(opts.trustedControlPlane)
  ) {
    return undefined;
  }
  if (opts.filesystemPolicy) return parseAgentFilesystemPolicy(opts.filesystemPolicy);
  throw new AgentFilesystemConfinementUnavailableError(
    `${AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE}: ${backend} tenant execution requires filesystem authority`,
  );
}
