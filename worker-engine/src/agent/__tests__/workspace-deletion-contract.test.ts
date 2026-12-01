import { describe, expect, test } from "bun:test";
import {
  readWorkspaceDeleteAuthority,
  readWorkspaceSyncOrigin,
  WORKSPACE_DELETE_AUTHORITY,
  WORKSPACE_DELETE_AUTHORITY_METADATA_KEY,
  WORKSPACE_SYNC_SOURCE_KINDS,
} from "../workspace-deletion-contract.ts";

describe("workspace deletion metadata contract", () => {
  test("pins the durable key and accepted authority values", () => {
    expect(WORKSPACE_DELETE_AUTHORITY_METADATA_KEY).toBe("workspace_delete_authority");
    expect(WORKSPACE_DELETE_AUTHORITY).toEqual({
      user: "user",
      workspaceScan: "workspace_scan",
    });
  });

  test("parses JSONB objects and strings while rejecting unknown or malformed values", () => {
    expect(
      readWorkspaceDeleteAuthority({
        [WORKSPACE_DELETE_AUTHORITY_METADATA_KEY]: WORKSPACE_DELETE_AUTHORITY.user,
      }),
    ).toBe(WORKSPACE_DELETE_AUTHORITY.user);
    expect(
      readWorkspaceDeleteAuthority(
        JSON.stringify({
          [WORKSPACE_DELETE_AUTHORITY_METADATA_KEY]: WORKSPACE_DELETE_AUTHORITY.workspaceScan,
        }),
      ),
    ).toBe(WORKSPACE_DELETE_AUTHORITY.workspaceScan);
    expect(readWorkspaceDeleteAuthority({ [WORKSPACE_DELETE_AUTHORITY_METADATA_KEY]: "unknown" })).toBeNull();
    expect(readWorkspaceDeleteAuthority("{")).toBeNull();
  });

  test("parses only a validated workspace-sync producer identity", () => {
    for (const sourceKind of WORKSPACE_SYNC_SOURCE_KINDS) {
      expect(
        readWorkspaceSyncOrigin({
          source_kind: sourceKind,
          task_id: "11111111-1111-4111-8111-111111111111",
          session_id: "22222222-2222-4222-8222-222222222222",
          source_path: "pages/about.html",
        }),
      ).toEqual({
        sourceKind,
        taskId: "11111111-1111-4111-8111-111111111111",
        sessionId: "22222222-2222-4222-8222-222222222222",
        sourcePath: "pages/about.html",
      });
    }
  });

  test("characterizes legacy sync origins without session provenance", () => {
    expect(
      readWorkspaceSyncOrigin({
        source_kind: "legacy_import",
        task_id: "11111111-1111-4111-8111-111111111111",
        source_path: "index.html",
      }),
    ).toEqual({
      sourceKind: "legacy_import",
      taskId: "11111111-1111-4111-8111-111111111111",
      sessionId: null,
      sourcePath: "index.html",
    });
  });

  test("accepts an ordinary project dotfile while rejecting malformed and escaped producer identities", () => {
    const valid = {
      source_kind: "agent_write",
      task_id: "11111111-1111-4111-8111-111111111111",
      session_id: "22222222-2222-4222-8222-222222222222",
      source_path: "pages/about.html",
    };

    expect(readWorkspaceSyncOrigin({ ...valid, source_kind: "upload" })).toBeNull();
    expect(readWorkspaceSyncOrigin({ ...valid, task_id: "not-a-uuid" })).toBeNull();
    expect(readWorkspaceSyncOrigin({ ...valid, session_id: "not-a-uuid" })).toBeNull();
    expect(readWorkspaceSyncOrigin({ ...valid, source_path: "../outside.html" })).toBeNull();
    expect(readWorkspaceSyncOrigin({ ...valid, source_path: "/outside.html" })).toBeNull();
    expect(readWorkspaceSyncOrigin({ ...valid, source_path: ".env" })).toEqual({
      sourceKind: "agent_write",
      taskId: "11111111-1111-4111-8111-111111111111",
      sessionId: "22222222-2222-4222-8222-222222222222",
      sourcePath: ".env",
    });
    expect(readWorkspaceSyncOrigin({ ...valid, source_path: "pages//about.html" })).toBeNull();
  });
});
