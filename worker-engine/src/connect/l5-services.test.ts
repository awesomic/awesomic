import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { TaskConversationRow } from "@/agent/task-conversation-query.ts";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { ConnectCursor } from "./cursor.ts";
import { ConnectError } from "./errors.ts";
import { externalPrincipal } from "./principal.ts";
import { ChatsService } from "./services/chats.ts";
import { ProjectFilesService } from "./services/project-files.ts";
import { listAuthorizedProjectIds } from "./services/projects.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const TEAM = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const FILE = "44444444-4444-4444-8444-444444444444";
const CHAT = "66666666-6666-4666-8666-666666666666";
const principal = externalPrincipal({
  grantId: "55555555-5555-4555-8555-555555555555",
  kind: "personal_key",
  userId: USER,
  teamId: TEAM,
  scopes: new Set(["read"]),
  clientLabel: "Test",
});

function fileService(input: {
  bytes: Uint8Array;
  name?: string;
  path?: string;
  mimeType?: string;
  storageContentType?: string;
  reportedSize?: number;
  onGetStream?: () => void;
}) {
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("FROM memberships")) return { rows: [{ role: "owner" }] };
      if (sql.includes("FROM projects") && sql.includes("WHERE id = $1")) {
        return {
          rows: [
            {
              team_id: TEAM,
              status: "active",
              visibility: "private",
              default_access: "edit",
              created_by: USER,
            },
          ],
        };
      }
      if (sql.includes("FROM project_collaborators")) return { rows: [] };
      if (sql.includes("WITH RECURSIVE folder_paths")) {
        return {
          rows: [
            {
              id: FILE,
              project_id: PROJECT,
              persisted_kind: "file",
              name: input.name ?? "notes.txt",
              path: input.path ?? "notes.txt",
              mime_type: input.mimeType ?? "text/plain",
              size_bytes: input.reportedSize ?? input.bytes.byteLength,
              storage_path: "storage-key",
              external_url: null,
              updated_at: new Date("2026-01-01T00:00:00.000Z"),
            },
          ],
        };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  } as unknown as PgPool;
  const storage = {
    kind: "local",
    head: async () => ({
      size: input.reportedSize ?? input.bytes.byteLength,
      etag: "etag-v1",
      contentType: input.storageContentType ?? input.mimeType ?? "text/plain",
    }),
    getStream: async () => {
      input.onGetStream?.();
      return new Blob([Uint8Array.from(input.bytes).buffer]).stream();
    },
  } as unknown as StorageDriver;
  return new ProjectFilesService(pool, new ConnectCursor(randomBytes(32)), storage);
}

describe("ProjectFilesService", () => {
  test("pages text by Unicode characters and keeps offsets stable", async () => {
    const service = fileService({ bytes: new TextEncoder().encode("a🌍bc") });
    const first = await service.readProjectFile(principal, {
      project_id: PROJECT,
      file_id: FILE,
      limit: 2,
    });
    expect(first).toMatchObject({ content: "a🌍", next_offset: 2, truncated: true, eof: false, untrusted: true });
    const second = await service.readProjectFile(principal, {
      project_id: PROJECT,
      file_id: FILE,
      offset: first.next_offset ?? 0,
      limit: 2,
      file_version: first.file_version,
    });
    expect(second).toMatchObject({ content: "bc", next_offset: 4, truncated: false, eof: true });
  });

  test("returns binary metadata unless base64 was explicit", async () => {
    const bytes = new Uint8Array([0, 1, 2, 3]);
    const service = fileService({ bytes, name: "pixel.png", mimeType: "image/png" });
    await expect(service.readProjectFile(principal, { project_id: PROJECT, file_id: FILE })).resolves.toMatchObject({
      encoding: "binary",
      content: null,
      eof: true,
    });
    await expect(
      service.readProjectFile(principal, { project_id: PROJECT, file_id: FILE, encoding: "base64" }),
    ).resolves.toMatchObject({ encoding: "base64", content: Buffer.from(bytes).toString("base64") });
  });

  test("caps explicit binary reads and excludes private Studio paths", async () => {
    const oversized = fileService({
      bytes: new Uint8Array(),
      name: "large.bin",
      mimeType: "application/octet-stream",
      reportedSize: 256 * 1024 + 1,
    });
    await expect(
      oversized.readProjectFile(principal, { project_id: PROJECT, file_id: FILE, encoding: "base64" }),
    ).rejects.toMatchObject({ code: "content_too_large" });

    for (const path of [".studio/refs/provider.json", "workspace-seed.json", ".opencode/skills/design/SKILL.md"]) {
      const privateFile = fileService({ bytes: new TextEncoder().encode("private"), path });
      await expect(
        privateFile.readProjectFile(principal, { project_id: PROJECT, file_id: FILE }),
      ).rejects.toBeInstanceOf(ConnectError);
    }
  });

  test("streams past a large character offset without retaining the discarded prefix", async () => {
    const prefix = "x".repeat(4 * 1024 * 1024);
    const service = fileService({ bytes: new TextEncoder().encode(`${prefix}tail`) });
    await expect(
      service.readProjectFile(principal, {
        project_id: PROJECT,
        file_id: FILE,
        offset: prefix.length,
        limit: 4,
        file_version: "etag-v1",
      }),
    ).resolves.toMatchObject({ content: "tail", next_offset: prefix.length + 4, eof: true });
  });

  test("rejects out-of-range offsets and oversized text before opening storage", async () => {
    const outOfRange = fileService({ bytes: new TextEncoder().encode("small") });
    await expect(
      outOfRange.readProjectFile(principal, {
        project_id: PROJECT,
        file_id: FILE,
        offset: 5,
        file_version: "etag-v1",
      }),
    ).rejects.toMatchObject({ code: "content_too_large" });

    let opened = false;
    const oversized = fileService({
      bytes: new Uint8Array(),
      reportedSize: 5 * 1024 * 1024 + 1,
      onGetStream: () => {
        opened = true;
      },
    });
    await expect(oversized.readProjectFile(principal, { project_id: PROJECT, file_id: FILE })).rejects.toMatchObject({
      code: "content_too_large",
    });
    expect(opened).toBe(false);
  });

  test("refuses base64 for text and scrubs tokens split across requested windows", async () => {
    const token = "awsk_abcdefghijklmnopqrstuvwxyz";
    const content = `prefix ${token} suffix`;
    const service = fileService({ bytes: new TextEncoder().encode(content) });
    await expect(
      service.readProjectFile(principal, { project_id: PROJECT, file_id: FILE, encoding: "base64" }),
    ).rejects.toMatchObject({ code: "content_too_large" });

    const split = await service.readProjectFile(principal, {
      project_id: PROJECT,
      file_id: FILE,
      offset: 12,
      limit: 8,
      file_version: "etag-v1",
    });
    expect(split.content).toBe("[REDACTED_CONNECT_TOKEN]");
    expect(split.content).not.toContain(token.slice(5));
  });
});

