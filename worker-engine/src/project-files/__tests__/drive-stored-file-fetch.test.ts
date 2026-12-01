/**
 * The in-VM fetch of a stored file, run for real: `sh` and `curl` against a
 * local broker in a temporary project root. The script's `umask 077` guards
 * the token header file; it used to leave the streamed file 0600 too, so no
 * chat of the project could edit a file a Files upload put on the Drive.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "bun";
import type { ProjectDriveLease } from "@/sandbox/project-drive-access.ts";
import {
  fetchStoredFileIntoDrive,
  readStreamRetries,
  removeStaleStreamTemps,
  STALE_STREAM_TEMP_MINUTES,
  STREAM_CONNECT_TIMEOUT_SECONDS,
  STREAM_FETCH_ATTEMPTS,
  STREAM_HEARTBEAT_SECONDS,
  STREAM_STALL_SECONDS,
  StoredFileStreamError,
  streamFetchTimeoutMs,
} from "../drive-stored-file-fetch.ts";

const PROJECT = "20000000-0000-4000-8000-000000000002";
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((run) => run()));
});

/** `shell` runs the VM script in place of `sh`; `env` is added to the command's own (a test CA bundle). */
async function localLease(
  options: { shell?: string; env?: Record<string, string> } = {},
): Promise<{ lease: ProjectDriveLease; root: string }> {
  const base = await mkdtemp(join(tmpdir(), "stored-fetch-"));
  cleanup.push(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "project");
  const temp = join(base, "tmp");
  await mkdir(root);
  await mkdir(temp);
  const lease = {
    projectId: PROJECT,
    driveRoot: root,
    tempRoot: temp,
    async runAsApp(command: {
      cmd: string;
      args: readonly string[];
      env?: Record<string, string>;
      /** Test-only: called as each output chunk arrives, like the command's log stream. */
      onOutput?: () => void;
    }) {
      const proc = Bun.spawn({
        cmd: [command.cmd === "sh" && options.shell ? options.shell : command.cmd, ...command.args],
        cwd: root,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...command.env, ...options.env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const read = async (stream: ReadableStream<Uint8Array>) => {
        let text = "";
        const decoder = new TextDecoder();
        const reader = stream.getReader();
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          command.onOutput?.();
          text += decoder.decode(chunk.value, { stream: true });
        }
        return text;
      };
      const [stdout, stderr, exitCode] = await Promise.all([read(proc.stdout), read(proc.stderr), proc.exited]);
      return { exitCode, stdout, stderr };
    },
    async makeDirectory(path: string) {
      await mkdir(join(root, path), { recursive: true });
    },
    async rename(from: string, to: string) {
      await rename(join(root, from), join(root, to));
      return "renamed" as const;
    },
    async remove(path: string) {
      await rm(join(root, path), { force: true });
      return "removed" as const;
    },
  } as unknown as ProjectDriveLease;
  return { lease, root };
}

/** A self-signed certificate for 127.0.0.1, made per run; curl trusts it only through `CURL_CA_BUNDLE`. */
async function localCertificate(): Promise<{ cert: string; key: string; bundle: string }> {
  const dir = await mkdtemp(join(tmpdir(), "stored-fetch-tls-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const [keyPath, certPath] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  const made = Bun.spawn({
    cmd: [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    stdout: "ignore",
    stderr: "pipe",
  });
  if ((await made.exited) !== 0) throw new Error(`openssl: ${await new Response(made.stderr).text()}`);
  return { cert: await readFile(certPath, "utf8"), key: await readFile(keyPath, "utf8"), bundle: certPath };
}

/** What the edge does to one connection: answer the TLS hello with junk (curl 35), or accept TCP and never answer. */
type EdgeFault = "broken_handshake" | "silent_handshake";

/**
 * The broker over HTTPS behind a TCP front that fails the first connections
 * the way the VM -> Cloudflare leg did; every later one passes through.
 */
async function brokerBehindFlakyEdge(faults: EdgeFault[], body: string) {
  const tls = await localCertificate();
  const broker = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert: tls.cert, key: tls.key },
    fetch: () => new Response(body),
  });
  cleanup.push(async () => broker.stop(true));
  const brokerPort = broker.port ?? 0;
  let accepted = 0;
  type Link = { pass: boolean; upstream?: Socket<undefined>; pending: Uint8Array[] };
  const edge = Bun.listen<Link>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        const fault = faults[accepted++];
        client.data = { pass: fault === undefined, pending: [] };
        if (fault === "broken_handshake") {
          client.write("HTTP/1.1 400 Bad Request\r\n\r\n");
          client.end();
        }
        if (fault !== undefined) return;
        void Bun.connect<undefined>({
          hostname: "127.0.0.1",
          port: brokerPort,
          socket: {
            open(upstream) {
              client.data.upstream = upstream;
              for (const chunk of client.data.pending.splice(0)) upstream.write(chunk);
            },
            data: (_upstream, chunk) => void client.write(chunk),
            close: () => void client.end(),
            error: () => void client.end(),
          },
        });
      },
      data(client, chunk) {
        if (!client.data.pass) return;
        if (client.data.upstream) client.data.upstream.write(chunk);
        else client.data.pending.push(new Uint8Array(chunk));
      },
      close: (client) => void client.data.upstream?.end(),
    },
  });
  cleanup.push(async () => edge.stop(true));
  return { origin: `https://127.0.0.1:${edge.port}`, env: { CURL_CA_BUNDLE: tls.bundle }, accepted: () => accepted };
}

