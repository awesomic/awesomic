import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool, withTx } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createProjectsRoutes } from "@/api/routes/projects.ts";
import { createSidebarNavigationRoutes } from "@/api/routes/sidebar-navigation.ts";
import { createTaskStore } from "@/api/task-db.ts";
import { ConnectCursor } from "@/connect/cursor.ts";
import { externalPrincipal } from "@/connect/principal.ts";
import { ChatsService } from "@/connect/services/chats.ts";

const available = await isDbReachable();
describe.skipIf(!available)("legacy lists exclude conversation kinds before pagination", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });
  test("board/Recents search and pagination contain only the legacy task", async () => {
    await withTx(pool, async (client) => {
      const owner = randomUUID(),
        team = randomUUID(),
        project = randomUUID();
      const agent = randomUUID(),
        group = randomUUID(),
        dm = randomUUID(),
        thread = randomUUID(),
        root = randomUUID();
      await client.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Legacy filter',$1::text)", [team]);
      await client.query("INSERT INTO users(id,email,password_hash,name,team_id) VALUES($1,$2,'x','Filter owner',$3)", [
        owner,
        `${owner}@test.local`,
        team,
      ]);
      await client.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,'owner')", [team, owner]);
      await client.query(
        "INSERT INTO projects(id,team_id,name,slug,created_by) VALUES($1::uuid,$2,'Legacy filter',$1::text,$3)",
        [project, team, owner],
      );
      await client.query(
        `INSERT INTO tasks(id,title,status,team_id,created_by,project_id,kind,dm_key)
        VALUES($1,'Needle legacy','completed',$4,$5,$6,'agent',NULL),
              ($2,'Needle group','completed',$4,$5,$6,'group_chat',NULL),
              ($3,'Needle DM','completed',$4,$5,NULL,'dm',$7)`,
        [agent, group, dm, team, owner, project, `${owner}:${owner}`],
      );
      await client.query(
        "INSERT INTO chat_messages(id,task_id,kind,body,author_user_id) VALUES($1,$2,'message','Root',$3)",
        [root, group, owner],
      );
      await client.query(
        `INSERT INTO tasks(id,title,status,team_id,created_by,project_id,kind,parent_task_id,root_message_id)
        VALUES($1,'Needle thread','completed',$2,$3,$4,'thread',$5,$6)`,
        [thread, team, owner, project, group, root],
      );
      const store = createTaskStore(client as never);
      const filter = {
        teamId: team,
        orCreatedBy: owner,
        viewer: { userId: owner, userRole: "user", teamId: team, teamRole: "owner" },
      };
      expect((await store.list(filter)).map((row) => row.id)).toEqual([agent]);
      expect((await store.list({ ...filter, search: "Needle", limit: 1 })).map((row) => row.id)).toEqual([agent]);
      const actor: AuthContext = {
        userId: owner,
        userRole: "user",
        teamId: team,
        teamRole: "owner",
        email: `${owner}@test.local`,
        name: "Filter owner",
        sessionToken: "test",
        teamName: "Legacy filter",
      };
      const navigation = createSidebarNavigationRoutes(client as never);
      const projectChats = await (
        await navigation.listProjectChats(
          new Request(`http://test/sidebar-navigation/projects/${project}/chats?active_task_id=${group}`),
          actor,
        )
      ).json();
      expect(projectChats.chats.map((row: { id: string }) => row.id)).toEqual([agent]);
      const sidebar = await (
        await navigation.list(
          new Request(
            `http://test/sidebar-navigation?expanded_project_ids=${project}&active_project_id=${project}&active_task_id=${thread}`,
          ),
          actor,
        )
      ).json();
      expect(
        sidebar.projects.find((row: { id: string }) => row.id === project)?.chats.map((row: { id: string }) => row.id),
      ).toEqual([agent]);
      const search = await (
        await navigation.search(new Request("http://test/sidebar-navigation/search?q=Needle"), actor)
      ).json();
      expect(
        search.matches.filter((row: { kind: string }) => row.kind === "chat").map((row: { id: string }) => row.id),
      ).toEqual([agent]);
      const principal = externalPrincipal({
        grantId: randomUUID(),
        kind: "personal_key",
        userId: owner,
        teamId: team,
        scopes: new Set(["read"]),
        clientLabel: "Legacy list regression",
      });
      const connect = new ChatsService(client as never, new ConnectCursor(new Uint8Array(32).fill(5)));
      const external = await connect.listChats(principal, { project_id: project, limit: 1 });
      expect(external.items.map((row) => row.id)).toEqual([agent]);
      expect(external.has_more).toBe(false);
      const detail = await (
        await createProjectsRoutes(client as never).getProject(new Request(`http://test/projects/${project}`), {
          ...actor,
          teamId: team,
        })
      ).json();
      expect(Number(detail.stats.task_count)).toBe(1);
    });
  });
});
