/**
 * The worker side of the in-app browser (`BrowserService`): wakes the project
 * VM, keeps its browser host and each person's browser running, calls the host
 * with per-call tickets, and keeps a person's session durable.
 *
 * - Ready path: `ensureReady` opens the VM through the lease (a wake when it
 *   sleeps), ensures the host (`host-launcher.ts`) and the person's browser,
 *   then releases the lease. A host checked in the last `HOST_RECHECK_MS` is reused.
 * - Activity: a viewer stream or an agent/REST call marks the person active.
 *   While active, every `BROWSER_STATE_PULL_MS` the state is pulled and saved,
 *   the activity mark that holds the VM awake is renewed, and the provider
 *   timeout is extended. After `BROWSER_IDLE_CLOSE_MS` without activity (on any
 *   worker) the browser is saved and closed.
 * - Before a VM is destroyed every running browser's state is saved.
 * - History: main-frame navigations from the stream and agent results are
 *   recorded per person; tab changes publish `browser_tabs_changed`.
 *
 * The person is always the caller's server-side identity (session or the turn's
 * author); this module never reads an id from request input.
 */

import { normalizeHost, registrableDomain } from "@/browser-store/registrable-domain.ts";
import { stateWithoutSite } from "@/browser-store/state-cap.ts";
import type { ProjectEvent } from "@/events/project-event-bus.ts";
import { buildBrowserTabsChangedEvent } from "@/events/project-event-bus.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import type { ProjectVmBrowserHold } from "@/sandbox/project-vm-browser-hold.ts";
import { ensureSandboxTimeoutRemaining, SANDBOX_IDLE_TIMEOUT_MARGIN_MS } from "@/sandbox/timeout-deadline.ts";
import {
  BROWSER_IDLE_CLOSE_MS,
  BROWSER_STATE_PULL_MS,
  BROWSER_VM_HOLD_MS,
  type BrowserAgentOp,
  type BrowserSessionWire,
  type BrowserStartStage,
  type BrowserTabWire,
  type BrowserUnavailableReason,
  isAgentOpenableUrl,
  isBrowserAgentOp,
} from "@/shared/browser-contract.ts";
import { createLogger } from "@/shared/logger.ts";
import type { BrowserHostClient, BrowserHostHealth } from "./host-client.ts";
import {
  attachBrowserHost,
  type BrowserHostLauncherDeps,
  type BrowserHostVm,
  type EnsuredBrowserHost,
  ensureBrowserHost,
  stopBrowserHost,
} from "./host-launcher.ts";
import { buildBrowserResolverRules, resolverRulesCover } from "./resolver-rules.ts";
import {
  BROWSER_ERROR_MESSAGES,
  type BrowserAgentOpResult,
  type BrowserCookie,
  BrowserError,
  type BrowserNavigation,
  type BrowserService,
  type BrowserState,
  type BrowserStore,
} from "./service-contract.ts";

const log = createLogger("browser-service");

/** A host health-checked this recently is reused without another check. */
const HOST_RECHECK_MS = 10_000;
/** A failed start is reported to polls this long; a POST retries at once. */
const START_FAILURE_REPORT_MS = 30_000;
/** A session POST waits this long for a fast start before answering `starting`. */
const SESSION_FAST_PATH_MS = 1_500;
/** Upper bound for saving every browser before a VM is destroyed. */
const BEFORE_DESTROY_BUDGET_MS = 30_000;
/**
 * A site just signed out of the project's browsers stays stripped from every
 * state this worker saves for this long after the sign-out is confirmed, so a
 * state pulled just before it cannot write the site back.
 */
const REVOKED_SITE_MEMORY_MS = 2 * 60_000;
/**
 * A sign-out that is not confirmed yet (in flight, or failed and waiting for
 * its retry) keeps the site stripped this long: long enough for the retry,
 * never forever on a worker that runs for weeks.
 */
const UNCONFIRMED_REVOKED_SITE_MEMORY_MS = 60 * 60_000;
/** The provider timeout is kept at least this far out while a browser is active. */
const ACTIVE_TIMEOUT_TARGET_MS = BROWSER_VM_HOLD_MS + SANDBOX_IDLE_TIMEOUT_MARGIN_MS;

const DEFAULT_START = { locale: "en-US", timezone: "UTC", viewport: { width: 1280, height: 800 } } as const;

/** Agent ops that only read: everything else may change the tab list or a tab's page. */
const READ_ONLY_AGENT_OPS: ReadonlySet<BrowserAgentOp> = new Set([
  "tabs",
  "snapshot",
  "read",
  "screenshot",
  "wait",
  "hover",
  "scroll",
]);

/** The project VM handle the service needs: commands for the host, timeout control for the hold. */
export type BrowserVmHandle = BrowserHostVm & Pick<SandboxHandle, "extendTimeout" | "getTimeoutSnapshot">;

