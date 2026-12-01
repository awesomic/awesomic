import { expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { hashPassword } from "@/auth/helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { ConnectCursor } from "./cursor.ts";
import { type ConnectError, connectNotFound } from "./errors.ts";
import { externalPrincipal } from "./principal.ts";
import { authorizeExternalChat, ChatsService } from "./services/chats.ts";
import { ProjectFilesService } from "./services/project-files.ts";
import { ProjectsService } from "./services/projects.ts";

const DB_REACHABLE = await isDbReachable();

test.skipIf(!DB_REACHABLE)(
  "L5 read services enforce authorization and stable public pagination in PostgreSQL",
  async () => {
    const pool = await getTestPool();
    const nonce = randomUUID();
    const passwordHash = await hashPassword("test-password");
    const ids = await createFixture(pool, nonce, passwordHash);
    const cursor = new ConnectCursor(randomBytes(32));
    const principal = externalPrincipal({
      grantId: randomUUID(),
      kind: "personal_key",
      userId: ids.owner,
      teamId: ids.ownerTeam,
      scopes: new Set(["read"]),
      clientLabel: "L5 DB",
    });
    const projects = new ProjectsService(pool, cursor);
    const chats = new ChatsService(pool, cursor);
    const storage = fixtureStorage(new TextEncoder().encode("hello 🌍 from Studio"));
    const files = new ProjectFilesService(pool, cursor, storage);

    try {
      const projectIds: string[] = [];
      let projectCursor: string | undefined;
      do {
        const page = await projects.listProjects(principal, { query: `l5-${nonce}`, limit: 1, cursor: projectCursor });
        projectIds.push(...page.items.map(({ id }) => id));
        projectCursor = page.next_cursor ?? undefined;
      } while (projectCursor);
      expect(projectIds).toEqual([ids.sharedProject, ids.ownProject]);
      expect(projectIds).not.toContain(ids.foreignProject);
      expect(projectIds).not.toContain(ids.archivedProject);

      const sameTimestampProjects: string[] = [];
      let sameTimestampProjectCursor: string | undefined;
      do {
        const page = await projects.listProjects(principal, {
          query: `page-${nonce}`,
          limit: 2,
          cursor: sameTimestampProjectCursor,
        });
        sameTimestampProjects.push(...page.items.map(({ id }) => id));
        sameTimestampProjectCursor = page.next_cursor ?? undefined;
      } while (sameTimestampProjectCursor);
      expect(sameTimestampProjects).toHaveLength(ids.paginationProjectIds.length);
      expect(new Set(sameTimestampProjects)).toEqual(new Set(ids.paginationProjectIds));

      const adminForeign = await projects.listProjects(principal, { query: `foreign-${nonce}` });
      expect(adminForeign.items).toEqual([]);
      expect(principal.userRole).toBe("user");

      const listedFiles = await files.listProjectFiles(principal, { project_id: ids.ownProject });
      expect(listedFiles.items).toContainEqual(
        expect.objectContaining({ id: ids.ownFile, path: "src/main.ts", kind: "code" }),
      );
      const literalFolder = await files.listProjectFiles(principal, {
        project_id: ids.ownProject,
        folder: "literal_%",
      });
      expect(literalFolder.items.map(({ id }) => id)).toEqual([ids.literalFolderFile]);
      const read = await files.readProjectFile(principal, {
        project_id: ids.ownProject,
        file_id: ids.ownFile,
        limit: 7,
      });
      expect(read).toMatchObject({ content: "hello 🌍", next_offset: 7, untrusted: true });
      await expect(files.listProjectFiles(principal, { project_id: ids.sharedProject })).resolves.toMatchObject({
        items: [],
      });
      const sameTimestampFiles: string[] = [];
      let sameTimestampFileCursor: string | undefined;
      do {
        const page = await files.listProjectFiles(principal, {
          project_id: ids.paginationProject,
          limit: 2,
          cursor: sameTimestampFileCursor,
        });
        sameTimestampFiles.push(...page.items.map(({ id }) => id));
        sameTimestampFileCursor = page.next_cursor ?? undefined;
      } while (sameTimestampFileCursor);
      expect(sameTimestampFiles).toHaveLength(ids.paginationFileIds.length);
      expect(new Set(sameTimestampFiles)).toEqual(new Set(ids.paginationFileIds));

      const missingFileError = await captureConnectError(() =>
        files.readProjectFile(principal, { project_id: ids.ownProject, file_id: randomUUID() }),
      );
      const foreignFileError = await captureConnectError(() =>
        files.readProjectFile(principal, { project_id: ids.foreignProject, file_id: ids.foreignFile }),
      );
      const mismatchedFileError = await captureConnectError(() =>
        files.readProjectFile(principal, { project_id: ids.ownProject, file_id: ids.foreignFile }),
      );
      expect(foreignFileError).toEqual(missingFileError);
      expect(mismatchedFileError).toEqual(missingFileError);
      expect(missingFileError).toEqual(errorDto(connectNotFound()));
      await expect(files.listProjectFiles(principal, { project_id: ids.foreignProject })).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(files.listProjectFiles(principal, { project_id: ids.inbox })).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(
        files.readProjectFile(principal, { project_id: ids.inbox, file_id: ids.ownFile }),
      ).rejects.toMatchObject({ code: "not_found" });

      const allChats = await chats.listChats(principal, {});
      const allChatIds = allChats.items.map(({ id }) => id);
      expect(allChatIds).toContain(ids.ownNullInboxChat);
      expect(allChatIds).toContain(ids.ownInboxChat);
      expect(allChatIds).toContain(ids.sharedChat);
      expect(allChatIds).toContain(ids.ownChat);
      expect(allChats.items.every((chat) => chat.project_id && chat.project_name)).toBe(true);
      expect(allChatIds).not.toContain(ids.otherInboxChat);
      expect(allChatIds).not.toContain(ids.foreignChat);
      const teammatePrincipal = externalPrincipal({
        grantId: randomUUID(),
        kind: "personal_key",
        userId: ids.teammate,
        teamId: ids.ownerTeam,
        scopes: new Set(["read"]),
        clientLabel: "L5 DB teammate",
      });
      const teammateChats = await chats.listChats(teammatePrincipal, {});
      expect(teammateChats.items.map(({ id }) => id)).not.toContain(ids.teammatePrivateChat);
      expect(allChats.items.find(({ id }) => id === ids.ownChat)?.latest_run).toEqual({
        id: ids.lastUserMessage,
        status: "running",
      });
      expect(allChats.items.find(({ id }) => id === ids.ownNullInboxChat)?.project_id).toBe(ids.inbox);
      await expect(chats.listChats(principal, { project_id: ids.inbox })).resolves.toMatchObject({
        items: [
          expect.objectContaining({ id: ids.ownNullInboxChat }),
          expect.objectContaining({ id: ids.ownInboxChat }),
        ],
      });

      const sameTimestampChats: string[] = [];
      let sameTimestampChatCursor: string | undefined;
      do {
        const page = await chats.listChats(principal, {
          project_id: ids.paginationProject,
          limit: 2,
          cursor: sameTimestampChatCursor,
        });
        sameTimestampChats.push(...page.items.map(({ id }) => id));
        sameTimestampChatCursor = page.next_cursor ?? undefined;
      } while (sameTimestampChatCursor);
      expect(sameTimestampChats).toHaveLength(ids.paginationChatIds.length);
      expect(new Set(sameTimestampChats)).toEqual(new Set(ids.paginationChatIds));
      await expect(chats.getChat(principal, { chat_id: ids.sharedChat })).resolves.toMatchObject({
        chat: { id: ids.sharedChat },
        messages: [],
      });
      await expect(authorizeExternalChat(pool, principal, ids.sharedChat)).resolves.toMatchObject({
        projectId: ids.sharedProject,
      });

      const latest = await chats.getChat(principal, { chat_id: ids.ownChat });
      expect(latest.messages).toHaveLength(20);
      expect(latest.messages.map(({ text }) => text)).toEqual(
        Array.from({ length: 20 }, (_, index) => `public message ${index + 6}`),
      );
      expect(latest.messages[0]?.role).toBe("assistant");
      expect(latest.messages[1]).toMatchObject({ role: "user", agent_run_id: ids.messageIds[6] });
      expect(JSON.stringify(latest)).not.toContain("PRIVATE_PROVIDER_SENTINEL");
      expect(latest.next_cursor).toBeString();

      const earlier = await chats.getChat(principal, {
        chat_id: ids.ownChat,
        cursor: latest.next_cursor ?? undefined,
      });
      expect(earlier.messages.map(({ text }) => text)).toEqual(
        Array.from({ length: 5 }, (_, index) => `public message ${index + 1}`),
      );
      expect(earlier.next_cursor).toBeNull();

      const missingChatError = await captureConnectError(() => chats.getChat(principal, { chat_id: randomUUID() }));
      for (const chatId of [ids.otherInboxChat, ids.foreignChat]) {
        expect(await captureConnectError(() => chats.getChat(principal, { chat_id: chatId }))).toEqual(
          missingChatError,
        );
      }
    } finally {
      await destroyFixture(pool, ids);
    }
  },
);

type FixtureIds = Awaited<ReturnType<typeof createFixture>>;

async function createFixture(pool: PgPool, nonce: string, passwordHash: string) {
  const ownerTeam = await insertId(pool, "INSERT INTO teams (name, slug) VALUES ($1, $2) RETURNING id", [
    "L5 Owner Team",
    `l5-owner-${nonce}`,
  ]);
  const foreignTeam = await insertId(pool, "INSERT INTO teams (name, slug) VALUES ($1, $2) RETURNING id", [
    "L5 Foreign Team",
    `l5-foreign-${nonce}`,
  ]);
  const owner = await insertId(
    pool,
    `INSERT INTO users (email, password_hash, name, email_verified, team_id, role)
     VALUES ($1, $2, 'L5 Admin', TRUE, $3, 'admin') RETURNING id`,
    [`l5-owner-${nonce}@example.test`, passwordHash, ownerTeam],
  );
  const teammate = await insertId(
    pool,
    `INSERT INTO users (email, password_hash, name, email_verified, team_id, role)
     VALUES ($1, $2, 'L5 Teammate', TRUE, $3, 'user') RETURNING id`,
    [`l5-teammate-${nonce}@example.test`, passwordHash, ownerTeam],
  );
  const foreign = await insertId(
    pool,
    `INSERT INTO users (email, password_hash, name, email_verified, team_id, role)
     VALUES ($1, $2, 'L5 Foreign', TRUE, $3, 'user') RETURNING id`,
    [`l5-foreign-${nonce}@example.test`, passwordHash, foreignTeam],
  );
  await pool.query(
    // The owner also belongs to the foreign team (current team elsewhere): a share needs that membership.
    `INSERT INTO memberships (user_id, team_id, role)
     VALUES ($1, $2, 'member'), ($3, $2, 'member'), ($4, $5, 'owner'), ($1, $5, 'member')`,
    [owner, ownerTeam, teammate, foreign, foreignTeam],
  );

  const ownProject = await insertProject(pool, {
    teamId: ownerTeam,
    creator: owner,
    name: `l5-${nonce}-own`,
    slug: `l5-${nonce}-own`,
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const sharedProject = await insertProject(pool, {
    teamId: foreignTeam,
    creator: foreign,
    name: `l5-${nonce}-shared`,
    slug: `l5-${nonce}-shared`,
    updatedAt: "2026-01-02T00:00:00.000Z",
  });
  const foreignProject = await insertProject(pool, {
    teamId: foreignTeam,
    creator: foreign,
    name: `foreign-${nonce}`,
    slug: `foreign-${nonce}`,
    updatedAt: "2026-01-03T00:00:00.000Z",
  });
  const archivedProject = await insertProject(pool, {
    teamId: ownerTeam,
    creator: owner,
    name: `l5-${nonce}-archived`,
    slug: `l5-${nonce}-archived`,
    updatedAt: "2026-01-04T00:00:00.000Z",
    status: "archived",
  });
  const paginationProjectIds: string[] = [];
  for (let index = 0; index < 6; index += 1) {
    paginationProjectIds.push(
      await insertProject(pool, {
        teamId: ownerTeam,
        creator: owner,
        name: `page-${nonce}-${index}`,
        slug: `page-${nonce}-${index}`,
        updatedAt: "2026-01-05T00:00:00.000123Z",
      }),
    );
  }
  const paginationProject = paginationProjectIds[0];
  if (!paginationProject) throw new Error("L5 DB fixture did not create a pagination project");
  await pool.query(
    "INSERT INTO project_collaborators (project_id, user_id, role, added_by) VALUES ($1, $2, 'viewer', $3)",
    [sharedProject, owner, foreign],
  );
  const inbox = await scalarId(pool, "SELECT id::text FROM projects WHERE team_id = $1 AND kind = 'inbox'", [
    ownerTeam,
  ]);

  const ownFile = await insertFile(pool, ownProject, "src/main.ts", "text/typescript", "own-storage");
  const literalFolderFile = await insertFile(pool, ownProject, "literal_%/inside.txt", "text/plain", "literal-storage");
  await insertFile(pool, ownProject, "literal-xx/outside.txt", "text/plain", "wildcard-storage");
  const foreignFile = await insertFile(pool, foreignProject, "foreign.txt", "text/plain", "foreign-storage");
  const paginationFileIds: string[] = [];
  for (let index = 0; index < 6; index += 1) {
    paginationFileIds.push(
      await insertFile(
        pool,
        paginationProject,
        `page-${index}.txt`,
        "text/plain",
        `page-storage-${index}`,
        "2026-01-06T00:00:00.000123Z",
      ),
    );
  }

  const ownChat = await insertTask(pool, {
    teamId: ownerTeam,
    creator: owner,
    projectId: ownProject,
    title: "Own chat",
    updatedAt: "2026-02-01T00:00:00.000Z",
  });
  const teammatePrivateChat = await insertTask(pool, {
    teamId: ownerTeam,
    creator: teammate,
    projectId: ownProject,
    title: "Removed collaborator task",
    updatedAt: "2026-02-01T00:30:00.000Z",
  });
  const sharedChat = await insertTask(pool, {
    teamId: foreignTeam,
    creator: foreign,
    projectId: sharedProject,
    title: "Shared chat",
    updatedAt: "2026-02-02T00:00:00.000Z",
  });
  const foreignChat = await insertTask(pool, {
    teamId: foreignTeam,
    creator: foreign,
    projectId: foreignProject,
    title: "Foreign chat",
    updatedAt: "2026-02-05T00:00:00.000Z",
  });
  const ownInboxChat = await insertTask(pool, {
    teamId: ownerTeam,
    creator: owner,
    projectId: inbox,
    title: "Own inbox chat",
    updatedAt: "2026-02-03T00:00:00.000Z",
  });
  const otherInboxChat = await insertTask(pool, {
    teamId: ownerTeam,
    creator: teammate,
    projectId: inbox,
    title: "Other inbox chat",
    updatedAt: "2026-02-04T00:00:00.000Z",
  });
  const ownNullInboxChat = await insertTask(pool, {
    teamId: ownerTeam,
    creator: owner,
    projectId: null,
    title: "Own legacy inbox chat",
    updatedAt: "2026-02-06T00:00:00.000Z",
  });
  const paginationChatIds: string[] = [];
  for (let index = 0; index < 6; index += 1) {
    paginationChatIds.push(
      await insertTask(pool, {
        teamId: ownerTeam,
        creator: owner,
        projectId: paginationProject,
        title: `Page chat ${index}`,
        updatedAt: "2026-02-07T00:00:00.000123Z",
      }),
    );
  }

  const session = randomUUID();
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, created_at)
     VALUES ($1, $2, 'claude', '/tmp/l5', 'running', '2026-02-01T00:00:00.000Z')`,
    [session, ownChat],
  );
  const messageIds: string[] = [];
  for (let index = 1; index <= 25; index += 1) {
    const id = randomUUID();
    messageIds.push(id);
    const role = index % 2 === 1 ? "user" : "assistant";
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, $3, $4, 'message', $5::jsonb, $6::timestamptz)`,
      [
        id,
        session,
        index,
        role,
        JSON.stringify({
          type: "message",
          role,
          text: `public message ${index}`,
          provider_state: "PRIVATE_PROVIDER_SENTINEL",
          executionContext: { secret: "PRIVATE_PROVIDER_SENTINEL" },
        }),
        `2026-02-01T00:${String(index).padStart(2, "0")}:00.000Z`,
      ],
    );
  }
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, 26, 'tool', 'tool_result', $3::jsonb, '2026-02-01T00:26:00.000Z')`,
    [randomUUID(), session, JSON.stringify({ type: "tool_result", content: "PRIVATE_PROVIDER_SENTINEL" })],
  );

  const lastUserMessage = messageIds[24];
  if (!lastUserMessage) throw new Error("L5 DB fixture did not create the expected messages");
  return {
    ownerTeam,
    foreignTeam,
    owner,
    teammate,
    foreign,
    ownProject,
    sharedProject,
    foreignProject,
    archivedProject,
    paginationProjectIds,
    paginationProject,
    inbox,
    ownFile,
    literalFolderFile,
    foreignFile,
    paginationFileIds,
    ownChat,
    teammatePrivateChat,
    sharedChat,
    foreignChat,
    ownInboxChat,
    otherInboxChat,
    ownNullInboxChat,
    paginationChatIds,
    session,
    messageIds,
    lastUserMessage,
  };
}

async function insertProject(
  pool: PgPool,
  input: { teamId: string; creator: string; name: string; slug: string; updatedAt: string; status?: string },
) {
  return insertId(
    pool,
    `INSERT INTO projects (team_id, name, slug, visibility, status, created_by, updated_at)
     VALUES ($1, $2, $3, 'private', $4, $5, $6) RETURNING id`,
    [input.teamId, input.name, input.slug, input.status ?? "active", input.creator, input.updatedAt],
  );
}

async function insertFile(
  pool: PgPool,
  projectId: string,
  path: string,
  mimeType: string,
  storagePath: string,
  updatedAt?: string,
) {
  const parts = path.split("/");
  const name = parts.pop();
  if (!name) throw new Error("L5 DB fixture file path needs a name");
  let parentFolderId: string | null = null;
  for (const folder of parts) {
    parentFolderId = await insertId(
      pool,
      `INSERT INTO project_folders (project_id, parent_folder_id, name)
       VALUES ($1, $2, $3) RETURNING id`,
      [projectId, parentFolderId, folder],
    );
  }
  return insertId(
    pool,
    `INSERT INTO project_files
       (project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status, updated_at)
     VALUES ($1, $2, 'file', $3, $4, 24, $5, 'active', COALESCE($6::timestamptz, now())) RETURNING id`,
    [projectId, parentFolderId, name, mimeType, storagePath, updatedAt ?? null],
  );
}

async function insertTask(
  pool: PgPool,
  input: { teamId: string; creator: string; projectId: string | null; title: string; updatedAt: string },
) {
  return insertId(
    pool,
    `INSERT INTO tasks (title, status, team_id, created_by, project_id, updated_at)
     VALUES ($1, 'draft', $2, $3, $4, $5) RETURNING id`,
    [input.title, input.teamId, input.creator, input.projectId, input.updatedAt],
  );
}

async function insertId(pool: PgPool, sql: string, values: readonly unknown[]): Promise<string> {
  const id = await scalarId(pool, sql, values);
  if (!id) throw new Error("L5 DB fixture insert did not return an id");
  return id;
}

async function scalarId(pool: PgPool, sql: string, values: readonly unknown[]): Promise<string> {
  const result = await pool.query<{ id: string }>(sql, [...values]);
  const id = result.rows[0]?.id;
  if (!id) throw new Error("L5 DB fixture query did not return an id");
  return id;
}

function fixtureStorage(bytes: Uint8Array): StorageDriver {
  return {
    kind: "local",
    async head() {
      return { size: bytes.byteLength, etag: "fixture-v1", contentType: "text/plain" };
    },
    async getStream() {
      return new Blob([Uint8Array.from(bytes).buffer]).stream();
    },
  } as unknown as StorageDriver;
}

async function captureConnectError(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    return errorDto(error as ConnectError);
  }
  throw new Error("expected ConnectError");
}

function errorDto(error: ConnectError) {
  return { code: error.code, message: error.message, retryable: error.retryable };
}

async function destroyFixture(pool: PgPool, ids: FixtureIds): Promise<void> {
  await pool.query("DELETE FROM tasks WHERE id = ANY($1::uuid[])", [
    [
      ids.ownChat,
      ids.sharedChat,
      ids.foreignChat,
      ids.ownInboxChat,
      ids.otherInboxChat,
      ids.ownNullInboxChat,
      ...ids.paginationChatIds,
    ],
  ]);
  await pool.query("DELETE FROM projects WHERE id = ANY($1::uuid[])", [
    [ids.ownProject, ids.sharedProject, ids.foreignProject, ids.archivedProject, ...ids.paginationProjectIds],
  ]);
  await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [[ids.owner, ids.teammate, ids.foreign]]);
  await pool.query("DELETE FROM teams WHERE id = ANY($1::uuid[])", [[ids.ownerTeam, ids.foreignTeam]]);
}
