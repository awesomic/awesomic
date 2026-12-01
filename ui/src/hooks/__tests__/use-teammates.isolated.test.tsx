import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AuthUser } from "../../api/auth";
import * as teamsApi from "../../api/teams";
import { useAuthStore } from "../../stores/auth-store";
import { resetLiveAuthenticatedState } from "../../stores/authenticated-state-registry";
import { refreshTeamMembers, type TeamRosterPerson, useTeamRoster } from "../use-teammates";

// Runs in its own process in the per-file UI sweep because sibling hook suites
// replace the auth store module, which would leak into this one.
describe("useTeamRoster", () => {
  let root: Root | null = null;
  let roster: readonly TeamRosterPerson[] = [];
  const spies: Array<{ mockRestore: () => void }> = [];

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    for (const spy of spies.splice(0)) spy.mockRestore();
    useAuthStore.setState({ user: null });
    refreshTeamMembers();
  });

  function member(id: string): teamsApi.TeamMember {
    return { id, name: id, email: `${id}@x.test`, role: "member", avatarUrl: null, joinedAt: "2026-01-01" };
  }

  function Probe() {
    roster = useTeamRoster();
    return null;
  }

  test("an invalidated roster is read again by every mounted reader, and a sign-out drops it", async () => {
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
    let members = [member("ann")];
    const read = spyOn(teamsApi, "getTeamMembers").mockImplementation(async () => ({ members }));
    spies.push(read);
    refreshTeamMembers();
    useAuthStore.setState({ user: { id: "me", teamId: "team-1" } as AuthUser });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    root = createRoot(container);
    await act(async () => root?.render(createElement(Probe)));
    expect(roster.map((entry) => entry.id)).toEqual(["ann"]);
    expect(read).toHaveBeenCalledTimes(1);

    // Bo joins; this client removed nobody, so the cache would keep serving Ann alone.
    members = [member("ann"), member("bo")];
    await act(async () => refreshTeamMembers("team-1"));
    expect(roster.map((entry) => entry.id)).toEqual(["ann", "bo"]);
    expect(read).toHaveBeenCalledTimes(2);

    // Another team's invalidation leaves this team's read cached.
    await act(async () => refreshTeamMembers("team-2"));
    expect(read).toHaveBeenCalledTimes(2);

    // Principal retirement (sign-out, account switch) drops the cached read too.
    await act(async () => resetLiveAuthenticatedState());
    expect(read).toHaveBeenCalledTimes(3);
  });
});