test("project list authorization stays constant-query instead of querying once per project", async () => {
  let queryCount = 0;
  const pool = {
    query: async (sql: string) => {
      queryCount += 1;
      if (sql.includes("SELECT role FROM memberships")) return { rows: [{ role: "member" }] };
      return {
        rows: [
          {
            id: PROJECT,
            team_id: TEAM,
            name: "Team project",
            slug: "team-project",
            description: null,
            updated_at: new Date(0),
            visibility: "team",
            default_access: "view",
            created_by: FILE,
            collaborator_role: null,
            has_task_as_creator: false,
            viewer_scope: "team",
          },
          {
            id: FILE,
            team_id: "66666666-6666-4666-8666-666666666666",
            name: "Shared project",
            slug: "shared-project",
            description: null,
            updated_at: new Date(0),
            visibility: "private",
            default_access: "view",
            created_by: FILE,
            collaborator_role: "viewer",
            has_project_team_membership: true,
            has_task_as_creator: false,
            viewer_scope: "team",
          },
          {
            id: "77777777-7777-4777-8777-777777777777",
            team_id: TEAM,
            name: "Removed collaborator private project",
            slug: "removed-collaborator-private-project",
            description: null,
            updated_at: new Date(0),
            cursor_updated_at: "1970-01-01T00:00:00.000Z",
            visibility: "private",
            default_access: "view",
            created_by: FILE,
            collaborator_role: null,
            has_task_as_creator: true,
            viewer_scope: "team",
          },
          {
            id: "88888888-8888-4888-8888-888888888888",
            team_id: "99999999-9999-4999-8999-999999999999",
            name: "Foreign orphan project",
            slug: "foreign-orphan-project",
            description: null,
            updated_at: new Date(0),
            cursor_updated_at: "1970-01-01T00:00:00.000Z",
            visibility: "private",
            default_access: "view",
            created_by: FILE,
            collaborator_role: null,
            has_project_team_membership: true,
            has_task_as_creator: true,
            viewer_scope: "team",
          },
        ],
      };
    },
  } as unknown as PgPool;

  expect(await listAuthorizedProjectIds(pool, principal)).toEqual([
    PROJECT,
    FILE,
    "88888888-8888-4888-8888-888888888888",
  ]);
  expect(queryCount).toBe(2);
});

test("get_chat stops after four raw pages and returns a cursor at the scan point", async () => {
  const pool = {
    query: async (sql: string) => {
      if (sql.includes("FROM memberships")) return { rows: [{ role: "owner" }] };
      if (sql.includes("SELECT t.created_by::text")) {
        return { rows: [{ created_by: USER, team_id: TEAM, project_id: PROJECT, project_kind: "project" }] };
      }
      if (sql.includes("FROM project_collaborators")) return { rows: [] };
      if (sql.includes("FROM projects")) {
        return { rows: [{ team_id: TEAM, visibility: "private", default_access: "view", created_by: USER }] };
      }
      if (sql.includes("SELECT t.id::text")) {
        return {
          rows: [
            {
              id: CHAT,
              project_id: PROJECT,
              project_name: "Project",
              title: "Chat",
              status: "draft",
              latest_run_id: null,
              latest_run_status: null,
              created_at: new Date(0),
              updated_at: new Date(0),
            },
          ],
        };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  } as unknown as PgPool;
  let scans = 0;
  const loadConversationRows = async () => {
    scans += 1;
    const row: TaskConversationRow = {
      id: `77777777-7777-4777-8777-${String(scans).padStart(12, "0")}`,
      sessionId: "88888888-8888-4888-8888-888888888888",
      sessionCreatedAt: new Date(0),
      epochIndex: 0,
      seq: scans,
      role: "tool",
      messageType: "tool_result",
      content: { type: "tool_result", content: "private" },
      parentId: null,
      subagentId: null,
      createdAt: new Date(0),
      pairedToolResultContent: null,
      settlement: null,
    };
    return { rows: [row], hasMore: true, nextCursor: "unused" };
  };
  const service = new ChatsService(pool, new ConnectCursor(randomBytes(32)), loadConversationRows as never);

  const page = await service.getChat(principal, { chat_id: CHAT, limit: 1 });
  expect(scans).toBe(4);
  expect(page.messages).toEqual([]);
  expect(page.has_more).toBe(true);
  expect(page.next_cursor).toBeString();
});
