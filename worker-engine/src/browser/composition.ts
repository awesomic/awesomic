/**
 * Builds the worker's in-app browser from its parts and hands each consumer
 * its piece: the API server (REST, saved-login routes, tab stream), the agent
 * worker (the `browser_tabs` tool runtime), the sandbox tool broker, the
 * project VM leases (wake, hold, pre-destroy save) and the sealed policy push.
 */
import {
  type BrowserTabsToolRuntime,
  browserTabsBrokerDeps,
  createBrowserTabsToolRuntime,
} from "@/agent/capabilities/browser-tabs-tool.ts";
import type { ServerBrowserDeps } from "@/api/routes/browser.ts";
import { buildBrowserLoginRouteEntries } from "@/api/routes/keychain-browser-logins.ts";
import { createBrowserStore } from "@/browser-store/store.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import { type ProjectVmLockPool, withProjectBrowserHostLock } from "@/queue/project-vm-lifecycle-lock.ts";
import { resolveProjectSealedRules } from "@/queue/turn-keychain.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { hasVercelCredentials } from "@/sandbox/backends/vercel-credentials.ts";
import type { ProjectDriveRuntime } from "@/sandbox/project-drive-runtime.ts";
import type { ProjectVmLeases } from "@/sandbox/project-vm-lease.ts";
import { getRunningProjectVm } from "@/sandbox/vercel-project-vm.ts";
import { createLogger } from "@/shared/logger.ts";
import { bindBrowserSealedHosts } from "./sealed-hosts.ts";
import { type BrowserRuntime, createBrowserRuntime } from "./service.ts";

const log = createLogger("browser-composition");

interface WorkerBrowser {
  runtime: BrowserRuntime;
  server: ServerBrowserDeps;
  /** The agent's `browser_tabs` tools; absent when this instance has no Vercel sandbox credentials. */
  toolRuntime: BrowserTabsToolRuntime | undefined;
}

export function createWorkerBrowser(input: {
  pool: PgPool;
  /** The project VM lifecycle lock pool: one host ensure per project at a time across workers. */
  lockPool: ProjectVmLockPool;
  projectEventBus: ProjectEventBus;
  runtimeBackendKind: (projectId: string) => Promise<RuntimeBackendKind>;
}): WorkerBrowser {
  const { pool } = input;
  const store = createBrowserStore(pool);
  const runtime = createBrowserRuntime({
    store,
    runtimeBackendKind: input.runtimeBackendKind,
    sealedHosts: async (projectId) => (await resolveProjectSealedRules(pool, projectId, log)).map((rule) => rule.host),
    getRunningVm: (projectId) => getRunningProjectVm(projectId),
    publishEvent: (projectId, event) => input.projectEventBus.publish(projectId, event),
    withHostLock: (projectId, operation) => withProjectBrowserHostLock({ pool: input.lockPool, projectId }, operation),
  });
  bindBrowserSealedHosts(runtime);
  return {
    runtime,
    server: {
      runtime,
      store,
      loginRouteEntries: buildBrowserLoginRouteEntries({ pool, service: runtime.service }),
      brokerDeps: browserTabsBrokerDeps(pool, runtime.service),
    },
    // The browser runs only on Vercel project VMs: an instance without Vercel sandbox credentials
    // never offers the agent its tools (no `browser_tabs` server, no tool names).
    toolRuntime: hasVercelCredentials() ? createBrowserTabsToolRuntime(pool, runtime.service) : undefined,
  };
}

/**
 * The project Drive runtime, with the browser bound to the same project VM
 * leases: when the agent worker binds its leases, the browser can wake VMs
 * and the leases consult the browser's hold and save its state before a destroy.
 */
export function withBrowserVmLeases(projectDrive: ProjectDriveRuntime, browser: WorkerBrowser): ProjectDriveRuntime {
  return {
    ...projectDrive,
    bind(leases: ProjectVmLeases): void {
      projectDrive.bind(leases);
      leases.bindBrowserHold(browser.runtime.hold);
      browser.runtime.bindLeases(leases);
    },
  };
}
