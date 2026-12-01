import { describe, expect, test } from "bun:test";
import { createProjectsRoutes } from "../../routes/projects.ts";
import {
  evictRemovedMemberChats,
  MemberChatEvictionError,
  stopProjectPreviewForRemoval,
} from "../evict-removed-member-chats.ts";

const PROJECT = "00000000-0000-4000-8000-0000000000c3";
const MEMBER = "00000000-0000-4000-8000-0000000000e1";
const T1 = "00000000-0000-4000-8000-0000000000a1";
const T2 = "00000000-0000-4000-8000-0000000000a2";

function poolReturning(rows: Array<{ task_id: string; sandbox_name: string | null; session_ids: string[] }>) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    pool: {
      query: async (sql: string, params: unknown[]) => {
        // The member has no browser data here; the browser cleanup has its own suite.
        if (/browser_(logins|profiles|history)/.test(sql)) return { rows: [] };
        calls.push({ sql, params });
        return { rows };
      },
    } as never,
  };
}

describe("evictRemovedMemberChats", () => {
  test("evicts the removed member's chats on their own VM and on the project's shared VM", async () => {
    const { pool, calls } = poolReturning([
      { task_id: T1, sandbox_name: `chat-${T1}`, session_ids: ["s1", "s2"] },
      // A project-mode chat never stores the shared VM name: it is derived from the project.
      { task_id: T2, sandbox_name: null, session_ids: ["s3"] },
    ]);
    const evicted: unknown[] = [];
    const previewStops: string[] = [];
    const count = await evictRemovedMemberChats(
      pool,
      { projectId: PROJECT, userId: MEMBER },
      async (input) => {
        evicted.push(input);
      },
      async (projectId) => {
        previewStops.push(projectId);
      },
      null,
      async () => {},
    );
    expect(count).toBe(2);
    // The project's preview stops too, whoever started it.
    expect(previewStops).toEqual([PROJECT]);
    expect(calls[0]?.params).toEqual([PROJECT, MEMBER]);
    expect(calls[0]?.sql).toContain("t.project_id = $1 AND t.created_by = $2");
    expect(calls[0]?.sql).not.toContain("sandbox_name IS NOT NULL");
    expect(evicted).toEqual([
      { taskId: T1, projectId: PROJECT, sandboxName: `chat-${T1}`, sessionIds: ["s1", "s2"] },
      { taskId: T1, projectId: PROJECT, sandboxName: `pvm-${PROJECT}`, sessionIds: ["s1", "s2"] },
      { taskId: T2, projectId: PROJECT, sandboxName: `pvm-${PROJECT}`, sessionIds: ["s3"] },
    ]);
  });

  test("one unreachable VM does not stop the others or fail the removal", async () => {
    const { pool } = poolReturning([
      { task_id: T1, sandbox_name: `chat-${T1}`, session_ids: ["s1"] },
      { task_id: T2, sandbox_name: `chat-${T2}`, session_ids: ["s2"] },
    ]);
    const seen: string[] = [];
    const removal = evictRemovedMemberChats(
      pool,
      { projectId: PROJECT, userId: MEMBER },
      async (input) => {
        seen.push(input.sandboxName);
        if (input.sandboxName === `chat-${T1}`) throw new Error("unreachable");
      },
      async () => {},
    );
    // Every VM is still tried, then the removal fails closed so the owner can retry.
    await expect(removal).rejects.toBeInstanceOf(MemberChatEvictionError);
    await expect(removal).rejects.toMatchObject({ statusCode: 503 });
    expect(seen).toEqual([`chat-${T1}`, `pvm-${PROJECT}`, `chat-${T2}`, `pvm-${PROJECT}`]);
  });

  test("a preview that could not be stopped fails the removal, so the owner retries", async () => {
    const { pool } = poolReturning([{ task_id: T1, sandbox_name: null, session_ids: ["s1"] }]);
    const removal = evictRemovedMemberChats(
      pool,
      { projectId: PROJECT, userId: MEMBER },
      async () => {},
      async () => {
        throw new Error("VM did not answer");
      },
    );
    await expect(removal).rejects.toBeInstanceOf(MemberChatEvictionError);
  });

  test("chats that ran on this machine are evicted by Linux user, and a failed eviction fails the removal", async () => {
    const { pool } = poolReturning([
      { task_id: T1, sandbox_name: null, session_ids: ["s1", "s2"] },
      { task_id: T2, sandbox_name: null, session_ids: ["s3"] },
    ]);
    const hostEvicted: (readonly string[])[] = [];
    await evictRemovedMemberChats(
      pool,
      { projectId: PROJECT, userId: MEMBER },
      async () => {},
      async () => {},
      null,
      async (sessionIds) => void hostEvicted.push(sessionIds),
    );
    expect(hostEvicted).toEqual([["s1", "s2", "s3"]]);
    const failing = evictRemovedMemberChats(
      pool,
      { projectId: PROJECT, userId: MEMBER },
      async () => {},
      async () => {},
      null,
      async () => {
        throw new Error("kill timed out");
      },
    );
    await expect(failing).rejects.toBeInstanceOf(MemberChatEvictionError);
  });
});

