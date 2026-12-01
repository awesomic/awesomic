// Not in the open-source edition. Private source: same path.
// DigitalOcean runner bootstrap is not here. Core reads these only behind a DigitalOcean server check;
// with no runner, no runner capability is supported.

export const RUNTIME_RUNNER_BUNDLE_PATH = "/internal/runtime/runner/bundle";
export const RUNTIME_RUNNER_HEARTBEAT_PATH = "/internal/runtime/runner/heartbeat";
export const RUNTIME_RUNNER_VERIFY_PATH = "/internal/runtime/runner/verify";
export const RUNTIME_RUNNER_TUNNEL_POLL_PATH = "/internal/runtime/runner/tunnel/poll";
export const RUNTIME_RUNNER_TUNNEL_COMPLETE_PATH = "/internal/runtime/runner/tunnel/complete";
export const RUNNER_BUNDLE_FORMAT_MCP_APP_RUNTIME = "mcp-app-runtime";
export const RUNTIME_MCP_BUNDLE_TOKEN_ENV = "RUNTIME_MCP_BUNDLE_TOKEN";
// Mirrored from private runner-bootstrap so core route responses report the current daemon version.
export const RUNTIME_RUNNER_VERSION = "runner-daemon-v18";
export const RUNTIME_RUNNER_BOOTSTRAP_TOKEN_TTL_MS = 60 * 60 * 1000;
export const RUNTIME_RUNNER_HEARTBEAT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const RUNTIME_BROKERED_PROVISIONING_REQUIRED_ERROR =
  "This project runtime predates brokered provisioning isolation and must be reprovisioned before workspace mode can run.";
export const RUNTIME_FILESYSTEM_POLICY_AUTHORITY_REQUIRED_ERROR =
  "This project runtime predates required filesystem-policy authority and must be reprovisioned before agent turns can run.";
export const RUNTIME_SESSION_TOKEN_ISOLATION_REQUIRED_ERROR =
  "This runtime predates required session-token isolation and must be reprovisioned before agent turns can run.";

const unsupported = (..._args: unknown[]): boolean => false;
export const runnerSupportsFullPreview = unsupported;
export const runnerSupportsBrokeredProvisioning = unsupported;
export const runnerSupportsFilesystemPolicyAuthority = unsupported;
export const runnerSupportsLegacyAppFilesystemPolicy = unsupported;
export const runnerSupportsAppRuntimeMcp = unsupported;
export const runnerSupportsStudioDocsMcp = unsupported;
export const runnerSupportsStudioKit = unsupported;
export const runnerSupportsMcpBundleReadiness = unsupported;
export const runnerSupportsSessionTokenIsolation = unsupported;
export const runnerSupportsHeartbeatTokenRotation = unsupported;
// Read only for a DigitalOcean runtime (run_agent's shared-tree check); with no runner a sub-agent there
// fails closed to the isolated alternative, exactly as an unknown runner version does privately.
export const runnerSupportsSharedTreeChild = unsupported;
export const runnerRuntimeReadExecuteRoots = (..._args: unknown[]): readonly string[] => [];
