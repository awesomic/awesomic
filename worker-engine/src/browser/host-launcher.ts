/**
 * `ensureBrowserHost`: the only supervisor of a project VM's browser host.
 * Idempotent — called on every browser session call, agent tool call and
 * stream (re)connect, under the project's browser host lock (one worker at a
 * time; the caller holds it). A healthy host whose `/health` protocol is this
 * worker's `BROWSER_HOST_PROTOCOL` or newer is reused whatever its bundle; an
 * absent, unhealthy or older-protocol one is (re)started:
 *
 * 1. `/opt/awesomic-browser` must exist (the sandbox image), else `image_missing`.
 * 2. Whatever still holds the host port is stopped through the root lane: the
 *    pid in the host's root-owned pidfile, then any other holder of the port.
 * 3. The bundle is staged with `writeFiles`, then copied by root to a
 *    root-owned path and its SHA-256 re-checked there, so nothing the tenant
 *    lane swapped into the staging file can run as root.
 * 4. The host starts as a detached root command. Its key, session id and
 *    project id travel only in that command's environment, never argv.
 * 5. The receipt tag `{cmdId, port, version, hostSessionId}` is written, then
 *    the host port is published next to the app port (`vercel-port-routes.ts`);
 *    only a frozen `*.vercel.run` origin is accepted as its route.
 * 6. The host must answer `/health` with that session id.
 */
import { randomUUID } from "node:crypto";
import { Sandbox } from "@vercel/sandbox";
import { runVercelRootCommand } from "@/sandbox/backends/vercel-chat-command.ts";
import { VERCEL_ROOT_COMMAND_PATH } from "@/sandbox/backends/vercel-chat-launcher.ts";
import { vercelCredentials } from "@/sandbox/backends/vercel-credentials.ts";
import {
  type BrowserHostReceipt,
  decodeBrowserHostReceipt,
  encodeBrowserHostReceipt,
  frozenRouteUrlForPort,
  publishVercelPort,
  writeVercelSandboxTags,
} from "@/sandbox/backends/vercel-port-routes.ts";
import {
  BROWSER_HOST_PORT,
  BROWSER_HOST_PROTOCOL,
  BROWSER_HOST_RECEIPT_TAG,
  BROWSER_IMAGE_ROOT,
} from "@/shared/browser-contract.ts";
import { createLogger } from "@/shared/logger.ts";
import { type BrowserHostBundle, buildBrowserHostBundle } from "./host-bundle.ts";
import {
  type BrowserHostClient,
  type BrowserHostFetch,
  type BrowserHostHealth,
  createBrowserHostClient,
} from "./host-client.ts";
import { BrowserError } from "./service-contract.ts";
import { browserTicketMinter, deriveBrowserHostKey, encodeBrowserHostKey } from "./tickets.ts";

const log = createLogger("browser-host-launcher");

/** Root-owned home of the uploaded host bundles. */
const BROWSER_HOST_INSTALL_DIR = "/opt/awesomic-browser-host";
/** The root-owned Bun the sandbox image installs (`sandbox/image/snapshot-builder.ts`). */
export const BROWSER_HOST_BUN_PATH = "/opt/awesomic/bun/bin/bun";

const HEALTH_WAIT_MS = 20_000;
const HEALTH_POLL_MS = 250;
const ROOT_COMMAND_TIMEOUT_MS = 30_000;

/** The host writes its pid here (root-owned `/run`, so no tenant can plant one). */
export const BROWSER_HOST_PIDFILE = "/run/awesomic-browser-host.pid";

/**
 * Stops whatever holds the host port before a new host starts: a host another
 * worker started whose receipt was lost, or any process bound to the port.
 * The pidfile's pid is signalled only while it still runs a host bundle (a
 * reused pid is left alone), and the script waits for that host to EXIT, not
 * just for its port: a stopping host closes its port first and then wipes its
 * people's browsers, and a new host started meanwhile could lose its fresh
 * Chrome to that wipe. A host still running after the wait is killed. Any
 * remaining holder of the port is killed with `fuser` only when it runs a host
 * bundle. Exits 4 when the port is still taken after the kill. argv: $1 port,
 * $2 pidfile, $3 the bundles' directory.
 */
