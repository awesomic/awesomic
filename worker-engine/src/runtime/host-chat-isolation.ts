import { existsSync, readFileSync } from "node:fs";
import { release } from "node:os";
import { SOMIC_FS_CONFINEMENT_EXECUTABLE } from "./agent-filesystem-policy.ts";

/**
 * Whether this worker can run each host chat as its own Linux user.
 *
 * The host lane needs the worker image (the Landlock helper and the user tools)
 * running as root with the eight user-switch capabilities of the dev and
 * self-host compose. The answer is computed once (at boot, or on the first host
 * spawn when nothing booted the worker) and never re-probed:
 * - `outside-image`: no confinement helper (native `bun run dev`, CI). Host
 *   spawns keep today's argv and fail closed with the helper's own ENOENT.
 * - `ready`: every check passed; host spawns switch to the chat's user.
 * - `unavailable`: inside the image but a piece is missing; every host spawn
 *   throws with `reason`. There is no single-user fallback.
 */
export type HostChatLaneState =
  | { readonly kind: "outside-image" }
  | { readonly kind: "ready" }
  | { readonly kind: "unavailable"; readonly reason: string };

/** The private compose override Production uses when it runs host turns (kill switch). */
export const HOST_LANE_OVERRIDE_FILE = "deploy/worker-host-lane.override.yml";
export const HOST_CHAT_SETPRIV = "/usr/bin/setpriv";
/** Below every chat and app uid (100000+), above system ids: never a real chat. */
export const HOST_CHAT_PROBE_UID = 99_999;
/** The tools the host prepare, launch and turn-end scripts run as root. */
const HOST_CHAT_TOOLS = ["setpriv", "useradd", "groupadd", "getent", "flock", "find", "pgrep", "git"] as const;
/** The compose `cap_add` set: Linux capability number → name. */
const HOST_CHAT_CAPABILITIES: ReadonlyArray<readonly [number, string]> = [
  [0, "CHOWN"],
  [1, "DAC_OVERRIDE"],
  [3, "FOWNER"],
  [4, "FSETID"],
  [5, "KILL"],
  [6, "SETGID"],
  [7, "SETUID"],
  [8, "SETPCAP"],
];

export interface HostChatIsolationProbe {
  helperPresent(): boolean;
  uid(): number | undefined;
  /** `/proc/self/status` text. */
  processStatus(): string;
  /** Runs argv as the worker; exit code and trimmed stdout. */
  run(argv: readonly string[]): { exitCode: number; stdout: string };
  kernelRelease(): string;
  /** `fs.protected_<name>` sysctl value, or "unknown". */
  protectedLinks(name: "symlinks" | "hardlinks"): string;
}

export interface HostChatIsolationResult {
  readonly state: HostChatLaneState;
  /** Missing pieces, one plain sentence each. Empty unless `unavailable`. */
  readonly failures: readonly string[];
  readonly warnings: readonly string[];
}

function capabilityMask(status: string): bigint | null {
  const hex = /^CapEff:\s*([0-9a-f]+)$/im.exec(status)?.[1];
  return hex ? BigInt(`0x${hex}`) : null;
}

function landlockFailure(kernel: string): string {
  const fix = kernel.includes("linuxkit")
    ? "update Docker Desktop, or use Colima/Lima with Ubuntu 24.04"
    : "use Linux 6.2 or newer (see the kernel recipe in docs/self-hosting.md)";
  return `Landlock ABI 3 is not available on kernel ${kernel}: ${fix}`;
}

