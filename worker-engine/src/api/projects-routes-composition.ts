import type { TaskStore } from "@/api/task-db.ts";
import type { BrowserCleanupService } from "@/browser-store/member-cleanup.ts";
import type { PgPool } from "@/db/pool.ts";
import type { RuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import type { CloudRunnerProjectRunnersRetirer } from "@/sandbox/cloud-runner/runner-lane-composition.ts";
import { createProjectRuntimePreparer } from "@/sandbox/cloud-runner/spare-pool.ts";
import type { RunnerRpcTransport } from "@/sandbox/digitalocean/runner-rpc.ts";
import { provisionsCloudRunnerProjectRunners, type WorkerConfig } from "@/shared/config.ts";
import { createProjectsRoutes } from "./routes/projects.ts";

interface ProjectsRoutesCompositionDeps {
  pool: PgPool;
  runtimeTurnLockPool?: Pick<PgPool, "connect">;
  retireCloudRunnerProjectRunners?: CloudRunnerProjectRunnersRetirer;
  wakeProjectRuntime?: (projectId: string) => void;
  runtimeServerStore?: RuntimeServerStore;
  runtimeTokenStore?: RuntimeTokenStore;
  runtimeRunnerTransport?: RunnerRpcTransport;
  browser?: { runtime: { service: BrowserCleanupService } };
}

/** Keeps the oversized server entrypoint to one project-routes wiring call. */
export function createProjectsRoutesComposition(
  deps: ProjectsRoutesCompositionDeps,
  config: Partial<WorkerConfig>,
  taskStore?: TaskStore,
) {
  // The preparer lives in the hidden cloud runner module, a throwing stub in the open-source
  // edition: the config predicate is the fence, so the stub is never called there.
  const prepareProjectRuntime = provisionsCloudRunnerProjectRunners(config)
    ? createProjectRuntimePreparer({
        config,
        pool: deps.pool,
        tokens: deps.runtimeTokenStore,
        serverStore: deps.runtimeServerStore,
        runnerTransport: deps.runtimeRunnerTransport,
      })
    : undefined;
  return createProjectsRoutes(deps.pool, taskStore, {
    projectVmLockPool: deps.runtimeTurnLockPool,
    retireCloudRunnerProjectRunners: deps.retireCloudRunnerProjectRunners,
    wakeProjectRuntime: deps.wakeProjectRuntime,
    prepareProjectRuntime,
    ...(deps.browser ? { browser: deps.browser.runtime.service } : {}),
  });
}
