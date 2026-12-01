import { describe, expect, test } from "bun:test";
import {
  cgroupCpuLimit,
  cgroupCpuUsageUsec,
  cgroupWorkingSetBytes,
  createResourceUsageSampler,
  createStallCpuMeter,
  type DiskStat,
  diskMb,
  parseCgroupThrottledUsec,
  parseMeminfoMb,
  parseProcStatCpu,
} from "../resource-usage.ts";

const MEMINFO = "MemTotal:       16384000 kB\nMemFree:          100000 kB\nMemAvailable:    4096000 kB\n";
const MB = 1_048_576;
/** 4 KB blocks in one GB. */
const GB_BLOCKS = (1024 * MB) / 4096;
// The head of a real cgroup v2 memory.stat, read from a running container: most
// of what memory.current counts there is file cache, not memory the process holds.
const MEMORY_STAT = [
  "anon 9940992",
  "file 145891328",
  "kernel 14688256",
  "shmem 41230336",
  "file_mapped 37556224",
  "inactive_anon 50536448",
  "active_anon 634880",
  `inactive_file ${2 * 1024 * MB}`,
  "active_file 9154560",
  "",
].join("\n");

function fakeHost(files: Record<string, string>, disks: Record<string, DiskStat> = {}) {
  let t = 0;
  let cpu = { user: 0, system: 0 };
  return {
    advance(ms: number, cpuMicros: number) {
      t += ms;
      cpu = { user: cpu.user + cpuMicros, system: cpu.system };
    },
    deps: {
      now: () => t,
      cpuUsage: () => cpu,
      rssBytes: () => 512 * 1_048_576,
      readFile: (path: string) => files[path] ?? null,
      loadavg: () => [3.25, 2, 1],
      cpuCount: () => 8,
      statfs: (path: string) => disks[path] ?? null,
      artifactsRoot: "/app/worker-engine/artifacts",
    },
  };
}

/** A /proc/stat: the aggregate line, one line per CPU, then the rest of the file. */
function procStat(
  ticks: {
    user: number;
    nice: number;
    system: number;
    idle: number;
    iowait: number;
    irq: number;
    softirq: number;
    steal: number;
  },
  cpus: number,
): string {
  const { user, nice, system, idle, iowait, irq, softirq, steal } = ticks;
  // guest (500) is already inside user, so it must not be counted again.
  const perCpu = Array.from({ length: cpus }, (_, i) => `cpu${i} 1 0 1 1 0 0 0 0 0 0`).join("\n");
  return `cpu  ${user} ${nice} ${system} ${idle} ${iowait} ${irq} ${softirq} ${steal} 500 0\n${perCpu}\nintr 1\nctxt 2\n`;
}

const ZERO_TICKS = { user: 0, nice: 0, system: 0, idle: 0, iowait: 0, irq: 0, softirq: 0, steal: 0 };

