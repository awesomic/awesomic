import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { type ChatAccessSeed, canEditChat, canOpenChat } from "@/projects/chat-access.ts";
import { getChatDetail } from "./detail.ts";
import { listConnectableGroupProjects, setGroupProject } from "./group-project.ts";
import { createGroupChat, GroupMembersNotInTeamError, type MemberChangeEvent, renameGroupChat } from "./groups.ts";
import { addGroupMembers, removeGroupMember } from "./members.ts";
import { listChatMessages, loadChatForPerson, sendChatMessage } from "./messages.ts";
import { listChatPeople, listGroupPeople } from "./people.ts";

// Real rows; skips without a database (REQUIRE_DB=1 turns the skip into a failure).
const DB_AVAILABLE = await isDbReachable();

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
const team = randomUUID(),
  otherTeam = randomUUID(),
  project = randomUUID(),
  foreignProject = randomUUID();
const owner = randomUUID(),
  editor = randomUUID(),
  talent = randomUUID(),
  outsider = randomUUID(),
  removedTalent = randomUUID();
const allUsers = [owner, editor, talent, outsider, removedTalent];
const ctx = (userId: string): AuthContext => ({
  userId,
  email: `${userId}@test.local`,
  name: "Person",
  userRole: "user",
  sessionToken: "test",
  teamId: team,
  teamName: "Group tests",
  teamRole: userId === owner ? "owner" : "member",
});

