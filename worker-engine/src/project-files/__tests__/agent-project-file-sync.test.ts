import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import {
  isSyncableWorkspacePath,
  loadProjectFileSyncScope,
  type PreparedProjectFileCopy,
  type ProjectFileSyncScope,
  prepareProjectFileCopiesForAgent,
  requireCurrentProjectEditAccess,
  requireCurrentProjectViewAccess,
  sanitizeDestinationDir,
  writeProjectFileCopiesToWorkspace,
} from "../agent-project-file-sync.ts";

const tempDirs: string[] = [];

const SCOPE_SESSION = "88888888-8888-4888-8888-888888888888";
const SCOPE_TASK = "77777777-7777-4777-8777-777777777777";
const SCOPE_TURN = "66666666-6666-4666-8666-666666666666";
const TURN_AUTHOR = "33333333-3333-4333-8333-333333333333";

/** A chat whose turn was sent by TURN_AUTHOR, who has no membership in the chat's team. */
function scopePool(authorId: string | null): PgPool {
  return {
    query: async (sql: string) => {
      if (/FROM agent_messages/.test(sql)) {
        return {
          rows: [
            {
              id: SCOPE_TURN,
              session_id: SCOPE_SESSION,
              task_id: SCOPE_TASK,
              role: "user",
              message_type: "message",
              content: {
                type: "message",
                role: "user",
                text: "Copy the logo",
                ...(authorId ? { author: { id: authorId, email: "a@example.test", name: "A" } } : {}),
              },
            },
          ],
        };
      }
      if (/FROM users u/.test(sql)) return { rows: [{ user_role: "user", team_role: null }] };
      return {
        rows: [
          {
            session_id: SCOPE_SESSION,
            task_id: SCOPE_TASK,
            team_id: "22222222-2222-4222-8222-222222222222",
            project_id: "11111111-1111-4111-8111-111111111111",
            cwd_path: null,
          },
        ],
      };
    },
  } as unknown as PgPool;
}

test("project-file scope acts as the turn's author and preserves a missing team membership", async () => {
  const loaded = await loadProjectFileSyncScope(scopePool(TURN_AUTHOR), {
    sessionId: SCOPE_SESSION,
    messageId: SCOPE_TURN,
  });
  expect(loaded.actorUserId).toBe(TURN_AUTHOR);
  expect(loaded.actorTeamRole).toBeNull();
});

