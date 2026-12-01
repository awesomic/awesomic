/**
 * CPU and memory beside the worker's minute metrics.
 *
 * The minute line says how long requests took and how long the event loop
 * froze, but not whether the machine was running out of processor or memory —
 * the two limits that decide how many simultaneous agent turns production can
 * take. Those were only visible to someone logged into the server. The worker
 * reads them itself, from places a container can see: its own process, its
 * cgroup v2 (the container's memory and CPU, and their limits), and the host's
 * /proc (CPU, load and memory of the whole machine, the database's container
 * included), plus free space on the two disks the machine writes to.
 *
 * The same CPU reading, taken at every event-loop lag tick, also tells a stall
 * line whether the frozen worker's process was on the CPU or off it.
 *
 * Every value it cannot read is null, never zero: a missing file is "unknown",
 * not "idle".
 */

import { readFileSync, statfsSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";

export interface ResourceUsage {
  /** Share of one core this process used since the previous sample: 250 means two and a half cores. */
  process_cpu_pct: number | null;
  process_rss_mb: number;
  /**
   * The worker container's working set, cgroup v2: memory in use minus the
   * page cache the kernel can drop (`inactive_file`). It is what `docker stats`
   * shows, and what nears the limit before the kernel kills a process.
   */
  container_memory_mb: number | null;
  container_memory_limit_mb: number | null;
  /**
   * Share of one core the whole container used since the previous sample —
   * the worker and every child it started (ffmpeg, renders, provider CLIs) —
   * from cgroup v2 `cpu.stat`. Compare it with `container_cpus` × 100.
   */
  container_cpu_pct: number | null;
  /** CPUs the container may use: its `cpu.max` quota, or every host CPU when it has none. */
  container_cpus: number | null;
  /**
   * Share of one core the whole machine used since the previous sample, from
   * `/proc/stat`, which a container reads unscoped: every container, the
   * database included. Compare it with `host_cpus` × 100. Unlike `host_load_1m`
   * it is time spent computing, not processes waiting, so a disk-bound database
   * cannot raise it. Stolen time counts as busy (see `parseProcStatCpu`).
   */
  host_cpu_pct: number | null;
  /** The whole machine: every container, the database included. */
  host_load_1m: number;
  /** The machine's CPUs: the `cpuN` lines of the `/proc/stat` reading behind `host_cpu_pct`, else the process's own count. */
  host_cpus: number;
  host_memory_total_mb: number | null;
  host_memory_available_mb: number | null;
  /**
   * The machine's own disk, read through the container's root: an overlay
   * reports the filesystem under it, the one Docker and the database's volume
   * live on.
   */
  host_disk_total_mb: number | null;
  /** Space an unprivileged process can still write; the worker hits "disk full" when it reaches 0. */
  host_disk_available_mb: number | null;
  /** The disk under the artifacts root: in Production the separately attached volume with every project's files. */
  artifacts_disk_total_mb: number | null;
  artifacts_disk_available_mb: number | null;
}

/** The `statfs` fields a disk reading needs. */
export interface DiskStat {
  bsize: number;
  blocks: number;
  bavail: number;
}

export interface ResourceUsageDeps {
  now?: () => number;
  cpuUsage?: () => { user: number; system: number };
  rssBytes?: () => number;
  readFile?: (path: string) => string | null;
  loadavg?: () => number[];
  cpuCount?: () => number;
  statfs?: (path: string) => DiskStat | null;
  artifactsRoot?: string;
}

const MB = 1_048_576;

function statfsOrNull(path: string): DiskStat | null {
  try {
    return statfsSync(path);
  } catch {
    return null;
  }
}

/** Total and still-writable MB of one `statfs` reading; both null when the disk cannot be read. */
export function diskMb(stat: DiskStat | null): { total: number | null; available: number | null } {
  if (!stat || !(stat.bsize > 0) || !(stat.blocks > 0)) return { total: null, available: null };
  return { total: Math.round((stat.blocks * stat.bsize) / MB), available: Math.round((stat.bavail * stat.bsize) / MB) };
}

function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** A cgroup file holding one non-negative integer, or null (unreadable, empty, `max`). */
function cgroupInteger(text: string | null): number | null {
  const trimmed = text?.trim();
  return trimmed && /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

function bytesToMb(text: string | null): number | null {
  const value = cgroupInteger(text);
  return value === null ? null : Math.round(value / MB);
}

/**
 * Working set from cgroup v2 `memory.current` and `memory.stat`: usage minus
 * `inactive_file`. Null when either is unreadable, so page cache is never
 * reported as used memory. The two files are read a moment apart, so a
 * negative difference is clamped to zero.
 */
export function cgroupWorkingSetBytes(memoryCurrent: string | null, memoryStat: string | null): number | null {
  const usage = cgroupInteger(memoryCurrent);
  const inactive = memoryStat?.match(/^inactive_file (\d+)$/m);
  if (usage === null || !inactive) return null;
  return Math.max(0, usage - Number(inactive[1]));
}

/**
 * CPUs a cgroup v2 `cpu.max` (`<quota> <period>` in microseconds) allows:
 * `600000 100000` is 6. `max` means no quota, so the container may use every
 * host CPU. Null when the file is unreadable or malformed.
 */
export function cgroupCpuLimit(cpuMax: string | null, hostCpus: number): number | null {
  const match = cpuMax?.trim().match(/^(max|\d+) (\d+)$/);
  if (!match) return null;
  if (match[1] === "max") return hostCpus;
  const period = Number(match[2]);
  return period > 0 ? Math.round((Number(match[1]) / period) * 100) / 100 : null;
}

/** `usage_usec` from a cgroup v2 `cpu.stat`: CPU time of every process in the cgroup, or null when absent. */
export function cgroupCpuUsageUsec(cpuStat: string | null): number | null {
  const match = cpuStat?.match(/^usage_usec (\d+)$/m);
  return match ? Number(match[1]) : null;
}

/** One `/proc/meminfo` field in MB (the file reports kB), or null when absent. */
export function parseMeminfoMb(meminfo: string, field: string): number | null {
  const match = meminfo.match(new RegExp(`^${field}:\\s+(\\d+) kB`, "m"));
  return match ? Math.round(Number(match[1]) / 1024) : null;
}

/**
 * Busy and total CPU ticks of the whole machine from `/proc/stat`'s aggregate
 * `cpu` line, and how many CPUs those ticks cover (its `cpuN` lines), so the
 * ratio and the CPU count come from one reading. Busy is everything but idle and
 * iowait: user, nice, system, irq, softirq and steal — time the hypervisor gave
 * another tenant was not ours to use, so heavy steal reads as busy, not as
 * headroom. Guest time is already counted inside user and nice, so it is not
 * added again. Null when the aggregate line is missing or short, or no CPU line is.
 */
export function parseProcStatCpu(stat: string | null): { busy: number; total: number; cpus: number } | null {
  const fields = stat?.match(/^cpu\s+(\d+(?:\s+\d+){7,})/m)?.[1];
  const cpus = stat?.match(/^cpu\d+\s/gm)?.length ?? 0;
  if (!fields || cpus === 0) return null;
  // The pattern guarantees at least eight fields, so `?? 0` never applies.
  const tick = fields.split(/\s+/).map(Number);
  const field = (i: number) => tick[i] ?? 0;
  const busy = field(0) + field(1) + field(2) + field(5) + field(6) + field(7);
  return { busy, total: busy + field(3) + field(4), cpus };
}

/** `throttled_usec` from a cgroup v2 `cpu.stat`, or null when absent. */
export function parseCgroupThrottledUsec(cpuStat: string): number | null {
  const match = cpuStat.match(/^throttled_usec (\d+)$/m);
  return match ? Number(match[1]) : null;
}

function hostLoad1m(load: () => number[]): number {
  return Math.round((load()[0] ?? 0) * 100) / 100;
}

/** Percent of `elapsedMs` that `cpuMs` covers; null for an empty window. */
function busyPct(cpuMs: number, elapsedMs: number): number | null {
  return elapsedMs > 0 ? Math.round((cpuMs / elapsedMs) * 100) : null;
}

/** CPU this process used since the previous call and the wall time that covers; null on the first call. */
function createCpuDelta(now: () => number, cpuUsage: () => { user: number; system: number }) {
  let previous: { at: number; cpuMicros: number } | null = null;
  return (): { elapsedMs: number; cpuMs: number } | null => {
    const at = now();
    const cpu = cpuUsage();
    const cpuMicros = cpu.user + cpu.system;
    const delta = previous ? { elapsedMs: at - previous.at, cpuMs: (cpuMicros - previous.cpuMicros) / 1000 } : null;
    previous = { at, cpuMicros };
    return delta;
  };
}

export function createResourceUsageSampler(deps: ResourceUsageDeps = {}) {
  const cpuDelta = createCpuDelta(deps.now ?? (() => performance.now()), deps.cpuUsage ?? (() => process.cpuUsage()));
  const rssBytes = deps.rssBytes ?? (() => process.memoryUsage().rss);
  const readFile = deps.readFile ?? readFileOrNull;
  const load = deps.loadavg ?? loadavg;
  const cpuCount = deps.cpuCount ?? (() => cpus().length);
  const statfs = deps.statfs ?? statfsOrNull;
  const artifactsRoot = deps.artifactsRoot ?? join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
  let previousContainerUsec: number | null = null;
  let previousHostTicks: { busy: number; total: number } | null = null;

  return {
    /** Usage now; CPU covers the time since the previous call. */
    sample(): ResourceUsage {
      const cpu = cpuDelta();
      const process_cpu_pct = cpu ? busyPct(cpu.cpuMs, cpu.elapsedMs) : null;
      // The root cgroup (no container: a bare host run, `cgroup: host`) has a
      // cpu.stat for the whole machine but never a cpu.max, so without cpu.max
      // the container's CPU is unknown rather than the host's.
      const cpuMax = readFile("/sys/fs/cgroup/cpu.max");
      const containerUsec = cpuMax === null ? null : cgroupCpuUsageUsec(readFile("/sys/fs/cgroup/cpu.stat"));
      // Over the same window as the process share, so the two read side by side.
      const container_cpu_pct =
        cpu && containerUsec !== null && previousContainerUsec !== null
          ? busyPct((containerUsec - previousContainerUsec) / 1000, cpu.elapsedMs)
          : null;
      previousContainerUsec = containerUsec;

      const meminfo = readFile("/proc/meminfo");
      const hostTicks = parseProcStatCpu(readFile("/proc/stat"));
      // One count for the machine's CPUs: the reading its CPU share comes from, so
      // the share and `host_cpus` × 100 always agree; the process's view only without it.
      const hostCpus = hostTicks?.cpus ?? cpuCount();
      // Ticks count every CPU, so the busy share of them times the CPU count is cores busy.
      const tickSpan = hostTicks && previousHostTicks ? hostTicks.total - previousHostTicks.total : 0;
      const host_cpu_pct =
        hostTicks && previousHostTicks && tickSpan > 0
          ? Math.round(((hostTicks.busy - previousHostTicks.busy) / tickSpan) * hostCpus * 100)
          : null;
      previousHostTicks = hostTicks;
      const workingSet = cgroupWorkingSetBytes(
        readFile("/sys/fs/cgroup/memory.current"),
        readFile("/sys/fs/cgroup/memory.stat"),
      );
      const hostDisk = diskMb(statfs("/"));
      const artifactsDisk = diskMb(statfs(artifactsRoot));
      return {
        process_cpu_pct,
        process_rss_mb: Math.round(rssBytes() / MB),
        container_memory_mb: workingSet === null ? null : Math.round(workingSet / MB),
        // "max" means no limit; it is not a number, so it reads as null.
        container_memory_limit_mb: bytesToMb(readFile("/sys/fs/cgroup/memory.max")),
        container_cpu_pct,
        container_cpus: cgroupCpuLimit(cpuMax, hostCpus),
        host_cpu_pct,
        host_load_1m: hostLoad1m(load),
        host_cpus: hostCpus,
        host_memory_total_mb: meminfo === null ? null : parseMeminfoMb(meminfo, "MemTotal"),
        host_memory_available_mb: meminfo === null ? null : parseMeminfoMb(meminfo, "MemAvailable"),
        host_disk_total_mb: hostDisk.total,
        host_disk_available_mb: hostDisk.available,
        artifacts_disk_total_mb: artifactsDisk.total,
        artifacts_disk_available_mb: artifactsDisk.available,
      };
    },
  };
}

/** CPU use beside one event-loop lag sample: how much of the time since the previous sample this process ran. */
export interface StallCpuReading {
  /**
   * Wall time since the previous lag sample: the stall plus one full sampler
   * interval, and the blocking code may have started anywhere inside that
   * interval. A fully busy stall therefore reads between stall / (stall +
   * interval) and 100%,
   * so at least 80% for a 2 s stall at the 500 ms interval.
   */
  window_ms: number;
  /** CPU this process used in that window, every thread (the garbage collector's included). */
  cpu_ms: number;
  cpu_busy_pct: number | null;
  /**
   * Throttled time the kernel charged to the whole container's cgroup in that
   * window (cgroup v2 `cpu.stat` `throttled_usec`); null when unreadable. The
   * kernel sums every per-CPU run queue's throttled stretch into this one
   * counter, so under a multi-CPU quota it can read far above `window_ms`:
   * read it as "the quota bit during this stall", not as a share of the stall.
   * Container-wide, not the worker's own: a busy child process raises it too,
   * so it never proves the worker was the one held.
   */
  throttled_ms: number | null;
  /** The whole machine's 1-minute load, the database's container included. */
  host_load_1m: number;
}

/**
 * A stall only says the loop stopped, not why. CPU here is the whole process —
 * every thread, so the HTTP, file-system and collector threads too — which
 * makes only one direction conclusive: `cpu_ms` far below `stall_ms` means the
 * JS thread was off the CPU; `cpu_ms` near or above `stall_ms` is usually our
 * own code or the collector, but another thread can produce it. A worker off
 * the CPU used almost none — waiting in synchronous I/O, on a busy
 * host, or while the container hit its CPU quota. `throttled_ms` is the
 * container's throttling, summed over its per-CPU run queues (so it can exceed
 * the window), not the worker's: it says the quota was hit in the same window,
 * not that the quota is what held the worker.
 * Call `sample` at every lag tick, so a stall's reading covers exactly that stall.
 */
export function createStallCpuMeter(deps: Pick<ResourceUsageDeps, "now" | "cpuUsage" | "readFile" | "loadavg"> = {}) {
  const cpuDelta = createCpuDelta(deps.now ?? (() => performance.now()), deps.cpuUsage ?? (() => process.cpuUsage()));
  const readFile = deps.readFile ?? readFileOrNull;
  const load = deps.loadavg ?? loadavg;
  // Only a container's own cgroup has a cpu.max; the root cgroup's cpu.stat
  // reads throttled_usec 0 for the whole machine, which is unknown, not "never
  // throttled" — the same rule as the minute sampler.
  const readThrottledUsec = (): number | null => {
    if (readFile("/sys/fs/cgroup/cpu.max") === null) return null;
    const stat = readFile("/sys/fs/cgroup/cpu.stat");
    return stat === null ? null : parseCgroupThrottledUsec(stat);
  };
  cpuDelta();
  let previousThrottledUsec = readThrottledUsec();

  return {
    /** Usage since the previous call (or since the meter was created). */
    sample(): StallCpuReading {
      const cpu = cpuDelta() ?? { elapsedMs: 0, cpuMs: 0 };
      const throttledUsec = readThrottledUsec();
      const throttled_ms =
        throttledUsec === null || previousThrottledUsec === null
          ? null
          : Math.round((throttledUsec - previousThrottledUsec) / 1000);
      previousThrottledUsec = throttledUsec;
      return {
        window_ms: Math.round(cpu.elapsedMs),
        cpu_ms: Math.round(cpu.cpuMs),
        cpu_busy_pct: busyPct(cpu.cpuMs, cpu.elapsedMs),
        throttled_ms,
        host_load_1m: hostLoad1m(load),
      };
    },
  };
}