/**
 * What the broker does to one request: hang up before any reply (curl 52), or
 * send the headers and half the body, then freeze (the connection stays open,
 * no byte follows) or hang up (curl 18, a body short of its length).
 */
type BrokerFault = "hang_up" | "freeze_mid_body" | "cut_mid_body";

/** A plain-HTTP broker that fails its first requests with `faults`, in order, then answers. */
function brokerWithFaults(faults: BrokerFault[], body: string) {
  let requests = 0;
  const server = Bun.listen<{ answered: boolean }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { answered: false };
      },
      data(socket, chunk) {
        if (socket.data.answered || !Buffer.from(chunk).includes("\r\n\r\n")) return;
        socket.data.answered = true;
        const fault = faults[requests++];
        if (fault === "hang_up") return void socket.end();
        const head = `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`;
        if (fault) {
          socket.write(`${head}${body.slice(0, Math.floor(body.length / 2))}`);
          if (fault === "cut_mid_body") socket.end();
          return;
        }
        socket.write(`${head}${body}`);
        socket.end();
      },
    },
  });
  cleanup.push(async () => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}`, requests: () => requests };
}

/**
 * A `curl` first on PATH that fails its first call with `exit` after the
 * request went out (a non-zero `time_pretransfer`), then hands every later
 * call to the real curl: an HTTP/2 stream reset (92) has no local HTTP/1 broker.
 */
async function curlFailingOnceWith(exit: number): Promise<{ PATH: string }> {
  const real = Bun.which("curl");
  if (!real) throw new Error("curl is not installed");
  const dir = await mkdtemp(join(tmpdir(), "stored-fetch-curl-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const calls = join(dir, "calls");
  await writeFile(
    join(dir, "curl"),
    `#!/bin/sh\nif test -e '${calls}'; then exec '${real}' "$@"; fi\n: > '${calls}'\nprintf '0.010'\nexit ${exit}\n`,
  );
  await chmod(join(dir, "curl"), 0o755);
  return { PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}` };
}

/** Keeps the script's stderr, where it reports each attempt. */
function recordingStderr(lease: ProjectDriveLease): { lease: ProjectDriveLease; stderr: () => string } {
  let stderr = "";
  const runAsApp = lease.runAsApp.bind(lease);
  return {
    lease: {
      ...lease,
      async runAsApp(command: Parameters<ProjectDriveLease["runAsApp"]>[0]) {
        const result = await runAsApp(command);
        stderr += result.stderr;
        return result;
      },
    } as ProjectDriveLease,
    stderr: () => stderr,
  };
}

const SHELLS = ["dash", "bash"].filter((shell) => Bun.which(shell) !== null);

describe("a stored file stream over a flaky network leg", () => {
  test("a TLS handshake the edge breaks is retried, and the file lands", async () => {
    const edge = await brokerBehindFlakyEdge(["broken_handshake", "broken_handshake"], "stored bytes");
    const { lease, root } = await localLease({ env: edge.env });
    const watched = recordingStderr(lease);
    const written = await fetchStoredFileIntoDrive(
      watched.lease,
      { fileId: "f1", storageKey: "k", sizeBytes: 12, path: "docs/brief.pdf" },
      edge.origin,
    );
    expect(written).toBe("written");
    expect(await readFile(join(root, "docs/brief.pdf"), "utf8")).toBe("stored bytes");
    expect(edge.accepted()).toBe(3);
    expect(readStreamRetries(watched.stderr())).toEqual([
      { attempt: 1, exit: 35, stage: "connect" },
      { attempt: 2, exit: 35, stage: "connect" },
    ]);
  }, 20_000);

  test(
    "a handshake that never finishes is given up after the connect limit, not curl's 5-minute default",
    async () => {
      const edge = await brokerBehindFlakyEdge(["silent_handshake"], "big bytes");
      const { lease, root } = await localLease({ env: edge.env });
      const started = Date.now();
      const written = await fetchStoredFileIntoDrive(
        lease,
        { fileId: "f1", storageKey: "k", sizeBytes: 9, path: "a.bin" },
        edge.origin,
      );
      expect(written).toBe("written");
      expect(await readFile(join(root, "a.bin"), "utf8")).toBe("big bytes");
      expect(Date.now() - started).toBeLessThan((STREAM_CONNECT_TIMEOUT_SECONDS + 8) * 1000);
    },
    (STREAM_CONNECT_TIMEOUT_SECONDS + 20) * 1000,
  );

  test("an edge that never lets the stream through fails naming the connect stage and the attempts", async () => {
    const faults = Array.from({ length: STREAM_FETCH_ATTEMPTS + 1 }, () => "broken_handshake" as const);
    const edge = await brokerBehindFlakyEdge(faults, "never");
    const { lease, root } = await localLease({ env: edge.env });
    const fetch = fetchStoredFileIntoDrive(
      lease,
      { fileId: "f1", storageKey: "k", sizeBytes: 5, path: "a.bin" },
      edge.origin,
    );
    const error = await fetch.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StoredFileStreamError);
    expect((error as StoredFileStreamError).exitCode).toBe(35);
    // stderr's last line names the stage, so the logged error says no request ever reached the broker.
    expect((error as StoredFileStreamError).stderr).toEndWith(
      `somic-stream-failed attempt=${STREAM_FETCH_ATTEMPTS} exit=35 stage=connect`,
    );
    expect(edge.accepted()).toBe(STREAM_FETCH_ATTEMPTS);
    await expect(access(join(root, "a.bin"))).rejects.toThrow();
  }, 30_000);

  test("no retry starts once the stream token would have expired", async () => {
    const edge = await brokerBehindFlakyEdge(["broken_handshake"], "stored bytes");
    const { lease } = await localLease({ env: edge.env });
    const runAsApp = lease.runAsApp.bind(lease);
    // `$5`, the retry window and the script's last argument, already spent; the size budget stays whole.
    const late = {
      ...lease,
      runAsApp: (command: Parameters<ProjectDriveLease["runAsApp"]>[0]) =>
        runAsApp({ ...command, args: [...command.args.slice(0, -1), "0"] }),
    } as ProjectDriveLease;
    const error = await fetchStoredFileIntoDrive(
      late,
      { fileId: "f1", storageKey: "k", sizeBytes: 12, path: "a.bin" },
      edge.origin,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StoredFileStreamError);
    expect((error as StoredFileStreamError).stderr).toEndWith("somic-stream-failed attempt=1 exit=35 stage=connect");
    expect(edge.accepted()).toBe(1);
  });

  test("an HTTP refusal is final: one attempt, no retry", async () => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        requests++;
        return new Response("no", { status: 403 });
      },
    });
    cleanup.push(async () => server.stop(true));
    const { lease } = await localLease();
    const fetch = fetchStoredFileIntoDrive(
      lease,
      { fileId: "f1", storageKey: "k", sizeBytes: 5, path: "a.bin" },
      `http://127.0.0.1:${server.port}`,
    );
    const error = await fetch.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StoredFileStreamError);
    expect((error as StoredFileStreamError).exitCode).toBe(22);
    expect((error as StoredFileStreamError).stderr).toEndWith("somic-stream-failed attempt=1 exit=22 stage=transfer");
    expect(requests).toBe(1);
  });

  for (const shell of SHELLS) {
    test(`under ${shell}: a reply the broker never sent is retried as a transfer failure`, async () => {
      const broker = brokerWithFaults(["hang_up"], "stored bytes");
      const { lease, root } = await localLease({ shell });
      const watched = recordingStderr(lease);
      const written = await fetchStoredFileIntoDrive(
        watched.lease,
        { fileId: "f1", storageKey: "k", sizeBytes: 12, path: "docs/brief.pdf" },
        broker.origin,
      );
      expect(written).toBe("written");
      expect(await readFile(join(root, "docs/brief.pdf"), "utf8")).toBe("stored bytes");
      expect((await lstat(join(root, "docs/brief.pdf"))).mode & 0o777).toBe(0o664);
      expect(broker.requests()).toBe(2);
      expect(readStreamRetries(watched.stderr())).toEqual([{ attempt: 1, exit: 52, stage: "transfer" }]);
    }, 20_000);
  }
});

