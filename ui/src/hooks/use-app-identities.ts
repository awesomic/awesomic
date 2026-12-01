import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { AgentEventEnvelope } from "@/api/agent-session";
import { getAppIdentities, listAppConnections } from "@/api/apps";
import {
  appDirectoryRevision,
  claimAppLookups,
  collectConnectedAppToolkits,
  releaseAppLookups,
  rememberAppIdentities,
  subscribeAppDirectory,
} from "@/lib/connected-app-tools";
import { PERSONAL_APP_CONNECTIONS_ENABLED } from "@/lib/hosted-surfaces";

/**
 * Re-renders when an app's name or logo arrives, so labels derived from the
 * shared app directory (`connected-app-tools.ts`) can key their memos on it.
 */
export function useAppDirectoryRevision(): number {
  return useSyncExternalStore(subscribeAppDirectory, appDirectoryRevision, appDirectoryRevision);
}

/**
 * Asks the server once per page load for the names and logos of `toolkits`
 * the directory does not know yet. A failed lookup is released, so the next
 * render that needs it asks again; meanwhile the slug and initials stand in.
 */
export function useAppIdentities(toolkits: readonly string[]): number {
  const revision = useAppDirectoryRevision();
  const key = [...new Set(toolkits)].sort().join(",");
  useEffect(() => {
    const fresh = claimAppLookups(key ? key.split(",") : []);
    if (fresh.length === 0) return;
    getAppIdentities(fresh).then(rememberAppIdentities, () => releaseAppLookups(fresh));
  }, [key]);
  return revision;
}

/**
 * One chat's connected apps: looks up every app its `apps` tool calls name and
 * returns the directory revision, for memos that derive app labels.
 */
export function useChatAppIdentities(envelopes: readonly AgentEventEnvelope[]): number {
  const toolkits = useMemo(() => collectConnectedAppToolkits(envelopes), [envelopes]);
  useEffect(rememberOwnConnections, []);
  return useAppIdentities(toolkits);
}

let ownConnectionsAsked = false;

/**
 * The person's own connected apps, once per page load, so a message that
 * names one ("my Hacker News app") shows its logo before any agent used it.
 * A server without personal apps answers with an error; the chat simply has
 * no connected apps to show then, and does not ask again until a reload.
 */
function rememberOwnConnections(): void {
  if (ownConnectionsAsked || !PERSONAL_APP_CONNECTIONS_ENABLED) return;
  ownConnectionsAsked = true;
  listAppConnections().then(
    (result) =>
      rememberAppIdentities(result.connections.map(({ toolkit, name, logoUrl }) => ({ toolkit, name, logoUrl }))),
    () => undefined,
  );
}
