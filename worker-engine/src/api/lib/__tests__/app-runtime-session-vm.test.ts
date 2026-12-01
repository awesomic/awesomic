import { describe, expect, test } from "bun:test";
import type { Pool } from "pg";
import { loadAppRuntimeSessionVm } from "@/api/lib/app-runtime-session-vm.ts";
import { chatSandboxName } from "@/sandbox/chat-sandbox-name.ts";
import { projectVmName } from "@/sandbox/project-vm-name.ts";

const TASK = "10000000-0000-4000-8000-000000000001";
const PROJECT = "20000000-0000-4000-8000-000000000002";
const PROJECT_CWD = `/srv/artifacts/projects/${PROJECT}`;

function db(row: { sandbox_name: string | null; project_id: string | null } | null) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    queries,
    async query(sql: string, params: unknown[]) {
      queries.push({ sql, params });
      return { rows: row ? [row] : [] };
    },
  };
  return pool as unknown as Pick<Pool, "query"> & { queries: typeof queries };
}

describe("loadAppRuntimeSessionVm", () => {
  test("a project-mode session runs on its project's shared VM, never the stored chat VM", async () => {
    const pool = db({ sandbox_name: chatSandboxName(TASK), project_id: PROJECT });
    expect(await loadAppRuntimeSessionVm(pool, { task_id: TASK, cwd_path: PROJECT_CWD })).toEqual({
      sandboxName: projectVmName(PROJECT),
      projectId: PROJECT,
    });
    expect(pool.queries).toEqual([{ sql: "SELECT sandbox_name, project_id FROM tasks WHERE id = $1", params: [TASK] }]);
  });

  test("a task-mode or projectless session uses its recorded chat VM", async () => {
    const taskMode = db({ sandbox_name: chatSandboxName(TASK), project_id: PROJECT });
    expect(await loadAppRuntimeSessionVm(taskMode, { task_id: TASK, cwd_path: `/srv/artifacts/${TASK}` })).toEqual({
      sandboxName: chatSandboxName(TASK),
      projectId: PROJECT,
    });
    const projectless = db({ sandbox_name: chatSandboxName(TASK), project_id: null });
    expect(await loadAppRuntimeSessionVm(projectless, { task_id: TASK, cwd_path: PROJECT_CWD })).toEqual({
      sandboxName: chatSandboxName(TASK),
      projectId: null,
    });
  });

  test("no VM yet or a missing task resolves to null", async () => {
    const noVm = db({ sandbox_name: null, project_id: null });
    expect(await loadAppRuntimeSessionVm(noVm, { task_id: TASK, cwd_path: `/srv/artifacts/${TASK}` })).toBeNull();
    expect(await loadAppRuntimeSessionVm(db(null), { task_id: TASK, cwd_path: PROJECT_CWD })).toBeNull();
  });
});