interface BrowserVmLeases {
  openBrowser(input: { projectId: string; signal?: AbortSignal }): Promise<{
    handle: BrowserVmHandle;
    release(): Promise<void>;
  }>;
}

export interface BrowserRuntimeDeps {
  store: BrowserStore;
  /** Where the project's turns run; the browser exists only on Vercel project VMs. */
  runtimeBackendKind: (projectId: string) => Promise<RuntimeBackendKind>;
  /** The project's sealed keychain hosts (names only). */
  sealedHosts: (projectId: string) => Promise<string[]>;
  /** The project's running VM, or null; never wakes one. */
  getRunningVm: (projectId: string) => Promise<BrowserVmHandle | null>;
  publishEvent: (projectId: string, event: ProjectEvent) => Promise<void>;
  /** Env holding Awesomic's own origins for the resolver rules. */
  env?: Readonly<Record<string, string | undefined>>;
  launcher?: Pick<BrowserHostLauncherDeps, "bundle" | "getSandbox" | "publishPort" | "fetch" | "keyMaterial" | "sleep">;
  /**
   * Runs one host ensure, sign-out or stop under the project's cross-worker
   * browser host lock (`withProjectBrowserHostLock`), so two workers never start
   * two hosts and a host still starting is never mistaken for a dead one.
   */
  withHostLock: <T>(projectId: string, operation: () => Promise<T>) => Promise<T>;
  ensureHost?: typeof ensureBrowserHost;
  attachHost?: typeof attachBrowserHost;
  stopHost?: typeof stopBrowserHost;
  extendTimeout?: (vm: BrowserVmHandle, targetRemainingMs: number) => Promise<unknown>;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

interface HostEntry {
  vm: BrowserVmHandle;
  client: BrowserHostClient;
  hostSessionId: string;
  checkedAtMs: number;
  /** People whose browser runs, with the resolver rules it started with. */
  users: Map<string, string[]>;
}

interface StartJob {
  stage: BrowserStartStage;
  promise: Promise<void>;
  failure: { reason: BrowserUnavailableReason; atMs: number } | null;
}

interface ActivityRecord {
  projectId: string;
  userId: string;
  lastActivityMs: number;
  viewers: number;
  timer: unknown;
  ticking: boolean;
}

/**
 * What runs on the project VM right now, without a wake: nothing (no VM), a
 * host that answered its health check with the receipt's session, or a VM whose
 * host cannot be trusted to say which browsers run (no usable receipt or route,
 * no answer, or another host answering).
 */
type HostLookup =
  | { kind: "none" }
  | { kind: "running"; vm: BrowserVmHandle; client: BrowserHostClient; cmdId: string; health: BrowserHostHealth }
  | { kind: "unanswered"; vm: BrowserVmHandle; cmdId: string | null };

const key = (projectId: string, userId: string) => `${projectId}:${userId}`;

/** Whether a browser's resolver rules are exactly `wanted` (order aside). */
function sameRules(running: readonly string[], wanted: readonly string[]): boolean {
  return resolverRulesCover(running, wanted) && resolverRulesCover(wanted, running);
}

function unavailableReasonOf(error: unknown): BrowserUnavailableReason {
  if (error instanceof BrowserError) {
    if (error.code === "browser_capacity") return "capacity";
    const reason = error.details.reason;
    if (reason === "image_missing" || reason === "runtime_unsupported") return reason;
  }
  return "start_failed";
}

function isNavigableHistoryUrl(url: string): boolean {
  return url.startsWith("https://") || url.startsWith("http://");
}

/**
 * Agent ops a retry may do twice: they only read. Anything that types,
 * clicks, opens or navigates is never repeated on an ambiguous failure.
 */
export const REPEATABLE_AGENT_OPS: ReadonlySet<BrowserAgentOp> = new Set([
  "tabs",
  "snapshot",
  "read",
  "screenshot",
  "wait",
]);

/** Errors meaning the cached host or browser is gone (restarted, slept or closed elsewhere). */
function isStaleHostError(error: unknown): boolean {
  return isNeverRanError(error) || (error instanceof BrowserError && error.code === "browser_unavailable");
}

/** Errors proving the host never ran the op: it refused the ticket, or the person's browser is not running. */
function isNeverRanError(error: unknown): boolean {
  return (
    error instanceof BrowserError && (error.code === "browser_not_started" || error.code === "browser_unauthorized")
  );
}

function isNotStarted(error: unknown): boolean {
  return error instanceof BrowserError && error.code === "browser_not_started";
}

export type BrowserRuntime = ReturnType<typeof createBrowserRuntime>;

export function createBrowserRuntime(deps: BrowserRuntimeDeps) {
  const now = deps.now ?? Date.now;
  const env = deps.env ?? process.env;
  const ensureHostFn = deps.ensureHost ?? ensureBrowserHost;
  const withHostLock = deps.withHostLock;
  const attachHostFn = deps.attachHost ?? attachBrowserHost;
  const stopHostFn = deps.stopHost ?? stopBrowserHost;
  const extend =
    deps.extendTimeout ?? ((vm: BrowserVmHandle, ms: number) => ensureSandboxTimeoutRemaining(vm, ms, now));
  const schedule =
    deps.setInterval ??
    ((fn: () => void, ms: number) => {
      const handle = setInterval(fn, ms);
      handle.unref?.();
      return handle;
    });
  const unschedule =
    deps.clearInterval ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));
  const store = deps.store;

  let leases: BrowserVmLeases | null = null;
  const hosts = new Map<string, HostEntry>();
  const hostFlights = new Map<string, Promise<HostEntry>>();
  const jobs = new Map<string, StartJob>();
  const activity = new Map<string, ActivityRecord>();
  const revokedSites = new Map<string, Array<{ site: string; keepUserId: string | null; untilMs: number }>>();

  function rememberRevokedSite(projectId: string, site: string, keepUserId: string | null, untilMs: number): void {
    const live = (revokedSites.get(projectId) ?? []).filter((each) => each.untilMs > now() && each.site !== site);
    revokedSites.set(projectId, [...live, { site, keepUserId, untilMs }]);
  }

  /** Saves a pulled state without any site the project revoked moments ago (the person who kept it aside). */
  async function saveState(projectId: string, userId: string, state: BrowserState): Promise<void> {
    let clean = state;
    for (const revoked of revokedSites.get(projectId) ?? []) {
      if (revoked.untilMs > now() && revoked.keepUserId !== userId) clean = stateWithoutSite(clean, revoked.site);
    }
    await store.saveState(projectId, userId, clean);
  }

  async function resolverRules(projectId: string): Promise<string[]> {
    return buildBrowserResolverRules({ sealedHosts: await deps.sealedHosts(projectId), env });
  }

  async function assertAvailable(projectId: string): Promise<void> {
    if ((await deps.runtimeBackendKind(projectId)) !== "vercel") {
      throw new BrowserError(
        "browser_unavailable",
        "The in-app browser isn't available on this project's computer yet.",
        {
          reason: "runtime_unsupported",
        },
      );
    }
  }

  // ── Host ──────────────────────────────────────────────────────────────────

  async function saveFromHost(projectId: string, client: BrowserHostClient, userIds: readonly string[]): Promise<void> {
    for (const userId of userIds) {
      try {
        await saveState(projectId, userId, await client.state(userId));
      } catch (error) {
        log.warn("browser state save failed", { project_id: projectId, error: String(error) });
      }
    }
  }

  function ensureHost(projectId: string, vm: BrowserVmHandle): Promise<HostEntry> {
    const flight = hostFlights.get(projectId);
    if (flight) return flight;
    const next = (async () => {
      const ensured: EnsuredBrowserHost = await withHostLock(projectId, () =>
        ensureHostFn(vm, projectId, {
          ...deps.launcher,
          now,
          beforeReplace: (client, health) =>
            saveFromHost(
              projectId,
              client,
              health.users.map((user) => user.user_id),
            ),
        }),
      );
      const entry: HostEntry = {
        vm,
        client: ensured.client,
        hostSessionId: ensured.hostSessionId,
        checkedAtMs: now(),
        users: new Map(ensured.health.users.map((user) => [user.user_id, user.resolver_rules])),
      };
      hosts.set(projectId, entry);
      return entry;
    })().finally(() => hostFlights.delete(projectId));
    hostFlights.set(projectId, next);
    return next;
  }

  /** The start body of a person's browser: their saved state and logins, and `rules`. */
  async function startBody(projectId: string, userId: string, rules: string[]) {
    const [state, logins] = await Promise.all([
      store.loadState(projectId, userId),
      store.loginsForStart(projectId, userId),
    ]);
    return {
      state,
      shared_logins: logins,
      locale: DEFAULT_START.locale,
      timezone: DEFAULT_START.timezone,
      resolver_rules: rules,
      viewport: { ...DEFAULT_START.viewport },
    };
  }

  /** Saves and stops one browser; one the host no longer runs counts as stopped. */
  async function saveAndStop(projectId: string, client: BrowserHostClient, userId: string): Promise<void> {
    await saveFromHost(projectId, client, [userId]);
    try {
      await client.stop(userId);
    } catch (error) {
      if (!(error instanceof BrowserError && error.code === "browser_not_started")) throw error;
    }
    hosts.get(projectId)?.users.delete(userId);
  }

  async function startUser(projectId: string, userId: string, entry: HostEntry, job: StartJob | null): Promise<void> {
    const rules = await resolverRules(projectId);
    const running = entry.users.get(userId);
    if (running && sameRules(running, rules)) return;
    if (job) job.stage = "restoring";
    // Started with other resolver rules (a sealed host changed since): restarted with the current ones.
    if (running) await saveAndStop(projectId, entry.client, userId);
    await entry.client.start(userId, await startBody(projectId, userId, rules));
    entry.users.set(userId, rules);
  }

  /** VM awake, host ensured, the person's browser running; the lease is released before returning. */
  async function prepare(projectId: string, userId: string, job: StartJob | null): Promise<HostEntry> {
    // A worker that runs no project VMs (its leases were never bound) has no browser to offer.
    if (!leases) throw new BrowserError("browser_unavailable", BROWSER_ERROR_MESSAGES.browser_unavailable);
    await assertAvailable(projectId);
    const opened = await leases.openBrowser({ projectId });
    try {
      if (job) job.stage = "starting_browser";
      const entry = await ensureHost(projectId, opened.handle);
      await startUser(projectId, userId, entry, job);
      return entry;
    } finally {
      await opened.release();
    }
  }

  function startJob(projectId: string, userId: string): StartJob {
    const job: StartJob = { stage: "waking_computer", promise: Promise.resolve(), failure: null };
    job.promise = prepare(projectId, userId, job).then(
      () => {
        jobs.delete(key(projectId, userId));
        markActive(projectId, userId);
      },
      (error: unknown) => {
        job.failure = { reason: unavailableReasonOf(error), atMs: now() };
        log.warn("browser start failed", {
          project_id: projectId,
          code: error instanceof BrowserError ? error.code : "error",
          reason: job.failure.reason,
          error: String(error),
        });
      },
    );
    jobs.set(key(projectId, userId), job);
    return job;
  }

  /** The tabs a person's saved state will reopen, as the wire shows them. */
  async function savedTabs(projectId: string, userId: string): Promise<BrowserTabWire[]> {
    const state = await store.loadState(projectId, userId);
    return (state?.tabs ?? []).map((tab) => ({
      tab_id: tab.tab_id,
      url: tab.url,
      title: tab.title,
      favicon_url: null,
      loading: true,
      can_go_back: false,
      can_go_forward: false,
      agent_active_at: null,
      user_control_until: null,
    }));
  }

  /** The person's ready browser host, starting whatever is missing. */
  function freshEntry(projectId: string, userId: string): HostEntry | null {
    const entry = hosts.get(projectId);
    return entry?.users.has(userId) && now() - entry.checkedAtMs < HOST_RECHECK_MS ? entry : null;
  }

  async function ensureReady(projectId: string, userId: string): Promise<HostEntry> {
    const cached = freshEntry(projectId, userId);
    if (cached) return cached;
    const running = jobs.get(key(projectId, userId));
    if (running && !running.failure) await running.promise;
    const started = freshEntry(projectId, userId);
    if (started) return started;
    if (jobs.get(key(projectId, userId))?.failure) jobs.delete(key(projectId, userId));
    try {
      return await prepare(projectId, userId, null);
    } catch (error) {
      if (error instanceof BrowserError) throw error;
      throw new BrowserError("browser_unavailable", "Your browser couldn't start. Try again in a moment.", {
        reason: unavailableReasonOf(error),
      });
    }
  }

  /**
   * Run `fn` against the person's host. A host that went away under the cache
   * is ensured again and `fn` retried once, but only when the op provably
   * never ran, or when `repeatable` (it only reads) and the host was unreachable.
   */
  async function withHost<T>(
    projectId: string,
    userId: string,
    repeatable: boolean,
    fn: (client: BrowserHostClient) => Promise<T>,
  ): Promise<T> {
    const entry = await ensureReady(projectId, userId);
    try {
      return await fn(entry.client);
    } catch (error) {
      const retry = isNeverRanError(error) || (repeatable && isStaleHostError(error));
      if (!retry || hosts.get(projectId) !== entry) throw error;
      // Another worker restarted the host or closed this browser since the cache was filled.
      hosts.delete(projectId);
      return fn((await ensureReady(projectId, userId)).client);
    }
  }

  // ── Activity, state pull, idle close ──────────────────────────────────────

  function markActive(projectId: string, userId: string): void {
    const id = key(projectId, userId);
    let record = activity.get(id);
    if (!record) {
      record = { projectId, userId, lastActivityMs: now(), viewers: 0, timer: null, ticking: false };
      activity.set(id, record);
      const created = record;
      created.timer = schedule(() => void tick(created), BROWSER_STATE_PULL_MS);
      void store
        .touchActive(projectId, userId)
        .catch((error: unknown) =>
          log.warn("browser activity mark failed", { project_id: projectId, error: String(error) }),
        );
    }
    record.lastActivityMs = now();
  }

  function dropActivity(record: ActivityRecord): void {
    if (activity.get(key(record.projectId, record.userId)) !== record) return;
    unschedule(record.timer);
    activity.delete(key(record.projectId, record.userId));
  }

  async function tick(record: ActivityRecord): Promise<void> {
    if (record.ticking) return;
    record.ticking = true;
    try {
      const entry = hosts.get(record.projectId);
      if (!entry?.users.has(record.userId)) {
        if (record.viewers === 0) dropActivity(record);
        return;
      }
      const active = record.viewers > 0 || now() - record.lastActivityMs < BROWSER_STATE_PULL_MS;
      if (active) {
        await store.touchActive(record.projectId, record.userId);
        await saveState(record.projectId, record.userId, await entry.client.state(record.userId));
        await extend(entry.vm, ACTIVE_TIMEOUT_TARGET_MS);
        return;
      }
      const projectLast = (await store.lastActiveAt(record.projectId))?.getTime() ?? 0;
      if (now() - Math.max(record.lastActivityMs, projectLast) < BROWSER_IDLE_CLOSE_MS) return;
      await closeUser(record.projectId, record.userId, entry);
      dropActivity(record);
    } catch (error) {
      if (isNotStarted(error)) {
        // Closed elsewhere (another worker's idle close, a host restart): nothing is left to pull or hold.
        hosts.get(record.projectId)?.users.delete(record.userId);
        if (record.viewers === 0) dropActivity(record);
        return;
      }
      log.warn("browser state pull failed", { project_id: record.projectId, error: String(error) });
      if (isStaleHostError(error)) await recheckStaleHost(record);
    } finally {
      record.ticking = false;
    }
  }

  /**
   * The cached host failed under a tick (the VM or host went away, or another
   * worker restarted it): the cache is refreshed from what really runs, and a
   * browser that no longer runs stops being pulled every minute.
   */
  async function recheckStaleHost(record: ActivityRecord): Promise<void> {
    let found: HostLookup;
    try {
      found = await lookUpHost(record.projectId);
    } catch (error) {
      log.warn("browser host recheck failed", { project_id: record.projectId, error: String(error) });
      return;
    }
    if (found.kind === "running") {
      hosts.set(record.projectId, {
        vm: found.vm,
        client: found.client,
        hostSessionId: found.health.host_session_id,
        checkedAtMs: now(),
        users: new Map(found.health.users.map((user) => [user.user_id, user.resolver_rules])),
      });
      if (found.health.users.some((user) => user.user_id === record.userId)) return;
    } else {
      hosts.delete(record.projectId);
    }
    if (record.viewers === 0) dropActivity(record);
  }

  /** Saves and closes an idle browser; one the host no longer runs is already closed. */
  async function closeUser(projectId: string, userId: string, entry: HostEntry): Promise<void> {
    try {
      await saveState(projectId, userId, await entry.client.state(userId));
      await entry.client.stop(userId);
    } catch (error) {
      if (!isNotStarted(error)) throw error;
    }
    entry.users.delete(userId);
  }

  // ── Running-host lookups without a wake ───────────────────────────────────

  async function lookUpHost(projectId: string): Promise<HostLookup> {
    const vm = await deps.getRunningVm(projectId);
    if (!vm) return { kind: "none" };
    const attached = await attachHostFn(vm, projectId, { ...deps.launcher, now });
    // No usable receipt or route, yet a host whose receipt was lost may still hold the port.
    if (!attached) return { kind: "unanswered", vm, cmdId: null };
    try {
      const health = await attached.client.health();
      if (health.host_session_id !== attached.receipt.hostSessionId) throw new Error("another host answered");
      return { kind: "running", vm, client: attached.client, cmdId: attached.receipt.cmdId, health };
    } catch (error) {
      log.warn("browser host did not answer", { project_id: projectId, error: String(error) });
      return { kind: "unanswered", vm, cmdId: attached.receipt.cmdId };
    }
  }

  /**
   * The project's running browsers, for calls that may treat a host that does
   * not answer as stopped (a read, a best-effort push, a save): it runs no
   * browser anyone can use, and the next ensure restarts it from saved state.
   */
  async function attachRunning(projectId: string): Promise<{ client: BrowserHostClient; users: string[] } | null> {
    const found = await lookUpHost(projectId);
    if (found.kind !== "running") return null;
    return { client: found.client, users: found.health.users.map((user) => user.user_id) };
  }

  /**
   * Stops the whole host: no browser on it may keep running (throws if it
   * cannot). Used where a browser could not be confirmed signed out or stopped.
   */
  async function stopWholeHost(projectId: string, vm: BrowserVmHandle, cmdId: string | null): Promise<void> {
    hosts.delete(projectId);
    await stopHostFn(vm, cmdId);
  }

  /**
   * Signs every running browser but `keepUserId`'s out of `site`. A host that
   * does not answer, or any browser that could not be signed out, stops the
   * whole host (after saving the others, without the site): when this returns,
   * no running browser holds the site. Throws only when the host cannot be stopped.
   */
  async function forgetSiteNow(projectId: string, site: string, keepUserId: string | null): Promise<void> {
    const found = await lookUpHost(projectId);
    if (found.kind === "none") return;
    if (found.kind === "unanswered") return stopWholeHost(projectId, found.vm, found.cmdId);
    const users = found.health.users.map((user) => user.user_id);
    let failed = 0;
    for (const userId of users) {
      if (userId === keepUserId) continue;
      try {
        await found.client.forgetSite(userId, site);
      } catch (error) {
        if (isNotStarted(error)) continue;
        failed += 1;
        log.warn("a running browser could not be signed out of a site; stopping the host", {
          project_id: projectId,
          error: error instanceof Error ? error.name : typeof error,
        });
      }
    }
    if (failed === 0) return;
    await saveFromHost(projectId, found.client, users);
    await stopWholeHost(projectId, found.vm, found.cmdId);
  }

  /**
   * Saves and stops one person's browser; one that cannot be stopped stops the
   * whole host, after saving everyone else's browser on it.
   */
  async function stopUserNow(projectId: string, userId: string): Promise<void> {
    const found = await lookUpHost(projectId);
    if (found.kind === "none") return;
    if (found.kind === "unanswered") return stopWholeHost(projectId, found.vm, found.cmdId);
    const users = found.health.users.map((user) => user.user_id);
    if (!users.includes(userId)) return;
    try {
      await saveAndStop(projectId, found.client, userId);
    } catch (error) {
      log.warn("a browser could not be stopped; stopping the host", {
        project_id: projectId,
        error: error instanceof Error ? error.name : typeof error,
      });
      await saveFromHost(
        projectId,
        found.client,
        users.filter((each) => each !== userId),
      );
      await stopWholeHost(projectId, found.vm, found.cmdId);
    }
  }

  /** The session as it stands, without waking the VM or starting anything: ready when the person's browser runs, else asleep. */
  async function peekSession(projectId: string, userId: string): Promise<BrowserSessionWire> {
    const running = await attachRunning(projectId);
    if (running?.users.includes(userId)) return { state: "ready", tabs: await running.client.listTabs(userId) };
    return { state: "asleep", tabs: await savedTabs(projectId, userId) };
  }

  async function publishTabsChanged(projectId: string, userId: string): Promise<void> {
    await deps.publishEvent(projectId, buildBrowserTabsChangedEvent({ projectId, ownerUserId: userId }));
  }

  function recordVisit(projectId: string, userId: string, tab: Pick<BrowserTabWire, "url" | "title"> | null): void {
    if (!tab || !isNavigableHistoryUrl(tab.url)) return;
    void store
      .recordVisit(projectId, userId, tab.url, tab.title)
      .catch((error: unknown) =>
        log.warn("browser history write failed", { project_id: projectId, error: String(error) }),
      );
  }

  function requireOpenableUrl(url: unknown): string {
    if (typeof url !== "string" || !isAgentOpenableUrl(url)) {
      throw new BrowserError("browser_url_not_allowed", BROWSER_ERROR_MESSAGES.browser_url_not_allowed);
    }
    return url;
  }

  // ── BrowserService ────────────────────────────────────────────────────────

  const service: BrowserService = {
    async session({ projectId, userId, start }): Promise<BrowserSessionWire> {
      try {
        await assertAvailable(projectId);
      } catch (error) {
        return { state: "unavailable", reason: unavailableReasonOf(error), tabs: [] };
      }
      const id = key(projectId, userId);
      let job = jobs.get(id);
      if (job?.failure && (start || now() - job.failure.atMs >= START_FAILURE_REPORT_MS)) {
        jobs.delete(id);
        job = undefined;
      }
      if (job?.failure) return { state: "unavailable", reason: job.failure.reason, tabs: [] };
      if (!job && freshEntry(projectId, userId)) {
        return { state: "ready", tabs: await withHost(projectId, userId, true, (client) => client.listTabs(userId)) };
      }
      // A read never wakes the computer: only a start (POST) does.
      if (!job && !start) return peekSession(projectId, userId);
      job ??= startJob(projectId, userId);
      await Promise.race([job.promise, new Promise((resolve) => setTimeout(resolve, SESSION_FAST_PATH_MS))]);
      if (job.failure) return { state: "unavailable", reason: job.failure.reason, tabs: [] };
      // Still starting: the tabs it will restore, so the app never reads an asleep browser as having none.
      if (jobs.get(id) === job)
        return { state: "starting", stage: job.stage, tabs: await savedTabs(projectId, userId) };
      return { state: "ready", tabs: await withHost(projectId, userId, true, (client) => client.listTabs(userId)) };
    },

    async openTab({ projectId, userId, url }) {
      const target = requireOpenableUrl(url);
      const tab = await withHost(projectId, userId, false, (client) => client.openTab(userId, target));
      markActive(projectId, userId);
      recordVisit(projectId, userId, tab);
      await publishTabsChanged(projectId, userId);
      return tab;
    },

    async closeTab({ projectId, userId, tabId }) {
      await withHost(projectId, userId, false, (client) => client.closeTab(userId, tabId));
      markActive(projectId, userId);
      await publishTabsChanged(projectId, userId);
    },

    async navigate({ projectId, userId, tabId, to }) {
      const navigation: BrowserNavigation = "url" in to ? { url: requireOpenableUrl(to.url) } : { action: to.action };
      const tab = await withHost(projectId, userId, false, (client) => client.navigate(userId, tabId, navigation));
      markActive(projectId, userId);
      recordVisit(projectId, userId, tab);
      await publishTabsChanged(projectId, userId);
      return tab;
    },

    async agentOp({ projectId, userId, tabId, op, args }): Promise<BrowserAgentOpResult> {
      if (!isBrowserAgentOp(op))
        throw new BrowserError("browser_op_not_allowed", BROWSER_ERROR_MESSAGES.browser_op_not_allowed);
      if (op === "open") requireOpenableUrl(args.url);
      const result = await withHost(projectId, userId, REPEATABLE_AGENT_OPS.has(op), (client) =>
        client.agent(userId, { op, ...(tabId ? { tab_id: tabId } : {}), args }),
      );
      markActive(projectId, userId);
      if (!READ_ONLY_AGENT_OPS.has(op)) {
        recordVisit(projectId, userId, result.tab);
        await publishTabsChanged(projectId, userId);
      }
      return {
        tab: result.tab,
        ...(result.text !== undefined ? { text: result.text } : {}),
        ...(result.tabs ? { tabs: result.tabs } : {}),
        ...(result.image_base64 ? { image: new Uint8Array(Buffer.from(result.image_base64, "base64")) } : {}),
      };
    },

    async captureSiteCookies({ projectId, userId, tabId }): Promise<{ site: string; cookies: BrowserCookie[] }> {
      const captured = await withHost(projectId, userId, true, async (client) => {
        const tab = (await client.listTabs(userId)).find((each) => each.tab_id === tabId);
        if (!tab) throw new BrowserError("browser_tab_not_found", BROWSER_ERROR_MESSAGES.browser_tab_not_found);
        const site = siteOfUrl(tab.url);
        if (!site)
          throw new BrowserError("browser_op_not_allowed", "This tab isn't on a website a login can be saved for");
        return client.siteCookies(userId, tabId, site);
      });
      markActive(projectId, userId);
      return captured;
    },

    // Succeeds only once no running browser but the keeper's holds the site; a failure keeps the row for a retry.
    async forgetSite({ projectId, site, keepUserId }) {
      // Stripped from every state this worker saves until the sign-out is confirmed.
      rememberRevokedSite(projectId, site, keepUserId, now() + UNCONFIRMED_REVOKED_SITE_MEMORY_MS);
      try {
        await withHostLock(projectId, () => forgetSiteNow(projectId, site, keepUserId));
      } catch (error) {
        rememberRevokedSite(projectId, site, keepUserId, now() + UNCONFIRMED_REVOKED_SITE_MEMORY_MS);
        log.warn("a site could not be signed out of the project's browsers", {
          project_id: projectId,
          error: String(error),
        });
        throw new BrowserError("browser_unavailable", `Couldn't sign everyone out of ${site} yet — try again.`);
      }
      rememberRevokedSite(projectId, site, keepUserId, now() + REVOKED_SITE_MEMORY_MS);
    },

    // The share is already saved: a browser that misses the push gets the login at its next start.
    async pushSharedLogin({ projectId, ownerUserId, login }) {
      let running: Awaited<ReturnType<typeof attachRunning>>;
      try {
        running = await attachRunning(projectId);
      } catch (error) {
        log.warn("shared login not pushed: browser host unreachable", { project_id: projectId, error: String(error) });
        return;
      }
      if (!running) return;
      const recipients = await store.sharedLoginRecipients(projectId, [...running.users]);
      for (const userId of recipients) {
        if (userId === ownerUserId) continue;
        await running.client.addSharedLogins(userId, [{ ...login, shared: true }]).catch((error: unknown) =>
          log.warn("shared login not pushed to a running browser", {
            project_id: projectId,
            error: error instanceof Error ? error.name : typeof error,
          }),
        );
      }
    },

    // Succeeds only once the person's browser no longer runs (a host that does not answer is stopped whole).
    async stopUserBrowser({ projectId, userId }) {
      const record = activity.get(key(projectId, userId));
      if (record) dropActivity(record);
      await withHostLock(projectId, () => stopUserNow(projectId, userId));
    },

    async openStream({ projectId, userId, tabId }) {
      return withHost(projectId, userId, true, async (client) => {
        const tabs = await client.listTabs(userId);
        if (!tabs.some((tab) => tab.tab_id === tabId)) {
          throw new BrowserError("browser_tab_not_found", BROWSER_ERROR_MESSAGES.browser_tab_not_found);
        }
        markActive(projectId, userId);
        return client.stream(userId, tabId);
      });
    },
  };

  // ── VM lifecycle hooks ────────────────────────────────────────────────────

  const hold: ProjectVmBrowserHold = {
    lastActiveAt: (projectId) => store.lastActiveAt(projectId),
    async beforeDestroy(projectId) {
      for (const record of [...activity.values()]) if (record.projectId === projectId) dropActivity(record);
      hosts.delete(projectId);
      const save = (async () => {
        const running = await attachRunning(projectId);
        if (running) await saveFromHost(projectId, running.client, running.users);
      })();
      const budget = new Promise<void>((resolve) => setTimeout(resolve, BEFORE_DESTROY_BUDGET_MS).unref?.());
      await Promise.race([save, budget]).catch((error: unknown) =>
        log.warn("browser state save before VM destroy failed", { project_id: projectId, error: String(error) }),
      );
    },
  };

  return {
    service,
    hold,
    /** Bind the worker's project VM leases (once, at boot). */
    bindLeases(bound: BrowserVmLeases): void {
      leases = bound;
    },
    /** A viewer stream opened; the returned function ends it. */
    attachViewer(projectId: string, userId: string): () => void {
      markActive(projectId, userId);
      const record = activity.get(key(projectId, userId));
      if (record) record.viewers += 1;
      let ended = false;
      return () => {
        if (ended || !record) return;
        ended = true;
        record.viewers = Math.max(0, record.viewers - 1);
        record.lastActivityMs = now();
      };
    },
    /** Viewer input on the stream: the person is using the browser. */
    noteViewerInput(projectId: string, userId: string): void {
      markActive(projectId, userId);
    },
    /** A main-frame navigation the host reported on a viewer stream. */
    recordNavigation(projectId: string, userId: string, url: string, title: string): void {
      recordVisit(projectId, userId, { url, title });
    },
    /** The page opened a tab (a popup) the viewer's stream had not seen: the person's devices refresh their list. */
    noteNewTab(projectId: string, userId: string): void {
      publishTabsChanged(projectId, userId).catch((error: unknown) =>
        log.warn("browser tabs changed event failed", { project_id: projectId, error: String(error) }),
      );
    },
    /**
     * Before a sealed policy push, whenever the project VM runs: every running
     * browser that does not block every sealed host is saved and restarted
     * with the new rules (a failed restart leaves it stopped, which blocks
     * too); a host that does not answer is stopped whole. Each browser is
     * handled on its own; throws at the end when any could not be confirmed
     * blocked, so the push fails rather than signing for a reachable host.
     */
    async blockSealedHosts(projectId: string, sealedHosts: readonly string[]): Promise<void> {
      // Under the host lock: a host another worker is still starting is not mistaken for a dead one.
      await withHostLock(projectId, () => blockSealedHostsNow(projectId, sealedHosts));
    },
  };

  async function blockSealedHostsNow(projectId: string, sealedHosts: readonly string[]): Promise<void> {
    const found = await lookUpHost(projectId);
    if (found.kind === "none") return;
    // Its browsers cannot be read, so none may keep running on old rules: the whole host stops (throws if it cannot).
    if (found.kind === "unanswered") return stopWholeHost(projectId, found.vm, found.cmdId);
    const wanted = buildBrowserResolverRules({ sealedHosts, env });
    let unconfirmed = 0;
    for (const user of found.health.users) {
      if (resolverRulesCover(user.resolver_rules, wanted)) continue;
      try {
        await saveAndStop(projectId, found.client, user.user_id);
      } catch (error) {
        unconfirmed += 1;
        log.warn("browser could not be stopped for new sealed hosts", {
          project_id: projectId,
          error: String(error),
        });
        continue;
      }
      try {
        await found.client.start(user.user_id, await startBody(projectId, user.user_id, wanted));
        hosts.get(projectId)?.users.set(user.user_id, wanted);
      } catch (error) {
        log.warn("browser left stopped: restart with new sealed hosts failed", {
          project_id: projectId,
          error: String(error),
        });
      }
    }
    if (unconfirmed > 0) {
      throw new Error(`${unconfirmed} running browser(s) could not be confirmed to block the sealed hosts`);
    }
  }
}

/** The registrable site of a web page URL (`app.example.co.uk` → `example.co.uk`), or null for anything else. */
export function siteOfUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = normalizeHost(url.hostname);
  return host ? registrableDomain(host) : null;
}
