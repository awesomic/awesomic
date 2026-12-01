import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createLogger } from "@/shared/logger.ts";
import {
  buildCodexAppServerEnv,
  CODEX_APP_SERVER_EXIT_GRACE_MS,
  CODEX_APP_SERVER_REQUEST_TIMEOUT_MS,
  type CodexAppServerProcess,
  spawnCodexAppServer,
  terminateCodexAppServerProcess,
  withCodexAppServerTimeout,
} from "./codex-app-server.ts";
import { resolveCodexCliCommand } from "./codex-cli-command.ts";
import type { ProviderRateLimitWindow } from "./provider-subscription-contract.ts";
import {
  type CodexChatGptAuthJson,
  parseCodexAuthJson,
  readCodexAuthJsonFile,
} from "./provider-subscription-crypto.ts";

const log = createLogger("codex-rate-limits");

export const CODEX_RATE_LIMITS_ROOT = join(tmpdir(), "awesomic-provider-codex-quota");
export const CODEX_RATE_LIMITS_HOME_PREFIX = "codex-quota-";

/** A window is null when Codex reports none, or one Studio cannot show (no length or reset time). */
export interface CodexRemainingUsage {
  primary: ProviderRateLimitWindow | null;
  secondary: ProviderRateLimitWindow | null;
}

export interface CodexRateLimitsReadResult {
  /** Null when the usage read failed. */
  usage: CodexRemainingUsage | null;
  /**
   * The auth.json Codex left in its home once the process ended, whether or not
   * the usage read succeeded: Codex may refresh the login, rotating its
   * single-use refresh token, before the read fails. Null when none could be
   * read back.
   */
  refreshedAuth: CodexChatGptAuthJson | null;
}

interface AppServerMessage {
  id?: number;
  result?: unknown;
  error?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function unavailableUsage(): never {
  throw new Error("Codex remaining usage is unavailable");
}

/**
 * Codex's protocol makes a window, its length and its reset time nullable. A
 * window without a length or reset time cannot be shown, so it reads as no
 * window rather than failing the whole read; a present but malformed value
 * still fails. Codex can report usage past its limit, which shows as 100%.
 */
function parseWindow(value: unknown): ProviderRateLimitWindow | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return unavailableUsage();
  const { usedPercent, windowDurationMins, resetsAt } = value;
  if (!Number.isInteger(usedPercent) || (usedPercent as number) < 0) return unavailableUsage();
  if (windowDurationMins === null || resetsAt === null) return null;
  if (
    !Number.isInteger(windowDurationMins) ||
    (windowDurationMins as number) <= 0 ||
    !Number.isInteger(resetsAt) ||
    (resetsAt as number) < 946_684_800 ||
    (resetsAt as number) > 4_102_444_800
  ) {
    return unavailableUsage();
  }
  return {
    used_percent: Math.min(usedPercent as number, 100),
    window_duration_mins: windowDurationMins as number,
    resets_at: resetsAt as number,
  };
}

export function parseCodexRateLimitsResponse(value: unknown): CodexRemainingUsage {
  if (!isRecord(value) || !isRecord(value.rateLimits)) return unavailableUsage();
  return {
    primary: parseWindow(value.rateLimits.primary),
    secondary: parseWindow(value.rateLimits.secondary),
  };
}

interface ReaderDeps {
  authRoot?: string;
  command?: string;
  resolveCliEntrypoint?: () => string;
  requestTimeoutMs?: number;
  exitGraceMs?: number;
  spawn?: (command: string[], options: { env: Record<string, string> }) => CodexAppServerProcess;
  removePath?: (path: string) => Promise<void>;
}

export class CodexRateLimitsTeardownError extends Error {
  constructor(
    readonly retryTeardown: () => Promise<void>,
    /** The login read back before teardown failed; it must still be saved. */
    readonly refreshedAuth: CodexChatGptAuthJson | null,
  ) {
    super("Codex remaining usage auth-home teardown failed");
    this.name = "CodexRateLimitsTeardownError";
  }
}

function assertSafeRoot(stat: Pick<Stats, "isDirectory" | "isSymbolicLink" | "mode" | "uid">): void {
  const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;
  if (
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    (stat.mode & 0o777) !== 0o700 ||
    (expectedUid !== null && stat.uid !== expectedUid)
  ) {
    throw new Error("Codex remaining usage root is unsafe");
  }
}