export const BROWSER_HOST_FREE_PORT_SCRIPT = [
  "set -u",
  'port="$1"; pidfile="$2"; bundles="$3"',
  'busy() { (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; }',
  // A zombie has exited; only its parent has yet to reap it.
  'alive() { test -d "/proc/$1" && ! grep -qs "^State:[[:space:]]*Z" "/proc/$1/status"; }',
  'pid=""',
  'if [ -r "$pidfile" ]; then pid="$(head -c 16 "$pidfile" | tr -cd 0-9)"; fi',
  'if [ -n "$pid" ] && tr "\\0" " " <"/proc/$pid/cmdline" 2>/dev/null | grep -qF -- "$bundles/"; then',
  '  kill -TERM "$pid" 2>/dev/null || true',
  // Bounded: 15 s for the old host to wipe its people's browsers and exit, then it is killed.
  '  for _ in $(seq 1 150); do alive "$pid" || break; sleep 0.1; done',
  '  if alive "$pid"; then kill -KILL "$pid" 2>/dev/null || true; for _ in $(seq 1 30); do alive "$pid" || break; sleep 0.1; done; fi',
  '  if alive "$pid"; then exit 4; fi',
  "fi",
  "busy || exit 0",
  // Only a browser host is ever killed: a project's own program on this port is left alone.
  'holders=""',
  'if command -v fuser >/dev/null 2>&1; then holders="$(fuser "$port/tcp" 2>/dev/null | tr -s " " "\\n" | tr -cd "0-9\\n")"; fi',
  // Without fuser the holder can't be named: a busy port is then someone else's.
  'other=0; if [ -z "$holders" ]; then other=1; fi',
  "killed=0",
  "for h in $holders; do",
  '  if tr "\\0" " " <"/proc/$h/cmdline" 2>/dev/null | grep -qF -- "$bundles/"; then kill -KILL "$h" 2>/dev/null || true; killed=1; else other=1; fi',
  "done",
  'if [ "$killed" = 1 ]; then for _ in $(seq 1 30); do busy || exit 0; sleep 0.1; done; fi',
  "busy || exit 0",
  // 5: the port is held by something that is not a browser host; 4: a host would not die.
  'if [ "$other" = 1 ]; then exit 5; fi',
  "exit 4",
].join("\n");

/**
 * Copy the staged bundle to its root-owned path and verify its hash there.
 * argv: $1 staged path, $2 destination, $3 expected sha256.
 */
export const BROWSER_HOST_INSTALL_SCRIPT = [
  "set -eu",
  `install -d -o root -g root -m 0755 ${BROWSER_HOST_INSTALL_DIR}`,
  'tmp="$2.tmp.$$"',
  'install -o root -g root -m 0444 "$1" "$tmp"',
  'rm -f -- "$1"',
  'if [ "$(sha256sum "$tmp" | cut -d" " -f1)" != "$3" ]; then rm -f -- "$tmp"; exit 3; fi',
  'mv -f -- "$tmp" "$2"',
].join("\n");

/** The parts of a project VM handle the launcher uses. */
export interface BrowserHostVm {
  name: string;
  sb: Pick<Sandbox, "currentSession" | "runCommand" | "writeFiles" | "getCommand" | "update">;
}

type FreshSandbox = Pick<Sandbox, "currentSession" | "update" | "tags" | "routes">;

export interface BrowserHostLauncherDeps {
  bundle?: () => Promise<BrowserHostBundle>;
  getSandbox?: (name: string) => Promise<FreshSandbox>;
  publishPort?: (vm: BrowserHostVm) => Promise<string>;
  fetch?: BrowserHostFetch;
  keyMaterial?: Uint8Array;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** A healthy host of an older protocol is about to be replaced: save its people's state first. */
  beforeReplace?: (client: BrowserHostClient, health: BrowserHostHealth) => Promise<void>;
}

export interface EnsuredBrowserHost {
  client: BrowserHostClient;
  hostSessionId: string;
  health: BrowserHostHealth;
  /** True when this call started the host. */
  started: boolean;
}

function clientFor(input: {
  vm: BrowserHostVm;
  projectId: string;
  baseUrl: string;
  hostSessionId: string;
  deps: BrowserHostLauncherDeps;
}): BrowserHostClient {
  const key = deriveBrowserHostKey(input.vm.name, input.hostSessionId, input.deps.keyMaterial);
  return createBrowserHostClient({
    baseUrl: input.baseUrl,
    tickets: browserTicketMinter({ key, projectId: input.projectId, now: input.deps.now }),
    fetch: input.deps.fetch,
  });
}