describe.skipIf(!DB_AVAILABLE)("groups-members-people (real PostgreSQL)", () => {
  beforeAll(async () => {
    await pool.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Group tests',$1::text)", [team]);
    for (const id of allUsers) {
      await pool.query("INSERT INTO users(id,email,name,team_id,job_title) VALUES($1,$2,$3,$4,'Designer')", [
        id,
        `${id}@test.local`,
        id === talent ? "Talent viewer" : "Person",
        team,
      ]);
      if (id !== removedTalent)
        await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,$3)", [
          team,
          id,
          id === owner ? "owner" : "member",
        ]);
    }
    await pool.query(
      "INSERT INTO projects(id,team_id,name,slug,created_by,visibility) VALUES($1::uuid,$2,'Private group',$1::text,$3,'private')",
      [project, team, owner],
    );
    await pool.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Other team',$1::text)", [otherTeam]);
    await pool.query(
      "INSERT INTO projects(id,team_id,name,slug,created_by,visibility) VALUES($1::uuid,$2,'Foreign',$1::text,$3,'private')",
      [foreignProject, otherTeam, owner],
    );
    for (const [id, role] of [
      [editor, "editor"],
      [talent, "viewer"],
      [removedTalent, "viewer"],
    ]) {
      await pool.query("INSERT INTO project_collaborators(project_id,user_id,role) VALUES($1,$2,$3)", [
        project,
        id,
        role,
      ]);
    }
    for (const id of [talent, removedTalent]) {
      await pool.query(
        "INSERT INTO marketplace_talent_identities(user_id,marketplace_talent_id,linked_via,linked_by) VALUES($1,$2,'manual',$3)",
        [id, String(BigInt(`0x${id.replaceAll("-", "").slice(0, 12)}`)), owner],
      );
    }
  });
  afterAll(async () => {
    await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM projects WHERE id=ANY($1::uuid[])", [[project, foreignProject]]);
    await pool.query("DELETE FROM memberships WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [allUsers]);
    await pool.query("DELETE FROM teams WHERE id=ANY($1::uuid[])", [[team, otherTeam]]);
    await pool.end();
  });

  const seed = (chatId: string, projectId: string | null): ChatAccessSeed => ({
    id: chatId,
    kind: "group_chat",
    projectId,
    teamId: team,
    createdBy: owner,
    parentTaskId: null,
  });

  describe("team groups", () => {
    test("needs a short title, one to fifty other people and a current team membership", async () => {
      for (const input of [
        { title: " ", memberIds: [editor] },
        { title: "a".repeat(81), memberIds: [editor] },
        { title: "Group", memberIds: [] },
        { title: "Group", memberIds: [owner] },
        { title: "Group", memberIds: Array(51).fill(editor) },
        { title: "Group", memberIds: [editor], projectId: "not-a-uuid" },
      ])
        await expect(createGroupChat(pool, ctx(owner), input)).rejects.toMatchObject({ statusCode: 400 });
      await expect(
        createGroupChat(pool, ctx(removedTalent), { title: "Denied", memberIds: [owner] }),
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    test("rejects people outside the team without partial writes", async () => {
      const stranger = randomUUID();
      const before = await pool.query("SELECT count(*) FROM tasks WHERE team_id=$1", [team]);
      const error = await createGroupChat(pool, ctx(owner), {
        title: "Denied",
        memberIds: [outsider, removedTalent, stranger],
      }).catch((e) => e);
      expect(error).toBeInstanceOf(GroupMembersNotInTeamError);
      expect(error.toJSON().not_in_team).toEqual([removedTalent, stranger]);
      expect((await pool.query("SELECT count(*) FROM tasks WHERE team_id=$1", [team])).rows).toEqual(before.rows);
    });

    test("creates a projectless group with an owner, members and one created line; hints see committed rows", async () => {
      const hints: MemberChangeEvent[] = [];
      const { chat } = await createGroupChat(
        pool,
        ctx(owner),
        { title: " Design review ", memberIds: [talent, talent, outsider] },
        {
          onMemberChange: async (event) => {
            expect(
              (
                await pool.query("SELECT 1 FROM task_members WHERE task_id=$1 AND user_id=$2", [
                  event.chat_id,
                  event.user_id,
                ])
              ).rowCount,
            ).toBe(1);
            hints.push(event);
          },
        },
      );
      expect(chat).toMatchObject({ title: "Design review", projectId: null });
      expect((await pool.query("SELECT team_id,project_id FROM tasks WHERE id=$1", [chat.id])).rows[0]).toEqual({
        team_id: team,
        project_id: null,
      });
      const members = await pool.query("SELECT user_id,role FROM task_members WHERE task_id=$1 ORDER BY role,user_id", [
        chat.id,
      ]);
      expect(members.rows).toEqual([
        ...[talent, outsider].sort().map((user_id) => ({ user_id, role: "member" })),
        { user_id: owner, role: "owner" },
      ]);
      const created = await pool.query(
        "SELECT metadata FROM chat_messages WHERE task_id=$1 AND metadata->>'event'='created'",
        [chat.id],
      );
      expect(created.rows).toEqual([{ metadata: { event: "created", by: owner } }]);
      expect(hints).toHaveLength(3);
      // Only the creator starts with the group read.
      expect((await pool.query("SELECT user_id FROM chat_read_receipts WHERE task_id=$1", [chat.id])).rows).toEqual([
        { user_id: owner },
      ]);
      // Visibility follows group membership in the team, never project access.
      expect(await canOpenChat(pool, seed(chat.id, null), ctx(outsider))).toBe(true);
      expect(await canOpenChat(pool, seed(chat.id, null), ctx(editor))).toBe(false);
      expect(await canEditChat(pool, seed(chat.id, null), ctx(owner))).toBe(false);
    });

    test("a project chosen at creation needs edit access in the same team", async () => {
      await expect(
        createGroupChat(pool, ctx(talent), { title: "Viewer", projectId: project, memberIds: [owner] }),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        createGroupChat(pool, ctx(owner), { title: "Foreign", projectId: foreignProject, memberIds: [editor] }),
      ).rejects.toMatchObject({ statusCode: 404 });
      const { chat } = await createGroupChat(pool, ctx(editor), {
        title: "Connected",
        projectId: project,
        memberIds: [outsider],
      });
      expect(chat.projectId).toBe(project);
      // A member without project access keeps the conversation but cannot run agents in it.
      expect(await canOpenChat(pool, seed(chat.id, project), ctx(outsider))).toBe(true);
      expect(await canEditChat(pool, seed(chat.id, project), ctx(outsider))).toBe(false);
      expect(await canEditChat(pool, seed(chat.id, project), ctx(editor))).toBe(true);
    });

    test("any member adds team people; only the owner removes others; anyone may leave and rejoin", async () => {
      const { chat } = await createGroupChat(pool, ctx(owner), { title: "Members", memberIds: [talent] });
      expect(await addGroupMembers(pool, ctx(talent), chat.id, [talent, outsider, removedTalent])).toEqual({
        added: [outsider],
        already_member: [talent],
        not_in_team: [removedTalent],
      });
      await expect(addGroupMembers(pool, ctx(editor), chat.id, [editor])).rejects.toMatchObject({ statusCode: 403 });
      await expect(removeGroupMember(pool, ctx(talent), chat.id, outsider)).rejects.toMatchObject({ statusCode: 403 });
      await removeGroupMember(pool, ctx(talent), chat.id, talent);
      const events: MemberChangeEvent[] = [];
      expect(
        await addGroupMembers(pool, ctx(owner), chat.id, [talent], {
          onMemberChange: async (e) => {
            events.push(e);
          },
        }),
      ).toEqual({ added: [talent], already_member: [], not_in_team: [] });
      expect(events).toEqual([{ chat_id: chat.id, user_id: talent, op: "add" }]);
      const lines = await pool.query(
        "SELECT metadata->>'event' AS event,count(*)::int AS count FROM chat_messages WHERE task_id=$1 AND metadata->>'user_id'=$2 GROUP BY metadata->>'event'",
        [chat.id, talent],
      );
      expect(lines.rows.find((r) => r.event === "joined")?.count).toBe(2);
      expect(lines.rows.find((r) => r.event === "left")?.count).toBe(1);
      await removeGroupMember(pool, ctx(owner), chat.id, talent);
      await removeGroupMember(pool, ctx(owner), chat.id, talent);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM chat_messages WHERE task_id=$1 AND metadata->>'event'='left'",
            [chat.id],
          )
        ).rows[0].n,
      ).toBe(2);
    });

    test("concurrent re-adds create only one membership transition", async () => {
      const { chat } = await createGroupChat(pool, ctx(owner), { title: "Race", memberIds: [editor] });
      const results = await Promise.all([
        addGroupMembers(pool, ctx(owner), chat.id, [talent]),
        addGroupMembers(pool, ctx(owner), chat.id, [talent]),
      ]);
      expect(results.flatMap((r) => r.added)).toEqual([talent]);
      expect(results.flatMap((r) => r.already_member)).toEqual([talent]);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM chat_messages WHERE task_id=$1 AND metadata->>'event'='joined' AND metadata->>'user_id'=$2",
            [chat.id, talent],
          )
        ).rows[0].n,
      ).toBe(1);
    });

    test("people are the other members of the viewer's team, Talent included", async () => {
      const people = await listChatPeople(pool, ctx(owner));
      expect(people.map((p) => p.id).sort()).toEqual([editor, talent, outsider].sort());
      expect(people.find((p) => p.id === talent)).toMatchObject({ is_talent: true, job_title: "Designer" });
      await expect(listChatPeople(pool, ctx(removedTalent))).rejects.toMatchObject({ statusCode: 403 });
    });

    test("any member renames the group; empty titles and non-members are refused", async () => {
      const { chat } = await createGroupChat(pool, ctx(owner), { title: "Before", memberIds: [talent] });
      await expect(renameGroupChat(pool, ctx(talent), chat.id, "  After  ")).resolves.toEqual({
        id: chat.id,
        title: "After",
      });
      expect((await pool.query("SELECT title FROM tasks WHERE id=$1", [chat.id])).rows[0]?.title).toBe("After");
      await expect(renameGroupChat(pool, ctx(owner), chat.id, " ")).rejects.toMatchObject({ statusCode: 400 });
      await expect(renameGroupChat(pool, ctx(outsider), chat.id, "Outsider")).rejects.toBeDefined();
    });
  });

  describe("group project", () => {
    test("a member who can edit connects a project; viewers, other teams and non-members cannot", async () => {
      const { chat } = await createGroupChat(pool, ctx(owner), { title: "Agents", memberIds: [editor, talent] });
      await expect(setGroupProject(pool, ctx(talent), chat.id, project)).rejects.toMatchObject({ statusCode: 403 });
      await expect(setGroupProject(pool, ctx(editor), chat.id, foreignProject)).rejects.toMatchObject({
        statusCode: 404,
      });
      await expect(setGroupProject(pool, ctx(outsider), chat.id, project)).rejects.toMatchObject({ statusCode: 404 });
      await expect(setGroupProject(pool, ctx(editor), chat.id, "nope")).rejects.toMatchObject({ statusCode: 400 });
      expect(await setGroupProject(pool, ctx(editor), chat.id, project)).toEqual({
        chatId: chat.id,
        projectId: project,
        changed: true,
      });
      expect(await setGroupProject(pool, ctx(editor), chat.id, project)).toMatchObject({ changed: false });
      expect((await pool.query("SELECT project_id FROM tasks WHERE id=$1", [chat.id])).rows[0].project_id).toBe(
        project,
      );
      const line = await pool.query(
        "SELECT metadata FROM chat_messages WHERE task_id=$1 AND metadata->>'event'='project_connected'",
        [chat.id],
      );
      expect(line.rows).toEqual([
        { metadata: { event: "project_connected", by: editor, project_id: project, project_name: "Private group" } },
      ]);
    });

    test("the picker lists the group team's projects the viewer can edit, even from another current team", async () => {
      const { chat } = await createGroupChat(pool, ctx(owner), { title: "Picker", memberIds: [editor, talent] });
      const seedRow = await loadChatForPerson(pool, ctx(editor), chat.id);
      expect(await listConnectableGroupProjects(pool, ctx(editor), seedRow)).toEqual([
        { id: project, name: "Private group" },
      ]);
      // A viewer-only collaborator can open the group but has nothing to connect.
      expect(await listConnectableGroupProjects(pool, ctx(talent), seedRow)).toEqual([]);
      // Viewing from another current team still lists the group's own team projects, never the viewer's.
      expect(await listConnectableGroupProjects(pool, { ...ctx(editor), teamId: otherTeam }, seedRow)).toEqual([
        { id: project, name: "Private group" },
      ]);
      const dm = { ...seedRow, kind: "dm" };
      await expect(listConnectableGroupProjects(pool, ctx(editor), dm)).rejects.toMatchObject({ statusCode: 404 });
    });

    test("only the group owner or a team admin changes or disconnects a connected project", async () => {
      const { chat } = await createGroupChat(pool, ctx(owner), {
        title: "Switch",
        projectId: project,
        memberIds: [editor],
      });
      await expect(setGroupProject(pool, ctx(editor), chat.id, null)).rejects.toMatchObject({ statusCode: 403 });
      expect(await setGroupProject(pool, ctx(owner), chat.id, null)).toMatchObject({ projectId: null, changed: true });
      expect(
        (
          await pool.query(
            "SELECT metadata->>'event' AS event FROM chat_messages WHERE task_id=$1 AND kind='system' ORDER BY created_at DESC,id LIMIT 1",
            [chat.id],
          )
        ).rows[0].event,
      ).toBe("project_disconnected");
      // Disconnected again, so any member who can edit may connect it.
      expect(await setGroupProject(pool, ctx(editor), chat.id, project)).toMatchObject({ changed: true });
    });

    test("an archived project counts as none: any member reconnects, and the header shows no project", async () => {
      const gone = randomUUID();
      await pool.query(
        "INSERT INTO projects(id,team_id,name,slug,created_by,status) VALUES($1::uuid,$2,'Gone',$1::text,$3,'archived')",
        [gone, team, owner],
      );
      try {
        const { chat } = await createGroupChat(pool, ctx(owner), { title: "Stuck", memberIds: [editor] });
        await pool.query("UPDATE tasks SET project_id=$2 WHERE id=$1", [chat.id, gone]);
        expect((await getChatDetail(pool, ctx(editor), chat.id)).project).toBeNull();
        // A plain member (not a moderator) may connect a live project in the archived one's place.
        expect(await setGroupProject(pool, ctx(editor), chat.id, project)).toMatchObject({ changed: true });
      } finally {
        await pool.query("DELETE FROM tasks WHERE project_id=$1", [gone]);
        await pool.query("DELETE FROM projects WHERE id=$1", [gone]);
      }
    });

    test("files keep showing after the group connects another project", async () => {
      const other = randomUUID();
      const file = randomUUID();
      await pool.query(
        "INSERT INTO projects(id,team_id,name,slug,created_by) VALUES($1::uuid,$2,'Other',$1::text,$3)",
        [other, team, owner],
      );
      await pool.query(
        `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
         VALUES($1,$2,'file','brief.pdf','application/pdf',12,$3,'active',$4)`,
        [file, project, `test/${file}`, owner],
      );
      try {
        const { chat } = await createGroupChat(pool, ctx(owner), {
          title: "Files",
          projectId: project,
          memberIds: [editor],
        });
        const { message } = await sendChatMessage(pool, ctx(owner), chat.id, {
          id: randomUUID(),
          body: "Brief attached",
          attachments: [{ file_id: file }],
        });
        await setGroupProject(pool, ctx(owner), chat.id, other);
        const listed = (await listChatMessages(pool, ctx(owner), chat.id)).messages.find(
          (row) => row.id === message.id,
        );
        expect(listed?.attachments?.map((row) => row.id)).toEqual([file]);
      } finally {
        await pool.query("DELETE FROM project_files WHERE id=$1", [file]);
        await pool.query("DELETE FROM tasks WHERE project_id=$1", [other]);
        await pool.query("DELETE FROM projects WHERE id=$1", [other]);
      }
    });

    test("a private project's thread and files stay closed to group members who cannot see the project", async () => {
      const file = randomUUID();
      await pool.query(
        `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
         VALUES($1,$2,'file','plan.pdf','application/pdf',12,$3,'active',$4)`,
        [file, project, `test/${file}`, owner],
      );
      try {
        // outsider is in the team but not a collaborator of the private project; editor is.
        const { chat } = await createGroupChat(pool, ctx(owner), {
          title: "Private work",
          projectId: project,
          memberIds: [editor, outsider],
        });
        const { message } = await sendChatMessage(pool, ctx(owner), chat.id, {
          id: randomUUID(),
          body: "Plan attached",
          attachments: [{ file_id: file }],
        });
        const thread = (
          await pool.query<{ id: string }>(
            `INSERT INTO tasks(kind,parent_task_id,root_message_id,project_id,team_id,created_by,title,agent_provider)
             VALUES('thread',$1,$2,$3,$4,$5,'Plan','claude') RETURNING id`,
            [chat.id, message.id, project, team, owner],
          )
        ).rows[0]?.id as string;
        const threadSeed: ChatAccessSeed = {
          id: thread,
          kind: "thread",
          projectId: project,
          teamId: team,
          createdBy: owner,
          parentTaskId: chat.id,
        };
        expect(await canOpenChat(pool, seed(chat.id, project), ctx(outsider))).toBe(true);
        expect(await canOpenChat(pool, threadSeed, ctx(outsider))).toBe(false);
        expect(await canOpenChat(pool, threadSeed, ctx(editor))).toBe(true);
        const seen = (who: string) =>
          listChatMessages(pool, ctx(who), chat.id).then((page) => page.messages.find((row) => row.id === message.id));
        expect((await seen(outsider))?.attachments ?? []).toEqual([]);
        expect((await seen(outsider))?.thread ?? null).toBeNull();
        expect((await seen(editor))?.attachments?.map((row) => row.id)).toEqual([file]);
        expect((await seen(editor))?.thread?.id).toBe(thread);
      } finally {
        await pool.query("DELETE FROM project_files WHERE id=$1", [file]);
      }
    });

    test("teammates' emails follow the team scope: a member who sees only their own work gets names only", async () => {
      const group = randomUUID();
      await pool.query("INSERT INTO team_groups(id,team_id,name,viewer_scope) VALUES($1,$2,'Own work',$3)", [
        group,
        team,
        "own",
      ]);
      await pool.query("UPDATE memberships SET group_id=$1 WHERE team_id=$2 AND user_id=$3", [group, team, outsider]);
      try {
        const people = await listChatPeople(pool, ctx(outsider));
        expect(people.length).toBeGreaterThan(0);
        expect(people.every((person) => person.email === null && person.name)).toBe(true);
        expect((await listChatPeople(pool, ctx(owner))).every((person) => person.email)).toBe(true);
      } finally {
        await pool.query("UPDATE memberships SET group_id=NULL WHERE team_id=$1 AND user_id=$2", [team, outsider]);
        await pool.query("DELETE FROM team_groups WHERE id=$1", [group]);
      }
    });

    test("a group's address book is its own team's, for members only", async () => {
      const { chat } = await createGroupChat(pool, ctx(owner), { title: "Book", memberIds: [talent] });
      const people = await listGroupPeople(pool, ctx(talent), {
        id: chat.id,
        kind: "group_chat",
        projectId: null,
        teamId: team,
        createdBy: owner,
        parentTaskId: null,
      });
      expect(people.map((p) => p.id).sort()).toEqual([owner, editor, outsider].sort());
      await expect(
        listGroupPeople(pool, ctx(editor), {
          id: chat.id,
          kind: "group_chat",
          projectId: null,
          teamId: team,
          createdBy: owner,
          parentTaskId: null,
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    test("leaving the team closes the group even for a member", async () => {
      const { chat } = await createGroupChat(pool, ctx(owner), { title: "Leavers", memberIds: [outsider] });
      expect(await canOpenChat(pool, seed(chat.id, null), ctx(outsider))).toBe(true);
      await pool.query("DELETE FROM memberships WHERE team_id=$1 AND user_id=$2", [team, outsider]);
      try {
        expect(await canOpenChat(pool, seed(chat.id, null), ctx(outsider))).toBe(false);
      } finally {
        await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,'member')", [team, outsider]);
      }
    });
  });
});
