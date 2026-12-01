import { afterAll, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";

// Controllable reads: each call answers from `nextAnswer`, so a test can fail one and succeed the retry.
type Answer =
  | { ok: true; members: { id: string; name: string; email: string; avatarUrl: null }[] }
  | { ok: false }
  | { pending: true };
let nextAnswer: Answer = { ok: true, members: [] };
const realTeams = { ...(await import("@/api/teams")) };
mock.module("@/api/teams", () => ({
  ...realTeams,
  getTeamMembers: async () => {
    if ("pending" in nextAnswer) return new Promise(() => {});
    if (!nextAnswer.ok) throw new Error("offline");
    return { members: nextAnswer.members, viewerCanAddToProject: true };
  },
}));
// The real auth store with a seeded viewer: a module mock of it would leak into every later file in the
// shared hooks lane (use-auth-tab-sync reads `useAuthStore.getState`).
const { useAuthStore } = await import("@/stores/auth-store");
function signIn(id: string) {
  useAuthStore.setState({ user: { id, teamId: "team-1" } as never });
}
signIn("me");
afterAll(() => useAuthStore.setState({ user: null } as never));

const { toRosterPeople, useTeammates } = await import("../use-teammates");
const { invalidateTeamRoster } = await import("@/lib/teammate-roster");

const ada = { id: "ada", name: "Ada", email: "ada@x.test", avatarUrl: null };

function mount(projectId: string | null) {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
  let current: ReturnType<typeof useTeammates> | null = null;
  let asked = projectId;
  function Probe() {
    current = useTeammates(asked);
    return null;
  }
  const root = createRoot(document.getElementById("root") as unknown as Element);
  const flush = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
  return {
    async start() {
      act(() => root.render(<Probe />));
      await flush();
    },
    async switchTo(next: string | null) {
      asked = next;
      act(() => root.render(<Probe />));
      await flush();
    },
    async retry() {
      act(() => current?.retry());
      await flush();
    },
    get state() {
      if (!current) throw new Error("hook did not render");
      return current;
    },
    unmount: () => act(() => root.unmount()),
  };
}

describe("useTeammates", () => {
  test("a failed read after a project switch keeps the last list, reports the error, and a retry recovers", async () => {
    nextAnswer = { ok: true, members: [ada] };
    const view = mount("p-1");
    await view.start();
    expect(view.state.status).toBe("ready");
    expect(view.state.fresh).toBe(true);

    nextAnswer = { ok: false };
    await view.switchTo("p-2");
    expect(view.state.status).toBe("error");
    expect(view.state.projectId).toBe("p-1");
    expect(view.state.teammates.map((member) => member.id)).toEqual(["ada"]);

    nextAnswer = { ok: true, members: [ada] };
    await view.retry();
    expect(view.state.status).toBe("ready");
    expect(view.state.projectId).toBe("p-2");
    view.unmount();
  });

  test("a cached roster shows at once but is not fresh until its own read lands; a send invalidates it", async () => {
    nextAnswer = { ok: true, members: [ada] };
    const first = mount("p-3");
    await first.start();
    first.unmount();

    nextAnswer = { pending: true };
    const second = mount("p-3");
    await second.start();
    expect(second.state.status).toBe("ready");
    expect(second.state.fresh).toBe(false);
    second.unmount();

    invalidateTeamRoster("p-3");
    const third = mount("p-3");
    await third.start();
    expect(third.state.status).toBe("loading");
    third.unmount();
  });

  test("another viewer on the same team never sees the previous viewer's cached roster", async () => {
    nextAnswer = { ok: true, members: [ada] };
    const mine = mount("p-4");
    await mine.start();
    mine.unmount();
    signIn("someone-else");
    try {
      nextAnswer = { pending: true };
      const theirs = mount("p-4");
      await theirs.start();
      expect(theirs.state.status).toBe("loading");
      expect(theirs.state.teammates).toEqual([]);
      theirs.unmount();
    } finally {
      signIn("me");
    }
  });
});

describe("toRosterPeople", () => {
  test("names a nameless member by email and keeps email and avatar", () => {
    expect(
      toRosterPeople([
        { id: "u2", name: "  ", email: "designer@x.test", avatarUrl: "a.png" },
        { id: "u3", name: " Ada ", email: "ada@x.test", avatarUrl: null },
      ]),
    ).toEqual([
      { id: "u2", name: "designer@x.test", email: "designer@x.test", avatarUrl: "a.png" },
      { id: "u3", name: "Ada", email: "ada@x.test", avatarUrl: null },
    ]);
  });
});
