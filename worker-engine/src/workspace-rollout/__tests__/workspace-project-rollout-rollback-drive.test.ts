import { afterEach, describe, expect, test } from "bun:test";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { rollbackWorkspaceProjectRollout } from "../workspace-project-rollout-apply.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const operationId = "22222222-2222-4222-8222-222222222222";

// User job: an operator rolls back a project's shared-workspace rollout. On a
// project VM project the tree lives on the Drive, and rollback would rebuild it
// from the stale host folder, so it is refused before any write.
describe("rollbackWorkspaceProjectRollout on a Drive project", () => {
  afterEach(() => configureDriveWriteThrough(null));

  test("refuses with a clear error and writes nothing", async () => {
    configureDriveWriteThrough({
      access: createFakeProjectDriveAccess().access,
      isProjectOnDrive: async () => true,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => {},
      proxyOrigin: "https://worker.somic.test",
    });
    const queries: string[] = [];
    const pool = {
      async query(sql: string) {
        queries.push(sql);
        if (sql.includes("FROM project_workspace_rollout_state")) {
          return { rows: [{ project_id: projectId, operation_id: operationId, state: "enabled" }] };
        }
        return { rows: [] };
      },
    };

    await expect(
      rollbackWorkspaceProjectRollout({ pool: pool as never, projectId, operationId }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_ON_DRIVE", statusCode: 409 });
    expect(queries).toHaveLength(1);
  });
});
