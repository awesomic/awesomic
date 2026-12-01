import { afterEach, describe, expect, it, mock } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { ApiError } = await import("../client");
const { getTeamMembers, getTeamSettings, removeMember, setMemberSpendLimit, updateTeamSettings } = await import(
  "../teams"
);

function mockFetch(body: unknown): typeof fetch {
  return mock(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(body),
    } as Response),
  ) as unknown as typeof fetch;
}

describe("teams API", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.localStorage.clear();
  });

  it("returns team members after converting the API response to camel case", async () => {
    globalThis.fetch = mockFetch({
      members: [
        {
          id: "22222222-2222-4222-8222-222222222222",
          name: "Ada",
          email: "ada@example.com",
          role: "member",
          avatar_url: null,
          joined_at: "2026-08-06T00:00:00.000Z",
        },
      ],
    });

    await expect(getTeamMembers()).resolves.toEqual({
      members: [
        {
          id: "22222222-2222-4222-8222-222222222222",
          name: "Ada",
          email: "ada@example.com",
          role: "member",
          avatarUrl: null,
          joinedAt: "2026-08-06T00:00:00.000Z",
        },
      ],
    });
  });

  it("reads a project's roster with each member's access, title and group, and whether the viewer can add", async () => {
    const urls: string[] = [];
    globalThis.fetch = mock((url: string) => {
      urls.push(String(url));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            members: [
              {
                id: "22222222-2222-4222-8222-222222222222",
                name: "Ada",
                email: "ada@example.com",
                role: "member",
                avatar_url: null,
                joined_at: "2026-08-06T00:00:00.000Z",
                job_title: "Brand designer",
                group_name: "Design",
                last_assigned_by_me_at: "2026-10-01T00:00:00.000Z",
                project_access: "view",
              },
            ],
            viewer_can_add_to_project: true,
          }),
      } as Response);
    }) as unknown as typeof fetch;

    const result = await getTeamMembers("p 1");

    expect(urls[0]).toContain("/teams/members?project_id=p%201");
    expect(result.viewerCanAddToProject).toBe(true);
    expect(result.members[0]).toMatchObject({
      jobTitle: "Brand designer",
      groupName: "Design",
      lastAssignedByMeAt: "2026-10-01T00:00:00.000Z",
      projectAccess: "view",
    });
  });

  it("rejects a malformed member instead of letting it crash Recents", async () => {
    globalThis.fetch = mockFetch({
      members: [
        {
          name: "Ada",
          email: "ada@example.com",
          role: "member",
          avatar_url: null,
          joined_at: "2026-08-06T00:00:00.000Z",
        },
      ],
    });

    await expect(getTeamMembers()).rejects.toBeInstanceOf(ApiError);
  });

  it("keeps each member's spending limit for the team owner", async () => {
    const member = {
      id: "22222222-2222-4222-8222-222222222222",
      name: "Ada",
      email: "ada@example.com",
      role: "member",
      avatar_url: null,
      joined_at: "2026-08-06T00:00:00.000Z",
    };
    globalThis.fetch = mockFetch({
      members: [
        { ...member, spend_limit: { limit_usd: 30, spent_usd: 34.29, remaining_usd: -4.29 } },
        { ...member, id: "33333333-3333-4333-8333-333333333333", spend_limit: null },
      ],
    });

    const { members } = await getTeamMembers();

    expect(members.map((m) => m.spendLimit)).toEqual([{ limitUsd: 30, spentUsd: 34.29, remainingUsd: -4.29 }, null]);
  });

  it("sends a removed limit as null, so the server clears it rather than ignoring the field", async () => {
    const sent: unknown[] = [];
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ spend_limit: null }) } as Response);
    }) as unknown as typeof fetch;

    await expect(setMemberSpendLimit("22222222-2222-4222-8222-222222222222", null)).resolves.toEqual({
      spendLimit: null,
    });
    expect(sent).toEqual([{ spend_limit_usd: null }]);
  });

  it("reads the team budget and the new-member budget as camelCase", async () => {
    globalThis.fetch = mockFetch({
      team: {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Acme",
        team_budget: { budget_usd: 1000, spent_usd: 230, remaining_usd: 770 },
        new_member_budget_usd: 30,
      },
    });

    const { team } = await getTeamSettings();

    expect(team.teamBudget).toEqual({ budgetUsd: 1000, spentUsd: 230, remainingUsd: 770 });
    expect(team.newMemberBudgetUsd).toBe(30);
  });

  it("sends a cleared new-member budget as null, so the server clears it rather than ignoring the field", async () => {
    const sent: unknown[] = [];
    globalThis.fetch = mock((_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ team: { new_member_budget_usd: null, team_budget: null } }),
      } as Response);
    }) as unknown as typeof fetch;

    const { team } = await updateTeamSettings({ newMemberBudgetUsd: null });

    expect(sent).toEqual([{ new_member_budget_usd: null }]);
    expect(team.newMemberBudgetUsd).toBeNull();
    expect(team.teamBudget).toBeNull();
  });

  it("sends a member removal once and shows the server's retry message", async () => {
    const message =
      "Removed from the team, but 1 running chat could not be stopped yet. Remove this member again to stop them.";
    const fetchMock = mock(() =>
      Promise.resolve({
        ok: false,
        status: 503,
        headers: new Headers(),
        json: () => Promise.resolve({ error: "MemberChatEvictionError", code: "MEMBER_CHAT_EVICTION_FAILED", message }),
      } as Response),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(removeMember("22222222-2222-4222-8222-222222222222")).rejects.toMatchObject({ message });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
