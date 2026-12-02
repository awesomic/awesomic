import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { getTeamMembers } from "@/api/teams";
import {
  clearCachedTeamRosters,
  readCachedTeamRoster,
  type Teammate,
  teamRosterCacheKey,
  toTeammates,
  writeCachedTeamRoster,
} from "@/lib/teammate-roster";
import { useAuthStore } from "@/stores/auth-store";
import { registerAuthenticatedStateReset } from "@/stores/authenticated-state-registry";
import { displayEmail } from "../lib/display-email";

export type { Teammate } from "@/lib/teammate-roster";

/** Where the roster for the asked project stands. */
export type TeamRosterStatus = "loading" | "ready" | "error";

/** The roster for one project: who can be assigned, and whether the viewer may add someone to it. */
export interface TeamRoster {
  teammates: readonly Teammate[];
  viewerCanAddToProject: boolean;
  /**
   * The project the access fields describe. While another project's roster loads (or after its read
   * failed), the previous one stays on screen, never an empty list, so this can trail the asked project.
   */
  projectId: string | null;
  /** The asked project's roster: still loading, on hand (fresh or cached), or never read because it failed. */
  status: TeamRosterStatus;
  /** The roster came from this mount's own read of the asked project, not the session cache. */
  fresh: boolean;
  /** Reads the asked project again after a failure. */
  retry: () => void;
}

const NO_TEAMMATES: readonly Teammate[] = [];

interface Shown {
  key: string | null;
  teammates: readonly Teammate[];
  viewerCanAddToProject: boolean;
  projectId: string | null;
  fresh: boolean;
}

const NOTHING_SHOWN: Shown = {
  key: null,
  teammates: NO_TEAMMATES,
  viewerCanAddToProject: false,
  projectId: null,
  fresh: false,
};

/**
 * The viewer's team for the composer's "Assign to" picker, the viewer included, with each member's
 * access to `projectId`. Read per team, viewer and project, cached for the session; a failed read keeps
 * what was shown before and reports `status: "error"` until `retry` succeeds.
 */