/** Every check, in order; a non-root worker stops at the first (nothing below can pass). */
export function checkHostChatIsolation(probe: HostChatIsolationProbe): HostChatIsolationResult {
  if (!probe.helperPresent()) return { state: { kind: "outside-image" }, failures: [], warnings: [] };
  const failures: string[] = [];
  const warnings: string[] = [];
  const uid = probe.uid();
  if (uid !== 0) {
    failures.push(`the worker runs as uid ${uid ?? "unknown"}, not root, so it cannot switch to chat users`);
  } else {
    const mask = capabilityMask(probe.processStatus());
    const missing = HOST_CHAT_CAPABILITIES.filter(([bit]) => mask === null || (mask & (1n << BigInt(bit))) === 0n);
    if (missing.length > 0) failures.push(`capabilities missing: ${missing.map(([, name]) => name).join(", ")}`);
    const extra = mask === null ? 0n : mask & ~HOST_CHAT_CAPABILITIES.reduce((m, [bit]) => m | (1n << BigInt(bit)), 0n);
    if (extra !== 0n)
      warnings.push(
        `the worker holds capabilities beyond the host lane's eight (CapEff extra 0x${extra.toString(16)})`,
      );
    const tools = probe.run([
      "/bin/bash",
      "-c",
      `for c in ${HOST_CHAT_TOOLS.join(" ")}; do command -v "$c" >/dev/null || { echo "$c"; exit 1; }; done`,
    ]);
    if (tools.exitCode !== 0) failures.push(`tool missing from the worker image: ${tools.stdout || "unknown"}`);
    const switched = probe.run([
      HOST_CHAT_SETPRIV,
      `--reuid=${HOST_CHAT_PROBE_UID}`,
      `--regid=${HOST_CHAT_PROBE_UID}`,
      "--clear-groups",
      "--bounding-set=-all",
      "--inh-caps=-all",
      "--ambient-caps=-all",
      "--no-new-privs",
      "--",
      "/usr/bin/id",
      "-u",
    ]);
    if (switched.exitCode !== 0 || switched.stdout !== String(HOST_CHAT_PROBE_UID)) {
      failures.push("setpriv could not switch to a chat user");
    }
  }
  const landlock = probe.run([SOMIC_FS_CONFINEMENT_EXECUTABLE, "--self-test"]);
  if (landlock.exitCode !== 0) failures.push(landlockFailure(probe.kernelRelease()));
  for (const name of ["symlinks", "hardlinks"] as const) {
    if (probe.protectedLinks(name) !== "1") warnings.push(`fs.protected_${name} is not 1 on this kernel`);
  }
  const state: HostChatLaneState =
    failures.length > 0 ? { kind: "unavailable", reason: failures.join("; ") } : { kind: "ready" };
  return { state, failures, warnings };
}

export const systemHostChatIsolationProbe: HostChatIsolationProbe = {
  helperPresent: () => existsSync(SOMIC_FS_CONFINEMENT_EXECUTABLE),
  uid: () => process.getuid?.(),
  processStatus: () => readFileSync("/proc/self/status", "utf8"),
  run(argv) {
    try {
      const result = Bun.spawnSync([...argv], {
        env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
      return { exitCode: result.exitCode ?? 1, stdout: result.stdout.toString().trim() };
    } catch {
      return { exitCode: 127, stdout: "" };
    }
  },
  kernelRelease: () => release(),
  protectedLinks(name) {
    try {
      return readFileSync(`/proc/sys/fs/protected_${name}`, "utf8").trim();
    } catch {
      return "unknown";
    }
  },
};

let laneState: HostChatLaneState | null = null;

/** The lane state, probing once on first use when the worker boot did not. */
export function hostChatLaneState(): HostChatLaneState {
  laneState ??= checkHostChatIsolation(systemHostChatIsolationProbe).state;
  return laneState;
}

/** The message every host spawn fails with while the lane is unavailable. */
export function hostLaneUnavailableMessage(reason: string): string {
  return `host lane unavailable: ${reason}; the kill switch needs ${HOST_LANE_OVERRIDE_FILE}`;
}

interface BootLog {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
}

/**
 * Worker boot: decide the lane once. Without Vercel credentials (every
 * self-host and dev install) a missing piece is a boot error naming it. With
 * them (Production, which keeps its uid-1001 worker) it is one warning naming
 * the override, and host spawns fail closed with the same text. A ready lane
 * sets umask 0007, so files the root worker writes stay shared with the
 * project group; any other lane leaves the worker's umask as it is.
 */
export function checkHostChatIsolationAtBoot(
  config: { vercelToken: string | null; vercelOidcToken: string | null },
  log: BootLog,
  probe: HostChatIsolationProbe = systemHostChatIsolationProbe,
): HostChatLaneState {
  const result = checkHostChatIsolation(probe);
  for (const warning of result.warnings) log.warn(`host chat isolation: ${warning}`);
  if (result.state.kind === "outside-image") {
    log.warn(
      "host chat isolation: the confinement helper is missing, so host turns cannot run outside the worker image",
    );
  } else if (result.state.kind === "ready") {
    process.umask(0o007);
    log.info(`host chat isolation: PASS (each chat runs as its own Linux user; kernel ${probe.kernelRelease()})`);
  } else if (config.vercelToken || config.vercelOidcToken) {
    log.warn(hostLaneUnavailableMessage(result.state.reason));
  } else {
    throw new Error(`host chat isolation failed: ${result.state.reason}`);
  }
  laneState = result.state;
  return result.state;
}