describe("project-file access for a chat whose creator left its team", () => {
  // A team-visible project of the chat's team: any current member may view and edit it.
  const accessPool = {
    query: async (sql: string) => {
      if (sql.includes("FROM projects")) {
        return {
          rows: [
            {
              team_id: "22222222-2222-4222-8222-222222222222",
              visibility: "team",
              default_access: "edit",
              created_by: "44444444-4444-4444-8444-444444444444",
            },
          ],
        };
      }
      if (sql.includes("FROM project_collaborators")) return { rows: [] };
      // The member's team group rule: in no group.
      if (sql.includes("AS viewer_scope")) return { rows: [{ viewer_scope: "team" }] };
      if (sql.includes("AS has_project_team_membership")) {
        return { rows: [{ has_project_team_membership: false, has_task_as_creator: false }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  } as unknown as PgPool;
  const scope = (actorTeamRole: ProjectFileSyncScope["actorTeamRole"]): ProjectFileSyncScope => ({
    sessionId: null,
    taskId: "77777777-7777-4777-8777-777777777777",
    teamId: "22222222-2222-4222-8222-222222222222",
    projectId: "11111111-1111-4111-8111-111111111111",
    actorUserId: "33333333-3333-4333-8333-333333333333",
    actorUserRole: "user",
    actorTeamRole,
  });

  test("a current member reaches the team project", async () => {
    await expect(requireCurrentProjectEditAccess(accessPool, scope("member"))).resolves.toBe(
      "11111111-1111-4111-8111-111111111111",
    );
  });

  test("a creator no longer in the chat's team gets no team access through it", async () => {
    await expect(requireCurrentProjectViewAccess(accessPool, scope(null))).rejects.toThrow();
    await expect(requireCurrentProjectEditAccess(accessPool, scope(null))).rejects.toThrow();
  });
});

test("project-file scope refuses a turn with no signed-in author", async () => {
  await expect(
    loadProjectFileSyncScope(scopePool(null), { sessionId: SCOPE_SESSION, messageId: SCOPE_TURN }),
  ).rejects.toMatchObject({
    statusCode: 403,
    code: "FORBIDDEN",
    message: expect.stringContaining("signed-in teammate"),
  });
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "somic-project-files-"));
  tempDirs.push(dir);
  return dir;
}

function file(fileId: string, suggestedPath: string, text: string): PreparedProjectFileCopy {
  return {
    fileId,
    sourceProjectId: "11111111-1111-4111-8111-111111111111",
    sourceProjectName: "Brand Book",
    sourceName: suggestedPath.split("/").at(-1) ?? suggestedPath,
    suggestedPath,
    mimeType: "text/plain",
    sizeBytes: text.length,
    content: new TextEncoder().encode(text),
  };
}

describe("project-file sync path guards", () => {
  test("allows ordinary folder names and rejects hidden, traversal, and secret-like paths", () => {
    expect(isSyncableWorkspacePath("project-sync/brand-book/logo.png")).toBe(true);
    expect(isSyncableWorkspacePath("references/brand-book/logo.png")).toBe(true);
    expect(isSyncableWorkspacePath("imports/brand-book/logo.png")).toBe(true);
    expect(isSyncableWorkspacePath("../outside.png")).toBe(false);
    expect(isSyncableWorkspacePath("project-sync/.hidden/logo.png")).toBe(false);
    expect(isSyncableWorkspacePath("project-sync/brand-book/.env")).toBe(false);
    expect(isSyncableWorkspacePath("project-sync/brand-book/private.key")).toBe(false);
  });

  test("destination folders can use ordinary names but not hidden or secret-like locations", () => {
    expect(sanitizeDestinationDir("project-sync/Brand Book")).toBe("project-sync/Brand Book");
    expect(sanitizeDestinationDir("references/Brand Book")).toBe("references/Brand Book");
    expect(() => sanitizeDestinationDir("project-sync/.private")).toThrow("destination_dir");
  });
});

describe("writeProjectFileCopiesToWorkspace", () => {
  test("writes copied assets under the workspace and renames conflicts by default", async () => {
    const cwd = await tempWorkspace();
    await mkdir(join(cwd, "project-sync/brand"), { recursive: true });
    await writeFile(join(cwd, "project-sync/brand/logo.txt"), "existing");

    const result = await writeProjectFileCopiesToWorkspace(cwd, [
      file("22222222-2222-4222-8222-222222222222", "project-sync/brand/logo.txt", "new"),
    ]);

    expect(result.skipped).toEqual([]);
    expect(result.written).toMatchObject([{ path: "project-sync/brand/logo (1).txt" }]);
    await expect(readFile(join(cwd, "project-sync/brand/logo (1).txt"), "utf8")).resolves.toBe("new");
    await expect(readFile(join(cwd, "project-sync/brand/logo.txt"), "utf8")).resolves.toBe("existing");
  });

  test("skips unsafe paths instead of writing outside the workspace", async () => {
    const cwd = await tempWorkspace();
    const result = await writeProjectFileCopiesToWorkspace(cwd, [
      file("33333333-3333-4333-8333-333333333333", "../secrets.txt", "nope"),
      file("44444444-4444-4444-8444-444444444444", "project-sync/brand/.env", "nope"),
    ]);

    expect(result.written).toEqual([]);
    expect(result.skipped.map((entry) => entry.reason)).toEqual(["unsafe_destination_path", "unsafe_destination_path"]);
  });

  test("supports explicit skip and overwrite conflict strategies", async () => {
    const cwd = await tempWorkspace();
    await mkdir(join(cwd, "project-sync/brand"), { recursive: true });
    await writeFile(join(cwd, "project-sync/brand/logo.txt"), "existing");

    const skipped = await writeProjectFileCopiesToWorkspace(
      cwd,
      [file("55555555-5555-4555-8555-555555555555", "project-sync/brand/logo.txt", "new")],
      "skip",
    );
    expect(skipped.written).toEqual([]);
    expect(skipped.skipped).toMatchObject([{ reason: "already_exists" }]);

    const overwritten = await writeProjectFileCopiesToWorkspace(
      cwd,
      [file("66666666-6666-4666-8666-666666666666", "project-sync/brand/logo.txt", "new")],
      "overwrite",
    );
    expect(overwritten.written).toMatchObject([{ path: "project-sync/brand/logo.txt" }]);
    await expect(readFile(join(cwd, "project-sync/brand/logo.txt"), "utf8")).resolves.toBe("new");
  });
});

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const TEAM_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const FOLDER_A_ID = "44444444-4444-4444-8444-444444444444";
const FOLDER_B_ID = "55555555-5555-4555-8555-555555555555";
const FILE_A_ID = "66666666-6666-4666-8666-666666666666";
const FILE_B_ID = "77777777-7777-4777-8777-777777777777";

function twoFolderCopyScope(): ProjectFileSyncScope {
  return {
    sessionId: null,
    taskId: "88888888-8888-4888-8888-888888888888",
    teamId: TEAM_ID,
    projectId: PROJECT_ID,
    actorUserId: USER_ID,
    actorUserRole: "admin",
    actorTeamRole: "owner",
  };
}

function twoFolderCopyPool(): PgPool {
  const query = async (sql: string) => {
    if (sql.includes("team_id, status, visibility, default_access, created_by")) {
      return {
        rows: [{ team_id: TEAM_ID, status: "active", visibility: "team", default_access: "edit", created_by: USER_ID }],
      };
    }
    if (sql.includes("SELECT role FROM project_collaborators")) return { rows: [] };
    if (sql.includes("SELECT id::text, name FROM projects")) {
      return { rows: [{ id: PROJECT_ID, name: "Brand Book" }] };
    }
    if (sql.includes("WITH RECURSIVE folder_paths")) {
      return {
        rows: [
          { id: FOLDER_A_ID, path: "images" },
          { id: FOLDER_B_ID, path: "archive/images" },
        ],
      };
    }
    if (sql.includes("FROM project_files") && sql.includes("id = ANY($2::uuid[])")) {
      return {
        rows: [
          {
            id: FILE_A_ID,
            project_id: PROJECT_ID,
            kind: "link",
            name: "spec.md",
            parent_folder_id: FOLDER_A_ID,
            mime_type: null,
            size_bytes: null,
            storage_path: null,
            external_url: "https://example.com/a",
            purpose: null,
            labels: [],
            metadata: {},
            updated_at: null,
          },
          {
            id: FILE_B_ID,
            project_id: PROJECT_ID,
            kind: "link",
            name: "spec.md",
            parent_folder_id: FOLDER_B_ID,
            mime_type: null,
            size_bytes: null,
            storage_path: null,
            external_url: "https://example.com/b",
            purpose: null,
            labels: [],
            metadata: {},
            updated_at: null,
          },
        ],
      };
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  return { query } as unknown as PgPool;
}

describe("prepareProjectFileCopiesForAgent", () => {
  test("keeps both source folders for same-leaf files instead of renaming to 'spec (1).md'", async () => {
    const result = await prepareProjectFileCopiesForAgent(twoFolderCopyPool(), twoFolderCopyScope(), {
      sourceProjectId: PROJECT_ID,
      fileIds: [FILE_A_ID, FILE_B_ID],
      destinationDir: "project-sync/brand-book",
    });

    expect(result.skipped).toEqual([]);
    const suggestedPaths = result.files.map((file) => file.suggestedPath).sort();
    expect(suggestedPaths).toEqual([
      "project-sync/brand-book/archive/images/spec.md",
      "project-sync/brand-book/images/spec.md",
    ]);
  });
});

const ENV_FILE_ID = "99999999-9999-4999-8999-999999999991";
const NPMRC_FILE_ID = "99999999-9999-4999-8999-999999999992";
const LOGO_FILE_ID = "99999999-9999-4999-8999-999999999993";
const AWS_CREDENTIALS_FILE_ID = "99999999-9999-4999-8999-999999999994";
const GITIGNORE_FILE_ID = "99999999-9999-4999-8999-999999999995";
const LONG_KEY_FILE_ID = "99999999-9999-4999-8999-999999999996";
const AWS_FOLDER_ID = "99999999-9999-4999-8999-99999999999a";
// 121 characters: past the 120-character cleanup cut, which used to leave `….pe`.
const LONG_KEY_NAME = `${"a".repeat(117)}.pem`;

function linkRow(id: string, name: string, parentFolderId: string | null = null) {
  return {
    id,
    project_id: PROJECT_ID,
    kind: "link",
    name,
    parent_folder_id: parentFolderId,
    mime_type: null,
    size_bytes: null,
    storage_path: null,
    external_url: `https://example.com/${id}`,
    purpose: null,
    labels: [],
    metadata: {},
    updated_at: null,
  };
}

function dotfileCopyPool(): PgPool {
  const base = twoFolderCopyPool();
  const query = async (sql: string, params?: unknown[]) => {
    if (sql.includes("WITH RECURSIVE folder_paths")) return { rows: [{ id: AWS_FOLDER_ID, path: ".aws" }] };
    if (sql.includes("FROM project_files") && sql.includes("id = ANY($2::uuid[])")) {
      return {
        rows: [
          linkRow(ENV_FILE_ID, ".env"),
          linkRow(NPMRC_FILE_ID, ".npmrc"),
          linkRow(AWS_CREDENTIALS_FILE_ID, "credentials", AWS_FOLDER_ID),
          linkRow(GITIGNORE_FILE_ID, ".gitignore"),
          linkRow(LONG_KEY_FILE_ID, LONG_KEY_NAME),
          linkRow(LOGO_FILE_ID, "logo.md"),
        ],
      };
    }
    return base.query(sql, params);
  };
  return { query } as unknown as PgPool;
}

describe("prepareProjectFileCopiesForAgent keeps the source file's real name", () => {
  test("a hidden or secret-looking file is skipped instead of renamed past the guard", async () => {
    const result = await prepareProjectFileCopiesForAgent(dotfileCopyPool(), twoFolderCopyScope(), {
      sourceProjectId: PROJECT_ID,
      fileIds: [ENV_FILE_ID, NPMRC_FILE_ID, AWS_CREDENTIALS_FILE_ID, GITIGNORE_FILE_ID, LONG_KEY_FILE_ID, LOGO_FILE_ID],
      destinationDir: "project-sync/brand-book",
    });

    expect(result.files.map((file) => file.suggestedPath)).toEqual(["project-sync/brand-book/logo.md"]);
    expect(result.skipped).toEqual([
      { fileId: ENV_FILE_ID, name: ".env", reason: "unsafe_destination_path" },
      { fileId: NPMRC_FILE_ID, name: ".npmrc", reason: "unsafe_destination_path" },
      { fileId: AWS_CREDENTIALS_FILE_ID, name: "credentials", reason: "unsafe_destination_path" },
      { fileId: GITIGNORE_FILE_ID, name: ".gitignore", reason: "unsafe_destination_path" },
      { fileId: LONG_KEY_FILE_ID, name: LONG_KEY_NAME, reason: "unsafe_destination_path" },
    ]);
  });
});