export function useTeammates(projectId: string | null = null): TeamRoster {
  const teamId = useAuthStore((state) => state.user?.teamId ?? null);
  const viewerId = useAuthStore((state) => state.user?.id ?? null);
  const key = teamId ? teamRosterCacheKey(teamId, viewerId, projectId) : null;
  const [shown, setShown] = useState<Shown>(() => {
    const cached = key ? readCachedTeamRoster(key) : undefined;
    return cached ? { key, ...cached, projectId, fresh: false } : NOTHING_SHOWN;
  });
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the retry trigger.
  useEffect(() => {
    if (!teamId || !key) return;
    setFailedKey(null);
    const cached = readCachedTeamRoster(key);
    if (cached) setShown({ key, ...cached, projectId, fresh: false });
    let cancelled = false;
    getTeamMembers(projectId).then(
      (result) => {
        const roster = {
          teammates: toTeammates(result.members, viewerId),
          viewerCanAddToProject: result.viewerCanAddToProject === true,
        };
        writeCachedTeamRoster(key, roster);
        if (!cancelled) setShown({ key, ...roster, projectId, fresh: true });
      },
      () => {
        // Never blanks the picker or flips Human back to Agent: the last roster stays, and the
        // composer says the check failed and offers a retry.
        if (!cancelled) setFailedKey(key);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [teamId, viewerId, projectId, key, attempt]);

  // Another team's or viewer's roster is never shown while the next one loads.
  const sameViewer = key !== null && shown.key !== null && shown.key.startsWith(`${teamId}:${viewerId ?? ""}:`);
  const current = shown.key === key;
  return {
    teammates: sameViewer ? shown.teammates : NO_TEAMMATES,
    viewerCanAddToProject: current && shown.viewerCanAddToProject,
    projectId: sameViewer ? shown.projectId : null,
    // A cached roster stays usable when its refresh fails; only a project never read is an error.
    status: current ? "ready" : failedKey !== null && failedKey === key ? "error" : "loading",
    fresh: current && shown.fresh,
    retry,
  };
}

/** A member of the viewer's team as chat mentions show them: the "@" menu and a tagged person's pill. */
export interface TeamRosterPerson {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
}

const NO_PEOPLE: readonly TeamRosterPerson[] = [];

/** Every roster member, named by name or, when it is blank, email. */
export function toRosterPeople(
  members: readonly { id: string; name: string | null; email: string; avatarUrl: string | null }[],
): TeamRosterPerson[] {
  return members.map((member) => ({
    id: member.id,
    name: member.name?.trim() || displayEmail(member.email) || "Teammate",
    email: member.email,
    avatarUrl: member.avatarUrl,
  }));
}

/** How long one read of the whole team serves every component that asks for it. */
const ROSTER_TTL_MS = 5 * 60_000;
let rosterRead: { teamId: string; at: number; promise: Promise<readonly TeamRosterPerson[]> } | null = null;

/**
 * One team-wide roster read shared by every caller: each chat message's person pill reads its
 * avatar from here, and a chat can hold many. A failed read is dropped so the next mount retries.
 */
function readTeamRoster(teamId: string): Promise<readonly TeamRosterPerson[]> {
  if (rosterRead && rosterRead.teamId === teamId && Date.now() - rosterRead.at < ROSTER_TTL_MS) {
    return rosterRead.promise;
  }
  const promise = getTeamMembers().then((result) => toRosterPeople(result.members));
  const read = { teamId, at: Date.now(), promise };
  rosterRead = read;
  promise.catch(() => {
    if (rosterRead === read) rosterRead = null;
  });
  return promise;
}

/** Bumped by `refreshTeamMembers`, so every mounted roster reads the team again. */
let rosterVersion = 0;
const rosterListeners = new Set<() => void>();

function subscribeRosterVersion(listener: () => void): () => void {
  rosterListeners.add(listener);
  return () => rosterListeners.delete(listener);
}

function readRosterVersion(): number {
  return rosterVersion;
}

/**
 * Drops every roster read (one team's, or any) after this client changes who is on a team — the
 * shared team-wide read and the per-project "Assign to" rosters — so every mounted
 * `useTeamRoster` fetches the members again. After an assignment only one project's access
 * changed: that is `invalidateTeamRoster(projectId)` in `@/lib/teammate-roster`.
 */
export function refreshTeamMembers(teamId?: string): void {
  if (rosterRead && (teamId === undefined || rosterRead.teamId === teamId)) rosterRead = null;
  clearCachedTeamRosters(teamId);
  rosterVersion += 1;
  for (const listener of rosterListeners) listener();
}

// A sign-out or another signed-in account never reads the previous principal's roster.
registerAuthenticatedStateReset("team-roster", () => refreshTeamMembers());

/**
 * The viewer's whole team, the viewer included, with avatars and emails. A failed read leaves it empty.
 */
export function useTeamRoster(): readonly TeamRosterPerson[] {
  const teamId = useAuthStore((state) => state.user?.teamId ?? null);
  const [cached, setCached] = useState<{ teamId: string | null; members: readonly TeamRosterPerson[] }>({
    teamId: null,
    members: NO_PEOPLE,
  });
  const version = useSyncExternalStore(subscribeRosterVersion, readRosterVersion, readRosterVersion);

  // biome-ignore lint/correctness/useExhaustiveDependencies: an invalidated roster (`version`) is read again.
  useEffect(() => {
    if (!teamId) return;
    let cancelled = false;
    readTeamRoster(teamId).then(
      (members) => {
        if (!cancelled) setCached({ teamId, members });
      },
      () => {
        if (!cancelled) setCached({ teamId, members: NO_PEOPLE });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [teamId, version]);

  // Another team's roster is never shown while the next one loads.
  return cached.teamId === teamId ? cached.members : NO_PEOPLE;
}

/**
 * The people the composer's "@" menu can tag: the whole team minus the viewer. A failed read, or a
 * team of one, leaves the list empty and the Teammates group hidden.
 */
export function useMentionableTeammates(): readonly TeamRosterPerson[] {
  const viewerId = useAuthStore((state) => state.user?.id ?? null);
  const roster = useTeamRoster();
  return useMemo(
    () => (roster.length === 0 ? NO_PEOPLE : roster.filter((member) => member.id !== viewerId)),
    [roster, viewerId],
  );
}
