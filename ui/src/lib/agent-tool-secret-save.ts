interface AgentToolSecretSaveEntry {
  key: string;
  label: string;
  value: string;
}

interface AgentToolSecretSaveFailure {
  key: string;
  label: string;
  message: string;
}

interface SaveAgentToolSecretsOptions<TServer extends { connected: boolean }> {
  installationId: string;
  serverSlug: string;
  entries: AgentToolSecretSaveEntry[];
  putSecret: (installationId: string, key: string, value: string) => Promise<unknown>;
  getServer: (serverSlug: string) => Promise<TServer>;
  /**
   * Turns the app on in the scope the user is saving from, or null when it is
   * already on there. Stored secrets alone reach no agent turn: the credential
   * resolver only reads an installation that has an enabled binding.
   */
  enable: (() => Promise<TServer>) | null;
}

interface SaveAgentToolSecretsResult<TServer> {
  server: TServer | null;
  savedKeys: string[];
  failed: AgentToolSecretSaveFailure[];
  enabled: boolean;
  enableError: string | null;
}

export async function saveAgentToolSecrets<TServer extends { connected: boolean }>({
  installationId,
  serverSlug,
  entries,
  putSecret,
  getServer,
  enable,
}: SaveAgentToolSecretsOptions<TServer>): Promise<SaveAgentToolSecretsResult<TServer>> {
  const settled = await Promise.allSettled(
    entries.map(async (entry) => {
      await putSecret(installationId, entry.key, entry.value);
      return entry;
    }),
  );

  const savedKeys: string[] = [];
  const failed: AgentToolSecretSaveFailure[] = [];

  settled.forEach((result, index) => {
    const entry = entries[index];
    if (!entry) return;
    if (result.status === "fulfilled") {
      savedKeys.push(entry.key);
      return;
    }
    failed.push({
      key: entry.key,
      label: entry.label,
      message: result.reason instanceof Error ? result.reason.message : "unknown error",
    });
  });

  let server = savedKeys.length > 0 ? await getServer(serverSlug) : null;

  // Only a complete connection is worth turning on; a partial save or an app that
  // still needs details stays off until the user finishes it.
  if (failed.length > 0 || !server?.connected || !enable) {
    return { server, savedKeys, failed, enabled: false, enableError: null };
  }
  try {
    server = await enable();
    return { server, savedKeys, failed, enabled: true, enableError: null };
  } catch (err) {
    return {
      server,
      savedKeys,
      failed,
      enabled: false,
      enableError: err instanceof Error ? err.message : "unknown error",
    };
  }
}