/** The receipt of this VM session's host and its route, without starting anything. */
async function readHostReceipt(
  vm: BrowserHostVm,
  deps: BrowserHostLauncherDeps,
): Promise<{ receipt: BrowserHostReceipt; baseUrl: string | null } | null> {
  const sessionId = vm.sb.currentSession().sessionId;
  const fresh = await (deps.getSandbox ?? defaultGetSandbox)(vm.name);
  if (fresh.currentSession().sessionId !== sessionId) return null;
  const receipt = decodeBrowserHostReceipt(fresh.tags?.[BROWSER_HOST_RECEIPT_TAG], sessionId);
  return receipt ? { receipt, baseUrl: frozenRouteUrlForPort(fresh.routes, receipt.port) } : null;
}

export async function attachBrowserHost(
  vm: BrowserHostVm,
  projectId: string,
  deps: BrowserHostLauncherDeps = {},
): Promise<{ client: BrowserHostClient; receipt: BrowserHostReceipt } | null> {
  const found = await readHostReceipt(vm, deps);
  if (!found?.baseUrl) return null;
  const client = clientFor({ vm, projectId, baseUrl: found.baseUrl, hostSessionId: found.receipt.hostSessionId, deps });
  return { client, receipt: found.receipt };
}

async function healthy(client: BrowserHostClient, hostSessionId: string): Promise<BrowserHostHealth | null> {
  try {
    const health = await client.health();
    return health.host_session_id === hostSessionId ? health : null;
  } catch {
    // An unreachable or refusing host is simply not healthy; the caller restarts it.
    return null;
  }
}

export async function ensureBrowserHost(
  vm: BrowserHostVm,
  projectId: string,
  deps: BrowserHostLauncherDeps = {},
): Promise<EnsuredBrowserHost> {
  const bundle = await (deps.bundle ?? buildBrowserHostBundle)();
  const found = await readHostReceipt(vm, deps);
  if (found) {
    const { receipt, baseUrl } = found;
    const client = baseUrl ? clientFor({ vm, projectId, baseUrl, hostSessionId: receipt.hostSessionId, deps }) : null;
    const health = client ? await healthy(client, receipt.hostSessionId) : null;
    // Never a downgrade: a host another worker of a newer deploy started is reused, not replaced.
    if (client && health && hostProtocol(health) >= BROWSER_HOST_PROTOCOL) {
      return { client, hostSessionId: receipt.hostSessionId, health, started: false };
    }
    if (client && health) {
      await deps
        .beforeReplace?.(client, health)
        .catch((error: unknown) =>
          log.warn("browser state save before a host upgrade failed", { project_id: projectId, error: String(error) }),
        );
    }
    // Stopped even without a route: an unpublished host still holds the port the new one needs.
    await killCommand(vm, receipt.cmdId);
  }
  return startBrowserHost(vm, projectId, bundle, deps);
}

/** The protocol a host reports; a host from before protocols existed is 0. */
function hostProtocol(health: BrowserHostHealth): number {
  return typeof health.protocol === "number" && Number.isInteger(health.protocol) ? health.protocol : 0;
}

/**
 * Stops this VM's browser host without starting another: its receipt's
 * command and any browser host on the host port (never another program).
 * Throws when a browser host stays up, so a caller that must know no browser
 * runs can tell.
 */
export async function stopBrowserHost(vm: BrowserHostVm, cmdId: string | null): Promise<void> {
  if (cmdId) await killCommand(vm, cmdId);
  await freeHostPort(vm, false);
}

async function freeHostPort(vm: BrowserHostVm, requireFree: boolean): Promise<void> {
  const exitCode = await runRoot(vm, "/usr/bin/bash", [
    "-c",
    BROWSER_HOST_FREE_PORT_SCRIPT,
    "browser-host-free-port",
    String(BROWSER_HOST_PORT),
    BROWSER_HOST_PIDFILE,
    BROWSER_HOST_INSTALL_DIR,
  ]);
  // 5 means no browser host holds the port (a project's own program may): nothing of ours to stop.
  if (exitCode === 0 || (exitCode === PORT_HELD_BY_OTHER && !requireFree)) return;
  throw new BrowserError(
    "browser_unavailable",
    exitCode === PORT_HELD_BY_OTHER
      ? "Another program on this project's computer is using the browser's port"
      : "The browser host port could not be freed",
    { reason: "start_failed" },
  );
}

const PORT_HELD_BY_OTHER = 5;

async function killCommand(vm: BrowserHostVm, cmdId: string): Promise<void> {
  try {
    const command = await vm.sb.getCommand(cmdId);
    await command.kill("SIGTERM");
  } catch (error) {
    // A command of a session that ended is already gone; anything else still lets the new host try its port.
    log.warn("old browser host command could not be stopped", { error: String(error) });
  }
}