describe("whole-machine CPU from /proc/stat", () => {
  test("busy is everything but idle and I/O wait — stolen time included, guest time not counted twice", () => {
    const stat = procStat(
      { user: 100, nice: 7, system: 50, idle: 800, iowait: 30, irq: 11, softirq: 13, steal: 20 },
      2,
    );
    expect(parseProcStatCpu(stat)).toEqual({ busy: 201, total: 1031, cpus: 2 });
  });

  test("an unreadable or malformed file is unknown", () => {
    expect(parseProcStatCpu(null)).toBeNull();
    expect(parseProcStatCpu("cpu0 1 2 3 4 5 6 7 8\n")).toBeNull();
    expect(parseProcStatCpu("cpu  1 2\ncpu0 1 2\n")).toBeNull();
    // An aggregate line with no per-CPU line cannot say how many CPUs it covers.
    expect(parseProcStatCpu("cpu  1 2 3 4 5 6 7 8 0 0\n")).toBeNull();
  });

  test("the machine's CPU is the share of one core busy since the last sample, across every CPU", () => {
    const files: Record<string, string> = { "/proc/stat": procStat(ZERO_TICKS, 8) };
    const host = fakeHost(files);
    const sampler = createResourceUsageSampler(host.deps);
    expect(sampler.sample().host_cpu_pct).toBeNull();
    // Across 8 CPUs, 4 800 ticks pass between the samples and 1 200 of them are busy: two whole cores of eight.
    host.advance(60_000, 0);
    files["/proc/stat"] = procStat(
      { user: 700, nice: 100, system: 200, idle: 3_400, iowait: 200, irq: 50, softirq: 50, steal: 100 },
      8,
    );
    expect(sampler.sample().host_cpu_pct).toBe(200);
  });

  test("the machine's CPU count is the /proc/stat reading's, so the share and host_cpus × 100 agree", () => {
    // The process sees 8 CPUs, the reading covers 4: 1 200 busy of 4 800 ticks is one core of four.
    const files: Record<string, string> = { "/proc/stat": procStat(ZERO_TICKS, 4) };
    const host = fakeHost(files);
    const sampler = createResourceUsageSampler(host.deps);
    sampler.sample();
    files["/proc/stat"] = procStat({ ...ZERO_TICKS, user: 1_200, idle: 3_600 }, 4);
    const usage = sampler.sample();
    expect(usage.host_cpu_pct).toBe(100);
    expect(usage.host_cpus).toBe(4);
  });

  test("without /proc/stat the CPU count is the process's own view", () => {
    expect(createResourceUsageSampler(fakeHost({}).deps).sample().host_cpus).toBe(8);
  });

  test("without /proc/stat, or with no ticks between samples, the machine's CPU is unknown, never idle", () => {
    const files: Record<string, string> = {};
    const sampler = createResourceUsageSampler(fakeHost(files).deps);
    sampler.sample();
    expect(sampler.sample().host_cpu_pct).toBeNull();
    files["/proc/stat"] = procStat({ ...ZERO_TICKS, user: 10, idle: 10 }, 2);
    sampler.sample();
    expect(sampler.sample().host_cpu_pct).toBeNull();
  });
});

