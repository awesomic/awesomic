// worker-engine/src/sandbox/backends/noop.ts
import { constants as fsConstants } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import {
  AgentFilesystemConfinementUnavailableError,
  type AgentFilesystemPolicy,
  buildFilesystemConfinementArgv,
  parseAgentFilesystemPolicy,
  SOMIC_FS_CONFINEMENT_EXECUTABLE,
} from "../../runtime/agent-filesystem-policy.ts";
import {
  isRunnerAppFilesystemTemporaryRoot,
  runnerFilesystemPolicyTemporaryRootKind,
} from "../../runtime/runner-filesystem-policy.ts";
import {
  awaitWithAbortSignal,
  type DetachedCommand,
  type SandboxBackend,
  type SandboxCommandOptions,
  type SandboxCreateOptions,
  type SandboxDetachedCommandOptions,
  type SandboxHandle,
  type SandboxPrivateFsOperationControl,
} from "../backend.ts";
import { requireSandboxCommandFilesystemAuthority } from "../command-filesystem-authority.ts";

interface FilesystemConfinementLauncherMetadata {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  uid: number;
  mode: number;
}

export function isSafeFilesystemConfinementLauncherMetadata(metadata: FilesystemConfinementLauncherMetadata): boolean {
  return (
    metadata.isFile() &&
    !metadata.isSymbolicLink() &&
    metadata.uid === 0 &&
    (metadata.mode & 0o111) !== 0 &&
    (metadata.mode & 0o6022) === 0
  );
}

export function noopCommandEnvironment(
  opts: Pick<SandboxCommandOptions, "env" | "filesystemPolicy" | "trustedControlPlane">,
): Record<string, string> {
  if (opts.filesystemPolicy || opts.trustedControlPlane) return { ...opts.env };
  return { ...process.env, ...opts.env } as Record<string, string>;
}

async function ensureNoopOwnedDirectory(path: string, mode: number): Promise<void> {
  try {
    await mkdir(path, { mode });
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error;
  }
  const metadata = await lstat(path);
  const currentUid = process.getuid?.();
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (currentUid !== undefined && metadata.uid !== currentUid)
  ) {
    throw new Error("noop filesystem temporary authority root is unsafe");
  }
  await chmod(path, mode);
}

export async function prepareNoopFilesystemTemporaryRoot(
  policyInput: AgentFilesystemPolicy,
  workspaceRoot: string,
): Promise<void> {
  try {
    const policy = parseAgentFilesystemPolicy(policyInput);
    const kind = runnerFilesystemPolicyTemporaryRootKind(policy, workspaceRoot);
    if (kind === "turn") {
      await ensureNoopOwnedDirectory(dirname(policy.temporaryRoot), 0o710);
      await ensureNoopOwnedDirectory(policy.temporaryRoot, 0o770);
      return;
    }
    const metadata = await lstat(policy.temporaryRoot);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error("noop child temporary authority root is unsafe");
    }
    await chmod(policy.temporaryRoot, 0o770);
  } catch (cause) {
    throw new AgentFilesystemConfinementUnavailableError(
      "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE: noop filesystem temporary authority root is unavailable",
      { cause },
    );
  }
}

class NoopHandle implements SandboxHandle {
  readonly isPersistent = false;
  constructor(
    readonly name: string,
    readonly workspaceRoot: string,
    private readonly filesystemConfinementExecutable: string,
    private readonly platform: NodeJS.Platform,
  ) {}

  private abs(p: string) {
    return resolve(this.workspaceRoot, p);
  }