async function runRoot(vm: BrowserHostVm, cmd: string, args: string[]): Promise<number> {
  const result = await runVercelRootCommand(vm.sb, {
    cmd,
    args,
    env: { PATH: VERCEL_ROOT_COMMAND_PATH },
    cwd: "/",
    signal: AbortSignal.timeout(ROOT_COMMAND_TIMEOUT_MS),
  });
  return result.exitCode;
}

async function startBrowserHost(
  vm: BrowserHostVm,
  projectId: string,
  bundle: BrowserHostBundle,
  deps: BrowserHostLauncherDeps,
): Promise<EnsuredBrowserHost> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  if ((await runRoot(vm, "/usr/bin/test", ["-d", BROWSER_IMAGE_ROOT])) !== 0) {
    throw new BrowserError("browser_unavailable", "The browser isn't installed on this project's computer yet.", {
      reason: "image_missing",
    });
  }

  // A host whose receipt was lost would keep the port the new host needs.
  await freeHostPort(vm, true);

  const staged = `/tmp/awesomic-browser-host-${randomUUID()}.js`;
  const destination = `${BROWSER_HOST_INSTALL_DIR}/host-${bundle.version}.js`;
  await vm.sb.writeFiles([{ path: staged, content: bundle.code, mode: 0o600 }]);
  const installed = await runRoot(vm, "/usr/bin/bash", [
    "-c",
    BROWSER_HOST_INSTALL_SCRIPT,
    "browser-host-install",
    staged,
    destination,
    bundle.sha256,
  ]);
  if (installed !== 0) throw new BrowserError("browser_unavailable", "The browser host could not be installed");

  const hostSessionId = randomUUID();
  const key = deriveBrowserHostKey(vm.name, hostSessionId, deps.keyMaterial);
  const command = await runVercelRootCommand(vm.sb, {
    cmd: BROWSER_HOST_BUN_PATH,
    args: [destination],
    // The key exists on the VM only here: root's /proc/<pid>/environ is 0400 and the host scrubs it after reading.
    env: {
      PATH: VERCEL_ROOT_COMMAND_PATH,
      BROWSER_HOST_KEY: encodeBrowserHostKey(key),
      BROWSER_HOST_SESSION_ID: hostSessionId,
      BROWSER_HOST_PROJECT_ID: projectId,
    },
    cwd: "/",
    detached: true,
  });
  const receipt: BrowserHostReceipt = {
    cmdId: command.cmdId,
    port: BROWSER_HOST_PORT,
    version: bundle.version,
    hostSessionId,
  };
  await writeBrowserHostReceipt(vm, receipt, deps);
  // Published after the receipt exists, so an app publication racing this one keeps the browser port.
  const published = await (deps.publishPort ?? defaultPublishPort)(vm);
  const baseUrl = frozenRouteUrlForPort([{ port: BROWSER_HOST_PORT, url: published }], BROWSER_HOST_PORT);
  if (!baseUrl) {
    await killCommand(vm, command.cmdId);
    throw new BrowserError("browser_unavailable", "The browser host route is not a sandbox origin", {
      reason: "start_failed",
    });
  }

  const client = clientFor({ vm, projectId, baseUrl, hostSessionId, deps });
  const deadline = now() + HEALTH_WAIT_MS;
  for (;;) {
    const health = await healthy(client, hostSessionId);
    if (health) return { client, hostSessionId, health, started: true };
    if (now() >= deadline) break;
    await sleep(HEALTH_POLL_MS);
  }
  await killCommand(vm, command.cmdId);
  throw new BrowserError("browser_unavailable", "The browser host did not start", { reason: "start_failed" });
}

async function writeBrowserHostReceipt(
  vm: BrowserHostVm,
  receipt: BrowserHostReceipt,
  deps: BrowserHostLauncherDeps,
): Promise<void> {
  const sessionId = vm.sb.currentSession().sessionId;
  await writeVercelSandboxTags({
    get: () => (deps.getSandbox ?? defaultGetSandbox)(vm.name),
    expectedSessionId: sessionId,
    set: { [BROWSER_HOST_RECEIPT_TAG]: encodeBrowserHostReceipt(receipt, sessionId) },
  });
}

function defaultGetSandbox(name: string): Promise<FreshSandbox> {
  return Sandbox.get({ name, resume: false, ...vercelCredentials() });
}

function defaultPublishPort(vm: BrowserHostVm): Promise<string> {
  return publishVercelPort({
    sb: vm.sb,
    name: vm.name,
    credentials: vercelCredentials(),
    role: "browser",
    port: BROWSER_HOST_PORT,
  });
}
