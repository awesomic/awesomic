import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import {
  LIST_DELETED_FILES_TOOL_SCHEMA,
  MAX_DELETED_FILES_PAGE_SIZE,
  PROJECT_FILE_DELETE_TOOL_SCHEMA,
  PROJECT_FILE_RESTORE_TOOL_SCHEMA,
  PROJECT_FOLDER_DELETE_TOOL_SCHEMA,
  PROJECT_FOLDER_RESTORE_TOOL_SCHEMA,
} from "../agent-project-file-organize-tool-schemas.ts";

describe("shared project-file mutation tool schemas", () => {
  test("binds delete to the complete inspected fingerprint", () => {
    const schema = z.object(PROJECT_FILE_DELETE_TOOL_SCHEMA);
    const valid = {
      file_id: "11111111-1111-4111-8111-111111111111",
      name: "approved.txt",
      size_bytes: 12,
      sha256: "a".repeat(64),
      current_version: 2,
    };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, sha256: undefined }).success).toBe(false);
    expect(schema.safeParse({ ...valid, current_version: undefined }).success).toBe(false);
    expect(PROJECT_FILE_DELETE_TOOL_SCHEMA.current_version.description).toContain(
      "never pass null when the row has a version",
    );
  });

  test("requires restore to carry the exact tombstone receipt", () => {
    const schema = z.object(PROJECT_FILE_RESTORE_TOOL_SCHEMA);
    const fileId = "11111111-1111-4111-8111-111111111111";

    const deletedAt = new Date(Date.now() - 86_400_000).toISOString();

    expect(schema.safeParse({ file_id: fileId, expected_deleted_at: deletedAt }).success).toBe(true);
    expect(schema.safeParse({ file_id: fileId }).success).toBe(false);
  });

  test("binds a folder delete to the inspected folder fingerprint", () => {
    const schema = z.object(PROJECT_FOLDER_DELETE_TOOL_SCHEMA);
    const folderId = "33333333-3333-4333-8333-333333333333";

    expect(schema.safeParse({ folder_id: folderId, fingerprint: "b".repeat(64) }).success).toBe(true);
    expect(schema.safeParse({ folder_id: folderId }).success).toBe(false);
    expect(schema.safeParse({ folder_id: folderId, fingerprint: "not-a-hash" }).success).toBe(false);
  });

  test("binds a folder restore to the exact deletion it inspected", () => {
    const schema = z.object(PROJECT_FOLDER_RESTORE_TOOL_SCHEMA);
    const folderId = "33333333-3333-4333-8333-333333333333";

    expect(
      schema.safeParse({ folder_id: folderId, expected_deleted_at: "2026-10-07 12:00:00.123456+00" }).success,
    ).toBe(true);
    expect(schema.safeParse({ folder_id: folderId }).success).toBe(false);
  });

  test("list_deleted_files admits an over-cap page size and states the cap in words", () => {
    const schema = z.object(LIST_DELETED_FILES_TOOL_SCHEMA);

    expect(schema.safeParse({ limit: 200 }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ limit: "200" }).success).toBe(false);
    expect(schema.safeParse({ cursor: "x".repeat(501) }).success).toBe(false);
    expect(LIST_DELETED_FILES_TOOL_SCHEMA.limit.description).toContain(`at most ${MAX_DELETED_FILES_PAGE_SIZE}`);
  });
});
