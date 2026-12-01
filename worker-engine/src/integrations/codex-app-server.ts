export const CODEX_APP_SERVER_REQUEST_TIMEOUT_MS = 15_000;
export const CODEX_APP_SERVER_EXIT_GRACE_MS = 2_000;

export interface CodexAppServerProcess {
  stdin: {
    write(data: string): number;
    flush(): Promise<void>;
    end(): void;
  };
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(signal?: number): void;
}

export function spawnCodexAppServer(
  command: string[],
  options: { env: Record<string, string> },
): CodexAppServerProcess {
  return Bun.spawn(command, {
    env: options.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  }) as unknown as CodexAppServerProcess;
}

export function buildCodexAppServerEnv(authHome: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    CODEX_HOME: authHome,
    CODEX_CLI_AUTH_STORE: "file",
    HOME: authHome,
    LANG: process.env.LANG ?? "C.UTF-8",
  };
}

export async function withCodexAppServerTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Codex app-server operation is unavailable")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function terminateCodexAppServerProcess(
  process: CodexAppServerProcess,
  exitGraceMs = CODEX_APP_SERVER_EXIT_GRACE_MS,
): Promise<void> {
  let terminationError: unknown;
  try {
    process.stdin.end();
  } catch (error) {
    terminationError = error;
  }
  try {
    process.kill();
  } catch (error) {
    terminationError ??= error;
  }
  try {
    await withCodexAppServerTimeout(process.exited, exitGraceMs);
  } catch {
    try {
      process.kill(9);
      await withCodexAppServerTimeout(process.exited, exitGraceMs);
    } catch (error) {
      terminationError ??= error;
    }
  }
  if (terminationError) throw terminationError;
}
