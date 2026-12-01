export type UserSseDisconnect = () => void;

/** Process-local ownership for authenticated SSE connections by user. */
export class UserSseConnectionRegistry {
  private readonly connections = new Map<string, Set<UserSseDisconnect>>();
  private readonly disconnectedUsers = new Set<string>();

  register(userId: string, disconnect: UserSseDisconnect): () => void {
    if (this.disconnectedUsers.has(userId)) {
      disconnect();
      return () => {};
    }
    const connections = this.connections.get(userId) ?? new Set<UserSseDisconnect>();
    connections.add(disconnect);
    this.connections.set(userId, connections);
    return () => {
      connections.delete(disconnect);
      if (connections.size === 0) this.connections.delete(userId);
    };
  }

  disconnectUser(userId: string): void {
    this.disconnectedUsers.add(userId);
    const connections = this.connections.get(userId);
    this.connections.delete(userId);
    for (const disconnect of connections ?? []) {
      try {
        disconnect();
      } catch {
        // One broken stream must not prevent the remaining user streams from closing.
      }
    }
  }
}
