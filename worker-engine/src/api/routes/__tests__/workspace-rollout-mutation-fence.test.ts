import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  withProjectWorkspaceChatAttachmentLease,
  withProjectWorkspaceRolloutMutationFence,
} from "../workspace-rollout-mutation-fence";

const PROJECT_ID = "00000000-0000-4000-8000-000000000001";

describe("Files/folders shared-workspace mutation fence", () => {
  test("keeps workspace-native applied projects read-only so Files cannot diverge from canonical bytes", async () => {
    let invoked = false;
    const handler = withProjectWorkspaceRolloutMutationFence(
      poolWithState("applied", "native_project", true),
      async () => {
        invoked = true;
        return new Response(null, { status: 204 });
      },
    );

    await expect(handler(new Request("http://test/files/x"), context())).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE",
      statusCode: 409,
    });
    expect(invoked).toBe(false);
  });

  test("rejects a Files edit before mutation so the next chat reads the exact canonical bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-native-files-fence-"));
    const canonicalPath = join(root, "nested.txt");
    await writeFile(canonicalPath, "CANONICAL_FROM_CHAT_A\n");
    try {
      const handler = withProjectWorkspaceRolloutMutationFence(
        poolWithState("applied", "native_project", true),
        async () => {
          await writeFile(canonicalPath, "DIVERGED_FROM_FILES_UI\n");
          return new Response(null, { status: 204 });
        },
      );

      await expect(handler(new Request("http://test/files/x/text"), context())).rejects.toMatchObject({
        code: "PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE",
        statusCode: 409,
      });
      expect(await readFile(canonicalPath, "utf8")).toBe("CANONICAL_FROM_CHAT_A\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keeps migrated applied projects fail-closed", async () => {
    let invoked = false;
    const handler = withProjectWorkspaceRolloutMutationFence(
      poolWithState("applied", "migrated_project", true),
      async () => {
        invoked = true;
        return new Response(null, { status: 204 });
      },
    );

    await expect(handler(new Request("http://test/files/x"), context())).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
      statusCode: 409,
    });
    expect(invoked).toBe(false);
  });

  test("returns the typed convergence blocker in enabled mode without invoking the mutation", async () => {
    let invoked = false;
    const handler = withProjectWorkspaceRolloutMutationFence(poolWithState("enabled"), async () => {
      invoked = true;
      return new Response(null, { status: 204 });
    });
    await expect(handler(new Request("http://test/files/x"), context())).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE",
      statusCode: 409,
    });
    expect(invoked).toBe(false);
  });

  test("admits a terminal flag-off workspace", async () => {
    const handler = withProjectWorkspaceRolloutMutationFence(
      poolWithState("rolled_back"),
      async () => new Response(null, { status: 204 }),
    );
    expect((await handler(new Request("http://test/files/x"), context())).status).toBe(204);
  });

  test("blocks quiesced mutations with the rollout admission code", async () => {
    const handler = withProjectWorkspaceRolloutMutationFence(
      poolWithState("quiesced"),
      async () => new Response(null, { status: 204 }),
    );
    await expect(handler(new Request("http://test/files/x"), context())).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
      statusCode: 409,
    });
  });

  test("admits only the dedicated attachment projection in enabled mode", async () => {
    let invoked = false;
    const response = await withProjectWorkspaceChatAttachmentLease(
      poolWithState("enabled"),
      PROJECT_ID,
      async (_client, workspaceModelEnabled) => {
        invoked = true;
        expect(workspaceModelEnabled).toBe(true);
        return new Response(null, { status: 204 });
      },
    );
    expect(response.status).toBe(204);
    expect(invoked).toBe(true);
  });

  test("keeps attachment projection blocked during quiesce", async () => {
    let invoked = false;
    await expect(
      withProjectWorkspaceChatAttachmentLease(poolWithState("quiesced"), PROJECT_ID, async () => {
        invoked = true;
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED", statusCode: 409 });
    expect(invoked).toBe(false);
  });

  /**
   * Deletion is exempt from the shared-mode refusal because it writes no path.
   * The refusal exists for mutations that move a file within the tree: those
   * changed `name`/`parent_folder_id` without `metadata.source_path`, and a
   * later scan then re-inserted the stale path or soft-deleted the user's row.
   * A delete moves nothing, mirrors itself into the workspace, and is protected
   * from revival by `workspace_delete_authority`.
   */
  test("admits a delete on a workspace-native project, since deletion writes no path", async () => {
    let invoked = false;
    const handler = withProjectWorkspaceRolloutMutationFence(
      poolWithState("applied", "native_project", true),
      async () => {
        invoked = true;
        return new Response(null, { status: 204 });
      },
      { allowUnderWorkspaceModel: true },
    );

    const response = await handler(new Request("http://test/files/x", { method: "DELETE" }), context());

    expect(invoked).toBe(true);
    expect(response.status).toBe(204);
  });

  test("still fails an exempt route closed while the project is mid-migration", async () => {
    let invoked = false;
    const handler = withProjectWorkspaceRolloutMutationFence(
      poolWithState("applied", "migrated_project", true),
      async () => {
        invoked = true;
        return new Response(null, { status: 204 });
      },
      { allowUnderWorkspaceModel: true },
    );

    await expect(handler(new Request("http://test/files/x", { method: "DELETE" }), context())).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
      statusCode: 409,
    });
    expect(invoked).toBe(false);
  });

  test("refuses a path-writing route on the same project, so the exemption stays scoped", async () => {
    let invoked = false;
    const handler = withProjectWorkspaceRolloutMutationFence(
      poolWithState("applied", "native_project", true),
      async () => {
        invoked = true;
        return new Response(null, { status: 204 });
      },
    );

    await expect(handler(new Request("http://test/files/x", { method: "PATCH" }), context())).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE",
      statusCode: 409,
    });
    expect(invoked).toBe(false);
  });
});

function poolWithState(
  state: string,
  origin: "migrated_project" | "native_project" = "migrated_project",
  workspaceModelEnabled: boolean = state === "enabled",
): PgPool {
  const client = {
    query: async (sql: string) => {
      if (sql.includes("FROM projects")) return { rows: [{ workspace_model_enabled: workspaceModelEnabled }] };
      if (sql.includes("project_workspace_rollout_state")) {
        return {
          rows: [
            {
              project_id: PROJECT_ID,
              operation_id: "00000000-0000-4000-8000-000000000002",
              cohort_key: "manual",
              origin,
              state,
            },
          ],
        };
      }
      return { rows: [] };
    },
    release() {},
  };
  return { connect: async () => client } as unknown as PgPool;
}

function context(): ProjectAccessContext {
  return {
    projectId: PROJECT_ID,
    teamId: "00000000-0000-4000-8000-000000000003",
    userId: "00000000-0000-4000-8000-000000000004",
    userRole: "admin",
    accessRole: "owner",
  } as unknown as ProjectAccessContext;
}