export function createCodexRateLimitsReader(deps: ReaderDeps = {}) {
  const authRoot = resolve(deps.authRoot ?? CODEX_RATE_LIMITS_ROOT);
  const requestTimeoutMs = deps.requestTimeoutMs ?? CODEX_APP_SERVER_REQUEST_TIMEOUT_MS;
  const exitGraceMs = deps.exitGraceMs ?? CODEX_APP_SERVER_EXIT_GRACE_MS;
  const spawn = deps.spawn ?? spawnCodexAppServer;
  const removePath = deps.removePath ?? ((path: string) => rm(path, { recursive: true, force: true }));

  async function removeAndVerify(authHome: string): Promise<void> {
    const resolvedHome = resolve(authHome);
    if (!resolvedHome.startsWith(`${authRoot}/`)) throw new Error("Codex remaining usage auth-home teardown is unsafe");
    await removePath(resolvedHome);
    try {
      await lstat(resolvedHome);
      throw new Error("Codex remaining usage auth-home teardown failed");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async function ensureRoot(): Promise<void> {
    let stat: Stats;
    try {
      stat = await lstat(authRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(authRoot, { mode: 0o700 });
      stat = await lstat(authRoot);
    }
    assertSafeRoot(stat);
  }

  async function read(authJsonInput: CodexChatGptAuthJson): Promise<CodexRateLimitsReadResult> {
    const authJson = parseCodexAuthJson(authJsonInput);
    await ensureRoot();
    const authHome = await mkdtemp(join(authRoot, CODEX_RATE_LIMITS_HOME_PREFIX));
    let child: CodexAppServerProcess | null = null;
    let stopped = false;
    let removed = false;

    const release = async () => {
      if (child && !stopped) {
        await terminateCodexAppServerProcess(child, exitGraceMs);
        stopped = true;
      }
      if (!removed) {
        await removeAndVerify(authHome);
        removed = true;
      }
    };

    let usage: CodexRemainingUsage | null = null;
    let refreshedAuth: CodexChatGptAuthJson | null = null;
    try {
      await chmod(authHome, 0o700);
      await writeFile(join(authHome, "auth.json"), JSON.stringify(authJson), { mode: 0o600, flag: "wx" });
      const command = resolveCodexCliCommand(deps.command ?? process.env.CODEX_COMMAND, deps.resolveCliEntrypoint);
      child = spawn([...command, "app-server", "--stdio"], { env: buildCodexAppServerEnv(authHome) });
      const server = child;
      void server.stderr.pipeTo(new WritableStream({ write() {} })).catch(() => undefined);

      const responses = new Map<number, (message: AppServerMessage) => void>();
      const responseReader = (async () => {
        const reader = server.stdout.getReader();
        const decoder = new TextDecoder();
        let buffered = "";
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffered += decoder.decode(chunk.value, { stream: true });
            while (buffered.includes("\n")) {
              const newline = buffered.indexOf("\n");
              const line = buffered.slice(0, newline);
              buffered = buffered.slice(newline + 1);
              let message: AppServerMessage;
              try {
                message = JSON.parse(line) as AppServerMessage;
              } catch {
                continue;
              }
              if (typeof message.id === "number") responses.get(message.id)?.(message);
            }
          }
        } finally {
          reader.releaseLock();
        }
      })();
      void responseReader.catch(() => undefined);

      const request = async (id: number, method: string, params: unknown): Promise<unknown> => {
        const response = new Promise<AppServerMessage>((resolveResponse) => responses.set(id, resolveResponse));
        server.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
        await server.stdin.flush();
        const message = await withCodexAppServerTimeout(response, requestTimeoutMs);
        responses.delete(id);
        if (message.error !== undefined) throw new Error("Codex remaining usage is unavailable");
        return message.result;
      };

      await request(1, "initialize", {
        clientInfo: { name: "awesomic-studio", title: "Awesomic", version: "1" },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
          mcpServerOpenaiFormElicitation: false,
          optOutNotificationMethods: [],
        },
      });
      server.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
      await server.stdin.flush();
      usage = parseCodexRateLimitsResponse(await request(2, "account/rateLimits/read", null));
    } catch {
      // A failed read leaves usage null; the login below is still read back.
    }

    // Read the login back only once Codex has stopped writing it, and on every
    // path: a failed, timed-out or unparseable read may still have rotated it.
    if (child) {
      try {
        await terminateCodexAppServerProcess(child, exitGraceMs);
        stopped = true;
      } catch {
        // release() retries the stop; the auth file is still worth reading.
      }
      refreshedAuth = await readCodexAuthJsonFile(join(authHome, "auth.json")).catch((error: unknown) => {
        // Codex ran, so the saved refresh token may now be spent; leave a trace for a later "login expired".
        log.warn("codex usage read could not read back auth.json", {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return null;
      });
    }

    try {
      await release();
    } catch {
      throw new CodexRateLimitsTeardownError(release, refreshedAuth);
    }
    return { usage, refreshedAuth };
  }

  return { read };
}

export type CodexRateLimitsReader = ReturnType<typeof createCodexRateLimitsReader>;
