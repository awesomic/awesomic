// Not in the open-source edition. Private source: same path.
// The open-source edition keeps no admin activity profile: nobody is marked activated.
export function agentRunActivationUserId(_purpose: unknown, _senderUserId: string | null): string | null {
  return null;
}

export async function recordActivation(_pool: unknown, _input: { userId: string; kind: string }): Promise<boolean> {
  return false;
}
