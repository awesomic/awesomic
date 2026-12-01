import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  checkHostChatIsolation,
  checkHostChatIsolationAtBoot,
  HOST_CHAT_PROBE_UID,
  HOST_CHAT_SETPRIV,
  HOST_LANE_OVERRIDE_FILE,
  type HostChatIsolationProbe,
  hostChatLaneState,
} from "@/runtime/host-chat-isolation.ts";

/** CapEff of the compose worker: CHOWN DAC_OVERRIDE FOWNER FSETID KILL SETGID SETUID SETPCAP. */
const EIGHT_CAPS = "00000000000001fb";

function probe(
  overrides: Partial<HostChatIsolationProbe> & { runs?: Record<string, { exitCode: number; stdout: string }> } = {},
): HostChatIsolationProbe {
  const runs = overrides.runs ?? {};
  return {
    helperPresent: () => true,
    uid: () => 0,
    processStatus: () => `Name:\tbun\nCapEff:\t${EIGHT_CAPS}\n`,
    run: (argv) => {
      const key = Object.keys(runs).find((name) => argv.join(" ").includes(name));
      if (key) return runs[key] as { exitCode: number; stdout: string };
      if (argv[0] === "/usr/bin/setpriv") return { exitCode: 0, stdout: String(HOST_CHAT_PROBE_UID) };
      return { exitCode: 0, stdout: "" };
    },
    kernelRelease: () => "6.8.0-45-generic",
    protectedLinks: () => "1",
    ...overrides,
  };
}

const NO_VERCEL = { vercelToken: null, vercelOidcToken: null };
const WITH_VERCEL = { vercelToken: "set", vercelOidcToken: null };
const quiet = () => {
  const lines: { level: string; message: string }[] = [];
  return {
    lines,
    info: (message: string) => lines.push({ level: "info", message }),
    warn: (message: string) => lines.push({ level: "warn", message }),
  };
};
const originalUmask = process.umask();

afterEach(() => {
  process.umask(originalUmask);
});

// The lane is process-wide: give later test files this machine's real answer back.
afterAll(() => {
  checkHostChatIsolationAtBoot(WITH_VERCEL, quiet());
  process.umask(originalUmask);
});

describe("host chat isolation self-test", () => {
  test("the compose worker passes", () => {
    expect(checkHostChatIsolation(probe())).toEqual({ state: { kind: "ready" }, failures: [], warnings: [] });
  });

  test.each([
    ["not root", probe({ uid: () => 1001 }), "the worker runs as uid 1001, not root"],
    [
      "a capability missing",
      probe({ processStatus: () => "CapEff:\t00000000000000fb\n" }),
      "capabilities missing: SETPCAP",
    ],
    [
      "a tool missing",
      probe({ runs: { "command -v": { exitCode: 1, stdout: "useradd" } } }),
      "tool missing from the worker image: useradd",
    ],
    [
      "setpriv failing",
      probe({ runs: { "--reuid=": { exitCode: 1, stdout: "" } } }),
      "setpriv could not switch to a chat user",
    ],
    [
      "Landlock below ABI 3",
      probe({ runs: { "--self-test": { exitCode: 70, stdout: "" } } }),
      "Landlock ABI 3 is not available on kernel 6.8.0-45-generic: use Linux 6.2 or newer (see the kernel recipe in docs/self-hosting.md)",
    ],
    [
      "Landlock missing on Docker Desktop",
      probe({ kernelRelease: () => "6.10.14-linuxkit", runs: { "--self-test": { exitCode: 70, stdout: "" } } }),
      "update Docker Desktop, or use Colima/Lima with Ubuntu 24.04",
    ],
  ])("%s is its own named boot error without Vercel credentials", (_name, failing, message) => {
    const log = quiet();
    expect(() => checkHostChatIsolationAtBoot(NO_VERCEL, log, failing)).toThrow(message);
    expect(process.umask()).toBe(originalUmask);
  });

  test("Production (Vercel credentials, uid-1001 worker) warns once and fails host spawns closed", () => {
    const log = quiet();
    const state = checkHostChatIsolationAtBoot(WITH_VERCEL, log, probe({ uid: () => 1001 }));
    expect(state.kind).toBe("unavailable");
    const warning = log.lines.filter((line) => line.level === "warn");
    expect(warning).toHaveLength(1);
    expect(warning[0]?.message).toBe(
      `host lane unavailable: the worker runs as uid 1001, not root, so it cannot switch to chat users; the kill switch needs ${HOST_LANE_OVERRIDE_FILE}`,
    );
    expect(hostChatLaneState()).toEqual(state);
    // Production's umask is untouched.
    expect(process.umask()).toBe(originalUmask);
  });

  test("outside the worker image (native dev) boots with one warning, as main does", () => {
    const log = quiet();
    expect(checkHostChatIsolationAtBoot(NO_VERCEL, log, probe({ helperPresent: () => false })).kind).toBe(
      "outside-image",
    );
    expect(log.lines.map((line) => line.level)).toEqual(["warn"]);
  });

  test("a ready lane logs the PASS line and shares new files with the group", () => {
    const log = quiet();
    expect(checkHostChatIsolationAtBoot(NO_VERCEL, log, probe()).kind).toBe("ready");
    expect(log.lines).toEqual([
      {
        level: "info",
        message: "host chat isolation: PASS (each chat runs as its own Linux user; kernel 6.8.0-45-generic)",
      },
    ]);
    expect(process.umask()).toBe(0o007);
  });

  test("link protection off and extra capabilities are warnings only", () => {
    const result = checkHostChatIsolation(
      probe({
        protectedLinks: (name) => (name === "symlinks" ? "0" : "1"),
        processStatus: () => "CapEff:\t00000000a80425fb\n",
      }),
    );
    expect(result.state).toEqual({ kind: "ready" });
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[1]).toBe("fs.protected_symlinks is not 1 on this kernel");
  });
});

describe("worker image", () => {
  test("guarantees setpriv at the fixed path the launch scripts call", () => {
    const dockerfile = readFileSync(new URL("../../../Dockerfile", import.meta.url), "utf8");
    expect(HOST_CHAT_SETPRIV).toBe("/usr/bin/setpriv");
    expect(dockerfile).toContain(`[ -x ${HOST_CHAT_SETPRIV} ] || ln -s "$(command -v setpriv)" ${HOST_CHAT_SETPRIV}`);
    expect(dockerfile).toContain(`&& ${HOST_CHAT_SETPRIV} --version`);
  });
});
