// Not in the open-source edition. Private source: same path.
// The private module defines runner heartbeat-token rotation and its wire field.

export const RUNNER_HEARTBEAT_TOKEN_FIELD = "heartbeat_token";
export const RUNTIME_RUNNER_HEARTBEAT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

export const shouldRotateRunnerHeartbeatToken = (..._args: unknown[]): boolean => false;