describe("a stored file stream that breaks mid-body", () => {
  test(
    "a transfer that freezes mid-body is given up after the stall limit and retried, not held to the size budget",
    async () => {
      const broker = brokerWithFaults(["freeze_mid_body"], "stored bytes of a big upload");
      const { lease, root } = await localLease();
      const watched = recordingStderr(lease);
      const started = Date.now();
      const written = await fetchStoredFileIntoDrive(
        watched.lease,
        { fileId: "f1", storageKey: "k", sizeBytes: 28, path: "a.bin" },
        broker.origin,
      );
      expect(written).toBe("written");
      expect(await readFile(join(root, "a.bin"), "utf8")).toBe("stored bytes of a big upload");
      // curl judges the speed over its last few seconds, so the stall shows a little past the limit.
      expect(Date.now() - started).toBeLessThan((STREAM_STALL_SECONDS + 25) * 1000);
      expect(broker.requests()).toBe(2);
      expect(readStreamRetries(watched.stderr())).toEqual([{ attempt: 1, exit: 28, stage: "transfer" }]);
    },
    (STREAM_STALL_SECONDS + 40) * 1000,
  );

  test("a body cut short of its length is retried from the start, and the whole file lands", async () => {
    const broker = brokerWithFaults(["cut_mid_body"], "stored bytes of a big upload");
    const { lease, root } = await localLease();
    const watched = recordingStderr(lease);
    const written = await fetchStoredFileIntoDrive(
      watched.lease,
      { fileId: "f1", storageKey: "k", sizeBytes: 28, path: "a.bin" },
      broker.origin,
    );
    expect(written).toBe("written");
    expect(await readFile(join(root, "a.bin"), "utf8")).toBe("stored bytes of a big upload");
    expect(broker.requests()).toBe(2);
    expect(readStreamRetries(watched.stderr())).toEqual([{ attempt: 1, exit: 18, stage: "transfer" }]);
  }, 20_000);

  test("an HTTP/2 stream reset is retried as a transfer failure", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("stored bytes") });
    cleanup.push(async () => server.stop(true));
    const { lease, root } = await localLease({ env: await curlFailingOnceWith(92) });
    const watched = recordingStderr(lease);
    const written = await fetchStoredFileIntoDrive(
      watched.lease,
      { fileId: "f1", storageKey: "k", sizeBytes: 12, path: "a.bin" },
      `http://127.0.0.1:${server.port}`,
    );
    expect(written).toBe("written");
    expect(await readFile(join(root, "a.bin"), "utf8")).toBe("stored bytes");
    expect(readStreamRetries(watched.stderr())).toEqual([{ attempt: 1, exit: 92, stage: "transfer" }]);
  }, 20_000);
});