describe("worker resource usage in the minute line", () => {
  test("CPU is the share of one core used since the last sample; the first sample has none", () => {
    const host = fakeHost({});
    const sampler = createResourceUsageSampler(host.deps);
    expect(sampler.sample().process_cpu_pct).toBeNull();
    // 60 s of wall time, 150 s of CPU time: two and a half cores busy.
    host.advance(60_000, 150_000_000);
    expect(sampler.sample().process_cpu_pct).toBe(250);
  });

  test("container CPU counts every process in the container, children included, not just the worker", () => {
    const files: Record<string, string> = {
      "/sys/fs/cgroup/cpu.max": "600000 100000\n",
      "/sys/fs/cgroup/cpu.stat": "usage_usec 1000000\nuser_usec 800000\n",
    };
    const host = fakeHost(files);
    const sampler = createResourceUsageSampler(host.deps);
    expect(sampler.sample().container_cpu_pct).toBeNull();
    // Over 60 s the worker itself used 30 s of CPU, while an ffmpeg child it
    // started pushed the container to 240 s: four cores busy, half a core of it ours.
    host.advance(60_000, 30_000_000);
    files["/sys/fs/cgroup/cpu.stat"] = "usage_usec 241000000\nuser_usec 200000000\n";
    const usage = sampler.sample();
    expect(usage.process_cpu_pct).toBe(50);
    expect(usage.container_cpu_pct).toBe(400);
  });

  test("container CPU is unknown when cpu.stat cannot be read", () => {
    const host = fakeHost({ "/sys/fs/cgroup/cpu.max": "600000 100000\n" });
    const sampler = createResourceUsageSampler(host.deps);
    sampler.sample();
    host.advance(60_000, 1_000_000);
    expect(sampler.sample().container_cpu_pct).toBeNull();
    expect(cgroupCpuUsageUsec("user_usec 5\n")).toBeNull();
  });

  test("outside a container the machine-wide cpu.stat is not reported as the container's", () => {
    // The root cgroup: cpu.stat covers every process on the host, and there is no cpu.max.
    const files: Record<string, string> = { "/sys/fs/cgroup/cpu.stat": "usage_usec 1000000\n" };
    const host = fakeHost(files);
    const sampler = createResourceUsageSampler(host.deps);
    sampler.sample();
    host.advance(60_000, 1_000_000);
    files["/sys/fs/cgroup/cpu.stat"] = "usage_usec 900000000\n";
    const usage = sampler.sample();
    expect(usage.container_cpu_pct).toBeNull();
    expect(usage.container_cpus).toBeNull();
  });

  test("an empty cgroup file is unknown, not zero", () => {
    const usage = createResourceUsageSampler(
      fakeHost({
        "/sys/fs/cgroup/memory.max": "",
        "/sys/fs/cgroup/memory.current": "\n",
        "/sys/fs/cgroup/memory.stat": MEMORY_STAT,
      }).deps,
    ).sample();
    expect(usage.container_memory_limit_mb).toBeNull();
    expect(usage.container_memory_mb).toBeNull();
  });

  test("container memory is the working set: usage minus the page cache the kernel can drop", () => {
    const host = fakeHost({
      "/sys/fs/cgroup/memory.current": `${3 * 1024 * MB}\n`,
      "/sys/fs/cgroup/memory.stat": MEMORY_STAT,
      "/sys/fs/cgroup/memory.max": "max\n",
    });
    const usage = createResourceUsageSampler(host.deps).sample();
    // 3 GiB in use, 2 GiB of it inactive file cache: 1 GiB is the working set.
    expect(usage.container_memory_mb).toBe(1024);
    expect(usage.container_memory_limit_mb).toBeNull();
  });

  test("without memory.stat the working set is unknown, never the cache-inflated usage", () => {
    const usage = createResourceUsageSampler(
      fakeHost({ "/sys/fs/cgroup/memory.current": `${3 * 1024 * MB}` }).deps,
    ).sample();
    expect(usage.container_memory_mb).toBeNull();
    expect(cgroupWorkingSetBytes(`${3 * MB}`, "anon 1\nfile 2\n")).toBeNull();
    expect(cgroupWorkingSetBytes(null, MEMORY_STAT)).toBeNull();
  });

  test("cache counted after the usage read never turns the working set negative", () => {
    expect(cgroupWorkingSetBytes(`${MB}`, MEMORY_STAT)).toBe(0);
  });

  test("container CPUs come from the cpu.max quota, not the host's core count", () => {
    const host = fakeHost({ "/sys/fs/cgroup/cpu.max": "600000 100000\n" });
    const usage = createResourceUsageSampler(host.deps).sample();
    expect(usage.container_cpus).toBe(6);
    expect(usage.host_cpus).toBe(8);
    expect(cgroupCpuLimit("150000 100000", 8)).toBe(1.5);
  });

  test("a container without a CPU quota may use every host CPU", () => {
    const host = fakeHost({ "/sys/fs/cgroup/cpu.max": "max 100000\n" });
    expect(createResourceUsageSampler(host.deps).sample().container_cpus).toBe(8);
  });

  test("an unreadable or malformed cpu.max is unknown, not the host count", () => {
    expect(createResourceUsageSampler(fakeHost({}).deps).sample().container_cpus).toBeNull();
    expect(cgroupCpuLimit("", 8)).toBeNull();
    expect(cgroupCpuLimit("600000", 8)).toBeNull();
    expect(cgroupCpuLimit("600000 0", 8)).toBeNull();
  });

  test("host load, CPU count and memory are read from the machine the container runs on", () => {
    const host = fakeHost({ "/proc/meminfo": MEMINFO, "/sys/fs/cgroup/memory.max": `${8 * 1024 * 1_048_576}` });
    const usage = createResourceUsageSampler(host.deps).sample();
    expect(usage).toMatchObject({
      process_rss_mb: 512,
      container_memory_limit_mb: 8192,
      host_load_1m: 3.25,
      host_cpus: 8,
      host_memory_total_mb: 16000,
      host_memory_available_mb: 4000,
    });
  });

  test("a file it cannot read is reported as unknown, never as zero", () => {
    const usage = createResourceUsageSampler(fakeHost({}).deps).sample();
    expect(usage.container_memory_mb).toBeNull();
    expect(usage.container_cpus).toBeNull();
    expect(usage.container_cpu_pct).toBeNull();
    expect(usage.host_memory_available_mb).toBeNull();
  });

  test("disk space is read for the machine's own disk and for the disk under the artifacts root", () => {
    const usage = createResourceUsageSampler(
      fakeHost(
        {},
        {
          // 160 GB machine disk with 40 GB writable; 500 GB attached volume with 450 GB writable.
          "/": { bsize: 4096, blocks: 160 * GB_BLOCKS, bavail: 40 * GB_BLOCKS },
          "/app/worker-engine/artifacts": { bsize: 4096, blocks: 500 * GB_BLOCKS, bavail: 450 * GB_BLOCKS },
        },
      ).deps,
    ).sample();
    expect(usage).toMatchObject({
      host_disk_total_mb: 160 * 1024,
      host_disk_available_mb: 40 * 1024,
      artifacts_disk_total_mb: 500 * 1024,
      artifacts_disk_available_mb: 450 * 1024,
    });
  });

  test("a disk it cannot read is unknown, never empty or full", () => {
    const usage = createResourceUsageSampler(fakeHost({}).deps).sample();
    expect(usage.host_disk_total_mb).toBeNull();
    expect(usage.artifacts_disk_available_mb).toBeNull();
    expect(diskMb({ bsize: 0, blocks: 10, bavail: 5 })).toEqual({ total: null, available: null });
    expect(diskMb({ bsize: 4096, blocks: 0, bavail: 0 })).toEqual({ total: null, available: null });
  });

  test("meminfo parsing ignores lines it does not need", () => {
    expect(parseMeminfoMb(MEMINFO, "MemAvailable")).toBe(4000);
    expect(parseMeminfoMb(MEMINFO, "SwapTotal")).toBeNull();
  });
});