  async readFile(p: string) {
    try {
      return await readFile(this.abs(p));
    } catch {
      return null;
    }
  }
  async readPrivateFile(path: string, root: string, maxBytes: number) {
    const target = resolve(path);
    const resolvedRoot = resolve(root);
    if (target === resolvedRoot || !target.startsWith(`${resolvedRoot}${sep}`)) {
      throw new Error("Private file path escapes root");
    }
    const rootMetadata = await lstat(resolvedRoot);
    if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) throw new Error("Private file root is unsafe");
    let current = resolvedRoot;
    for (const part of relative(resolvedRoot, dirname(target)).split(sep).filter(Boolean)) {
      current = resolve(current, part);
      const metadata = await lstat(current);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("Private file parent is unsafe");
    }
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      file = await open(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.size < 1 || metadata.size > maxBytes) {
        throw new Error("Private file size is invalid");
      }
      const bytes = Buffer.alloc(metadata.size);
      const result = await file.read(bytes, 0, metadata.size, 0);
      if (result.bytesRead !== metadata.size) throw new Error("Private file read was incomplete");
      return bytes;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
      throw error;
    } finally {
      await file?.close();
    }
  }
  async writeFile(p: string, c: Buffer, mode?: number) {
    const abs = this.abs(p);
    await mkdir(resolve(abs, ".."), { recursive: true });
    await writeFile(abs, c, mode !== undefined ? { mode } : undefined);
  }
  async writePrivateFile(p: string, c: Buffer, control?: SandboxPrivateFsOperationControl) {
    control?.signal?.throwIfAborted();
    const abs = this.abs(p);
    await mkdir(resolve(abs, ".."), { recursive: true, mode: 0o700 });
    await chmod(resolve(abs, ".."), 0o700);
    await writeFile(abs, c, { mode: 0o600, flag: "wx" });
    await chmod(abs, 0o600);
    control?.signal?.throwIfAborted();
  }
  async writePrivateAuthFile(path: string, root: string, content: Buffer, mode: 0o600 | 0o700 = 0o600): Promise<void> {
    const target = resolve(path);
    const resolvedRoot = resolve(root);
    if (target === resolvedRoot || !target.startsWith(`${resolvedRoot}${sep}`)) {
      throw new Error("Private auth file path escapes root");
    }
    await mkdir(resolvedRoot, { mode: 0o700 });
    let current = resolvedRoot;
    for (const part of relative(resolvedRoot, dirname(target)).split(sep).filter(Boolean)) {
      current = resolve(current, part);
      try {
        const metadata = await lstat(current);
        if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("Private auth parent is unsafe");
      } catch (error) {
        if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
        await mkdir(current, { mode: 0o700 });
      }
    }
    await writeFile(target, content, { mode, flag: "wx" });
    await chmod(target, mode);
  }
  async removeFile(p: string) {
    const path = this.abs(p);
    await rm(path, {
      force: true,
      ...(isRunnerAppFilesystemTemporaryRoot(path, this.workspaceRoot) ? { recursive: true } : {}),
    });
  }
  async exists(p: string) {
    try {
      await access(this.abs(p));
      return true;
    } catch {
      return false;
    }
  }
  async mkdir(p: string, recursive = true, control?: SandboxPrivateFsOperationControl) {
    control?.signal?.throwIfAborted();
    await mkdir(this.abs(p), { recursive });
    control?.signal?.throwIfAborted();
  }

  async runCommand(cmd: string, args: string[], opts: SandboxCommandOptions = {}) {
    const filesystemPolicy = requireSandboxCommandFilesystemAuthority("noop", opts);
    const confined = await this.resolveCommand(cmd, args, filesystemPolicy);
    const proc = Bun.spawn([confined.cmd, ...confined.args], {
      cwd: opts.cwd ? this.abs(opts.cwd) : this.workspaceRoot,
      env: noopCommandEnvironment(opts),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  }

  async runCommandDetached(
    cmd: string,
    args: string[],
    opts: SandboxDetachedCommandOptions = {},
  ): Promise<DetachedCommand> {
    const filesystemPolicy = requireSandboxCommandFilesystemAuthority("noop", opts);
    const confined = await this.resolveCommand(cmd, args, filesystemPolicy);
    const proc = Bun.spawn([confined.cmd, ...confined.args], {
      cwd: opts.cwd ? this.abs(opts.cwd) : this.workspaceRoot,
      env: noopCommandEnvironment(opts),
      stdout: "pipe",
      stderr: "pipe",
    });
    const cmdId = `noop-${crypto.randomUUID()}`;
    return {
      cmdId,
      async *logs(control = {}) {
        const queue: Array<{ stream: "stdout" | "stderr"; data: string }> = [];
        let stdoutDone = false;
        let stderrDone = false;
        let resolveNext: (() => void) | null = null;

        const wake = () => {
          const r = resolveNext;
          resolveNext = null;
          r?.();
        };
        const pump = async (stream: ReadableStream<Uint8Array>, tag: "stdout" | "stderr") => {
          const reader = stream.getReader();
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              queue.push({ stream: tag, data: new TextDecoder().decode(value) });
              wake();
            }
          } finally {
            if (tag === "stdout") stdoutDone = true;
            else stderrDone = true;
            wake();
          }
        };

        void pump(proc.stdout, "stdout");
        if (proc.stderr instanceof ReadableStream) void pump(proc.stderr, "stderr");
        else stderrDone = true;

        const onAbort = () => wake();
        control.signal?.addEventListener("abort", onAbort, { once: true });
        try {
          while (true) {
            control.signal?.throwIfAborted();
            while (queue.length) {
              const chunk = queue.shift();
              if (chunk) yield chunk;
            }
            if (stdoutDone && stderrDone) return;
            await new Promise<void>((r) => {
              resolveNext = r;
            });
          }
        } finally {
          control.signal?.removeEventListener("abort", onAbort);
        }
      },
      async wait(control = {}) {
        return { exitCode: await awaitWithAbortSignal(proc.exited, control.signal) };
      },
      async kill(signal = "SIGTERM") {
        proc.kill(signal === "SIGKILL" ? "SIGKILL" : "SIGTERM");
      },
    };
  }

  private async resolveCommand(
    cmd: string,
    args: readonly string[],
    policyInput: AgentFilesystemPolicy | undefined,
  ): Promise<{ cmd: string; args: string[] }> {
    if (!policyInput) return { cmd, args: [...args] };

    const policy = parseAgentFilesystemPolicy(policyInput);
    if (this.platform !== "linux") {
      throw new AgentFilesystemConfinementUnavailableError(
        "Agent filesystem confinement requires a Linux host runtime",
      );
    }

    const executable = this.filesystemConfinementExecutable;
    if (!isAbsolute(executable) || normalize(executable) !== executable) {
      throw new AgentFilesystemConfinementUnavailableError(
        "Agent filesystem confinement executable path is not canonical",
      );
    }
    try {
      const metadata = await lstat(executable);
      if (!isSafeFilesystemConfinementLauncherMetadata(metadata)) {
        throw new Error("launcher must be a root-owned, executable, non-writable, non-set-id regular file");
      }
      await access(executable, fsConstants.X_OK);
    } catch (error) {
      throw new AgentFilesystemConfinementUnavailableError(
        "Agent filesystem confinement executable is unavailable or unsafe",
        { cause: error },
      );
    }
    await prepareNoopFilesystemTemporaryRoot(policy, this.workspaceRoot);

    return {
      cmd: executable,
      args: buildFilesystemConfinementArgv(policy, cmd, args),
    };
  }

  async stop() {
    /* no-op for noop */
  }
  async destroy() {
    await rm(this.workspaceRoot, { recursive: true, force: true });
  }
  async extendTimeout(_ms: number) {
    /* no-op */
  }

  getTimeoutSnapshot() {
    return null;
  }

  getActiveCpuUsageMs(): number | null {
    return null;
  }
}

export interface NoopSandboxBackendOptions {
  filesystemConfinementExecutable?: string;
  platform?: NodeJS.Platform;
}

export class NoopSandboxBackend implements SandboxBackend {
  readonly name = "noop" as const;
  constructor(private readonly options: NoopSandboxBackendOptions = {}) {}

  async acquire(opts: SandboxCreateOptions): Promise<SandboxHandle> {
    const root = await mkdtemp(join(tmpdir(), `somic-noop-${opts.name}-`));
    opts.onControlPlaneAcquired?.();
    return new NoopHandle(
      opts.name,
      root,
      this.options.filesystemConfinementExecutable ?? SOMIC_FS_CONFINEMENT_EXECUTABLE,
      this.options.platform ?? process.platform,
    );
  }
}