describe("streaming a stored file onto the Drive", () => {
  test("the streamed file is group-writable for the project's chats", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("stored bytes") });
    cleanup.push(async () => server.stop(true));
    const { lease, root } = await localLease();
    const written = await fetchStoredFileIntoDrive(
      lease,
      { fileId: "f1", storageKey: "k", sizeBytes: 12, path: "docs/brief.pdf" },
      `http://127.0.0.1:${server.port}`,
    );
    expect(written).toBe("written");
    expect(await readFile(join(root, "docs/brief.pdf"), "utf8")).toBe("stored bytes");
    expect((await lstat(join(root, "docs/brief.pdf"))).mode & 0o777).toBe(0o664);
  });

  test("a slow stream keeps the command's output alive, so an idle response timeout never drops it", async () => {
    // The broker sends nothing for a while (a big file on a slow link): curl stays silent meanwhile.
    const stallMs = (STREAM_HEARTBEAT_SECONDS + 3) * 1000;
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      fetch: async () => {
        await Bun.sleep(stallMs);
        return new Response("big bytes");
      },
    });
    cleanup.push(async () => server.stop(true));
    const { lease, root } = await localLease();
    const idleLimitMs = (STREAM_HEARTBEAT_SECONDS + 1.5) * 1000;
    // The worker waits on one response that carries only the command's output; Bun drops it when idle.
    const runAsApp = lease.runAsApp.bind(lease);
    let longestSilenceMs = 0;
    const watched = {
      ...lease,
      async runAsApp(command: Parameters<ProjectDriveLease["runAsApp"]>[0]) {
        let last = Date.now();
        const timer = setInterval(() => {
          longestSilenceMs = Math.max(longestSilenceMs, Date.now() - last);
        }, 50);
        try {
          return await runAsApp({ ...command, onOutput: () => (last = Date.now()) } as never);
        } finally {
          clearInterval(timer);
        }
      },
    } as ProjectDriveLease;
    const written = await fetchStoredFileIntoDrive(
      watched,
      { fileId: "f1", storageKey: "k", sizeBytes: 9, path: "webflow/site-export-1.zip" },
      `http://127.0.0.1:${server.port}`,
    );
    expect(written).toBe("written");
    expect(await readFile(join(root, "webflow/site-export-1.zip"), "utf8")).toBe("big bytes");
    expect(longestSilenceMs).toBeLessThan(idleLimitMs);
  }, 20_000);

  test("the caller's signal reaches the in-VM stream, still bounded by the size budget", async () => {
    const { lease } = await localLease();
    const seen: Array<{ signal?: AbortSignal; timeoutMs?: number }> = [];
    const watched = {
      ...lease,
      async runAsApp(command: Parameters<ProjectDriveLease["runAsApp"]>[0]) {
        seen.push({ signal: command.signal, timeoutMs: command.timeoutMs });
        return { exitCode: 7, stdout: "", stderr: "" };
      },
    } as ProjectDriveLease;
    const cap = new AbortController();
    const fetch = fetchStoredFileIntoDrive(
      watched,
      { fileId: "f1", storageKey: "k", sizeBytes: 9, path: "a.bin", signal: cap.signal },
      "http://127.0.0.1:1",
    );
    await expect(fetch).rejects.toThrow("stored file stream failed");
    expect(seen[0]?.signal).toBeDefined();
    expect(seen[0]?.signal?.aborted).toBe(false);
    cap.abort();
    expect(seen[0]?.signal?.aborted).toBe(true);
  });

  // The real fetch script and curl against a broker the VM cannot reach: the
  // exit code is carried typed, so a caller can leave the file owed instead of failing.
  test("a broker the VM cannot reach fails as a typed stream error carrying curl's exit code", async () => {
    const { lease } = await localLease();
    // A broker that drops the connection on the request, as the 02.11 bursts did (curl 52/56).
    const broker = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          socket.end();
        },
      },
    });
    cleanup.push(async () => broker.stop(true));
    const fetch = fetchStoredFileIntoDrive(
      lease,
      { fileId: "f1", storageKey: "k", sizeBytes: 9, path: "a.bin" },
      `http://127.0.0.1:${broker.port}`,
    );
    const error = await fetch.then(
      () => null,
      (rejected: unknown) => rejected,
    );
    expect(error).toBeInstanceOf(StoredFileStreamError);
    expect([52, 56]).toContain((error as StoredFileStreamError).exitCode);
    expect(String(error)).toContain("stored file stream failed (exit");
    // A dropped request is retried inside the stream's budget before it fails.
    expect((error as StoredFileStreamError).stderr).toContain(`somic-stream-failed attempt=${STREAM_FETCH_ATTEMPTS} `);
  }, 20_000);

  test("an empty broker origin fails loudly before any VM command", async () => {
    const { lease } = await localLease();
    let ran = false;
    const watched = {
      ...lease,
      async runAsApp() {
        ran = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    } as unknown as ProjectDriveLease;
    const fetch = fetchStoredFileIntoDrive(watched, { fileId: "f1", storageKey: "k", sizeBytes: 9, path: "a.bin" }, "");
    await expect(fetch).rejects.toThrow("public origin is not configured");
    expect(ran).toBe(false);
  });

  test("a big file gets a stream budget proportional to its size", () => {
    expect(streamFetchTimeoutMs(0)).toBe(5 * 60_000);
    // 504 MiB at the slowest link given time for (512 KiB/s): 5 + ~16.8 minutes, not one short bound.
    expect(streamFetchTimeoutMs(504 * 1024 * 1024)).toBe(5 * 60_000 + 1008 * 1000);
    // Capped below the stale-temp age, so the sweep never removes a live stream's temp.
    expect(streamFetchTimeoutMs(100 * 1024 ** 3)).toBeLessThan(STALE_STREAM_TEMP_MINUTES * 60_000);
  });

  test("an attach removes only stream temps a dead worker left long ago", async () => {
    const { lease, root } = await localLease();
    await mkdir(join(root, "videos"), { recursive: true });
    const old = new Date(Date.now() - (STALE_STREAM_TEMP_MINUTES + 5) * 60_000);
    const files = {
      stale: "videos/.somic-stream-11111111-1111-4111-8111-111111111111.part",
      live: "videos/.somic-stream-22222222-2222-4222-8222-222222222222.part",
      user: "videos/old-cut.part",
    };
    for (const path of Object.values(files)) await writeFile(join(root, path), "bytes");
    await utimes(join(root, files.stale), old, old);
    await utimes(join(root, files.user), old, old);
    await removeStaleStreamTemps(lease);
    await expect(access(join(root, files.stale))).rejects.toThrow();
    expect(await readFile(join(root, files.live), "utf8")).toBe("bytes");
    expect(await readFile(join(root, files.user), "utf8")).toBe("bytes");
  });

  // As root every directory is readable, so the walk into lost+found cannot fail there.
  test.skipIf(process.getuid?.() === 0)(
    "the sweep skips the Drive's lost+found, which the app principal cannot read",
    async () => {
      const { lease, root } = await localLease();
      await mkdir(join(root, "lost+found"));
      await chmod(join(root, "lost+found"), 0o700);
      await mkdir(join(root, "videos"));
      const old = new Date(Date.now() - (STALE_STREAM_TEMP_MINUTES + 5) * 60_000);
      const stale = [
        "videos/.somic-stream-33333333-3333-4333-8333-333333333333.part",
        ".somic-stream-44444444-4444-4444-8444-444444444444.part",
      ];
      for (const path of stale) {
        await writeFile(join(root, path), "bytes");
        await utimes(join(root, path), old, old);
      }
      await chmod(join(root, "lost+found"), 0o000);
      try {
        await removeStaleStreamTemps(lease);
      } finally {
        await chmod(join(root, "lost+found"), 0o700);
      }
      for (const path of stale) await expect(access(join(root, path))).rejects.toThrow();
    },
  );

  test("a sweep that cannot walk a folder says which one", async () => {
    const { lease } = await localLease();
    const failing = {
      ...lease,
      runAsApp: async () => ({ exitCode: 1, stdout: "", stderr: "find: '/p/locked': Permission denied\n" }),
    } as unknown as ProjectDriveLease;
    await expect(removeStaleStreamTemps(failing)).rejects.toThrow(
      "stream temp sweep failed (exit 1): find: '/p/locked': Permission denied",
    );
  });
});