describe("stall CPU meter (was the worker computing, or held off the CPU?)", () => {
  const CPU_STAT = "/sys/fs/cgroup/cpu.stat";
  // A container's own cgroup: only there does cpu.stat describe the container.
  const CPU_MAX = { "/sys/fs/cgroup/cpu.max": "600000 100000\n" };
  const cpuStat = (throttledUsec: number) => `usage_usec 9000\nnr_throttled 3\nthrottled_usec ${throttledUsec}\n`;

  test("reads the container's throttled time from cgroup v2 cpu.stat", () => {
    expect(parseCgroupThrottledUsec(cpuStat(250_000))).toBe(250_000);
    expect(parseCgroupThrottledUsec("usage_usec 9000\n")).toBeNull();
    expect(parseCgroupThrottledUsec("throttled_usec x\n")).toBeNull();
  });

  test("a worker busy in its own code used about the whole window", () => {
    const files = { ...CPU_MAX, [CPU_STAT]: cpuStat(0) };
    const host = fakeHost(files);
    const meter = createStallCpuMeter(host.deps);
    host.advance(2_500, 2_400_000);
    expect(meter.sample()).toEqual({
      window_ms: 2_500,
      cpu_ms: 2_400,
      cpu_busy_pct: 96,
      throttled_ms: 0,
      host_load_1m: 3.25,
    });
  });

  test("a worker held off the CPU used almost none of it, and the container's throttling in the same window shows", () => {
    const files = { ...CPU_MAX, [CPU_STAT]: cpuStat(0) };
    const host = fakeHost(files);
    const meter = createStallCpuMeter(host.deps);
    host.advance(2_000, 40_000);
    // Summed over the container's per-CPU run queues, so it can exceed the window.
    files[CPU_STAT] = cpuStat(7_600_000);
    expect(meter.sample()).toMatchObject({ window_ms: 2_000, cpu_ms: 40, cpu_busy_pct: 2, throttled_ms: 7_600 });
  });

  test("each sample covers only the time since the previous one", () => {
    const host = fakeHost({});
    const meter = createStallCpuMeter(host.deps);
    host.advance(500, 100_000);
    meter.sample();
    host.advance(500, 50_000);
    expect(meter.sample()).toMatchObject({ window_ms: 500, cpu_ms: 50, cpu_busy_pct: 10 });
  });

  test("outside a container the machine-wide cpu.stat leaves throttling unknown, not zero", () => {
    // The root cgroup (a bare host run, `cgroup: host`) has a cpu.stat that reads
    // throttled_usec 0 but no cpu.max, exactly as the minute sampler treats it.
    const host = fakeHost({ [CPU_STAT]: cpuStat(0) });
    const meter = createStallCpuMeter(host.deps);
    host.advance(1_000, 0);
    expect(meter.sample().throttled_ms).toBeNull();
  });

  test("no readable cgroup leaves throttling unknown (null), never zero", () => {
    const host = fakeHost({});
    const meter = createStallCpuMeter(host.deps);
    host.advance(1_000, 0);
    expect(meter.sample().throttled_ms).toBeNull();
  });
});