describe("stopProjectPreviewForRemoval", () => {
  function fakeDrive() {
    const events: string[] = [];
    const lease = { release: async () => void events.push("release") };
    return {
      events,
      openDrive: async () => {
        events.push("open");
        return lease as never;
      },
      clearRecord: async () => void events.push("clear"),
    };
  }

  test("a running VM is stopped in one root command; the Drive is not opened", async () => {
    const drive = fakeDrive();
    await stopProjectPreviewForRemoval(PROJECT, { stopAppLane: async () => "evicted", ...drive });
    expect(drive.events).toEqual([]);
  });

  test("a sleeping VM still forgets the preview, so the next wake does not start it again", async () => {
    const drive = fakeDrive();
    await stopProjectPreviewForRemoval(PROJECT, { stopAppLane: async () => "not_running", ...drive });
    expect(drive.events).toEqual(["open", "clear", "release"]);
  });

  test("a project off the shared VM has no record; a failed clear still releases and fails the removal", async () => {
    await stopProjectPreviewForRemoval(PROJECT, {
      stopAppLane: async () => "not_running",
      openDrive: async () => null,
    });
    const drive = fakeDrive();
    await expect(
      stopProjectPreviewForRemoval(PROJECT, {
        stopAppLane: async () => "not_running",
        openDrive: drive.openDrive,
        clearRecord: async () => {
          throw new Error("VM did not answer");
        },
      }),
    ).rejects.toThrow("VM did not answer");
    expect(drive.events).toEqual(["open", "release"]);
  });
});

describe("removing a project member", () => {
  test("stops the member's chats before the membership is deleted", async () => {
    const source = await Bun.file(new URL("../../routes/projects.ts", import.meta.url)).text();
    const body = source.slice(source.indexOf("async function deleteCollaborator("));
    const evict = body.indexOf("await evictRemovedMemberChats(");
    expect(evict).toBeGreaterThan(0);
    expect(evict).toBeLessThan(body.indexOf("DELETE FROM project_collaborators"));
  });
});

describe("removing someone who is no longer a member", () => {
  const OWNER = "00000000-0000-4000-8000-0000000000f1";
  const TEAM = "00000000-0000-4000-8000-0000000000f2";
  const owner = {
    userId: OWNER,
    email: "owner@example.com",
    name: "Owner",
    userRole: "user",
    sessionToken: "session",
    teamId: TEAM,
    teamName: "Team",
    teamRole: "member",
  };
  const project = {
    id: PROJECT,
    team_id: TEAM,
    name: "Launch",
    slug: "launch",
    description: null,
    visibility: "team",
    default_access: "edit",
    kind: "standard",
    status: "active",
    cover_image_path: null,
    workspace_model_enabled: false,
    created_by: OWNER,
    created_by_name: "Owner",
    created_at: "2026-04-26T10:00:00Z",
    updated_at: "2026-04-26T10:00:00Z",
    archived_at: null,
    collaborator_role: null,
  };

  /** The membership row is already gone; `chats` are the ones the user left in the project. */
  function removeFormerMember(chats: Array<{ task_id: string; sandbox_name: string | null; session_ids: string[] }>) {
    const sweeps: string[] = [];
    const previewStops: string[] = [];
    const query = async (sql: string) => {
      if (sql.includes("SELECT id, team_id, status, visibility")) return { rows: [project] };
      if (sql.includes("FROM projects p") && sql.includes("WHERE p.id = $1")) return { rows: [project] };
      if (sql.includes("FROM project_collaborators")) return { rows: [] };
      if (sql.includes("SELECT 1 FROM tasks t")) return { rows: chats.length > 0 ? [{ "?column?": 1 }] : [] };
      if (sql.includes("array_agg(s.id")) {
        sweeps.push(sql);
        return { rows: chats };
      }
      return { rows: [] };
    };
    const routes = createProjectsRoutes({ query } as never, undefined, {
      evictChatSessions: async () => {},
      stopProjectPreview: async (projectId) => void previewStops.push(projectId),
    });
    const response = routes.deleteCollaborator(
      new Request(`http://x/projects/${PROJECT}/collaborators/${MEMBER}`, { method: "DELETE" }),
      owner as never,
    );
    return { response, sweeps, previewStops };
  }

  test("with no chats here it is not found, and the project computer and its preview are left alone", async () => {
    const removal = removeFormerMember([]);
    await expect(removal.response).rejects.toThrow("not found");
    // No sweep ran, so nothing could stop the preview or wake the project computer.
    expect(removal.sweeps).toEqual([]);
    expect(removal.previewStops).toEqual([]);
  });

  test("with chats left by a failed last sweep it finishes them and stops the preview", async () => {
    const removal = removeFormerMember([{ task_id: T1, sandbox_name: null, session_ids: ["s1"] }]);
    expect((await removal.response).status).toBe(200);
    expect(removal.sweeps).toHaveLength(1);
    expect(removal.previewStops).toEqual([PROJECT]);
  });
});
