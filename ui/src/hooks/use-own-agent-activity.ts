import { useEffect, useState } from "react";
import { getUserProfile, type UserProfile } from "../api/profiles";
import { registerAuthenticatedStateReset } from "../stores/authenticated-state-registry";

/**
 * How long one read of the user's activity serves Recents.
 *
 * The profile route aggregates a year of agent messages on every call, and
 * Recents is the page people land on most, so the grid is read at most once per
 * window rather than on every visit. A day's square barely moves in ten minutes.
 */
const OWN_AGENT_ACTIVITY_TTL_MS = 10 * 60_000;

type OwnActivity = Pick<
  UserProfile,
  "activity" | "longestRunSeconds" | "longestRunDate" | "favouriteThisWeek" | "totalTokens" | "outputTokens"
>;

let cached: { userId: string; readAt: number; request: Promise<OwnActivity> } | null = null;

// The cache holds one principal's activity; a sign-out, account switch, or
// impersonation change must never serve it to the next principal.
registerAuthenticatedStateReset("own-agent-activity", () => {
  cached = null;
});

function readOwnActivity(userId: string): Promise<OwnActivity> {
  const now = Date.now();
  if (cached && cached.userId === userId && now - cached.readAt < OWN_AGENT_ACTIVITY_TTL_MS) return cached.request;
  const request = getUserProfile(userId).then(({ profile }) => ({
    activity: profile.activity,
    longestRunSeconds: profile.longestRunSeconds,
    longestRunDate: profile.longestRunDate,
    favouriteThisWeek: profile.favouriteThisWeek,
    totalTokens: profile.totalTokens,
    outputTokens: profile.outputTokens,
  }));
  cached = { userId, readAt: now, request };
  // A failed read must not be served for the rest of the window.
  request.catch(() => {
    if (cached?.request === request) cached = null;
  });
  return request;
}

/**
 * The signed-in user's agent activity for the Recents widget. `status` is
 * `error` when the read failed; the widget then steps aside instead of nagging.
 */
export function useOwnAgentActivity(userId: string | null): {
  status: "loading" | "ready" | "error";
  data: OwnActivity | null;
} {
  const [state, setState] = useState<{ userId: string; data: OwnActivity | null; failed: boolean } | null>(null);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    readOwnActivity(userId).then(
      (data) => {
        if (!cancelled) setState({ userId, data, failed: false });
      },
      () => {
        if (!cancelled) setState({ userId, data: null, failed: true });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [userId]);

  if (!userId || state === null || state.userId !== userId) return { status: "loading", data: null };
  return state.failed ? { status: "error", data: null } : { status: "ready", data: state.data };
}
