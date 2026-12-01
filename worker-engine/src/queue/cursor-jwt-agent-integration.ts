// Not in the open-source edition. Private source: same path.
// No Cursor credentials to manage: every turn gets no integration, as non-Cursor turns do privately.

export interface CursorJwtAgentIntegration {
  prepare(): Promise<void>;
  activateSandbox(token: string | undefined, sandboxName: string): Promise<void>;
  closeForRecovery(): Promise<void>;
  activateRuntime(input: { tokenId: string; serverId: string; sandboxName: string; revoke(): Promise<void> }): void;
  close(): Promise<void>;
}

export function createCursorJwtAgentIntegration(_input: {
  provider: string;
  onLeaseFailure(error: Error): void;
  [key: string]: unknown;
}): CursorJwtAgentIntegration | null {
  return null;
}
