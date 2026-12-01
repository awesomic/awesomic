/**
 * Runs agent-browser for one person's browser: as their browser user, with an
 * explicit environment, connected (through `AGENT_BROWSER_CONFIG`, never argv)
 * to the loopback CDP endpoint the host serves for that browser. One daemon
 * session per browser; the host keeps track of which tab it is on.
 */
import { spawn } from "node:child_process";
import { BROWSER_IMAGE_ROOT } from "@/shared/browser-contract.ts";
import { cliErrorCode } from "./agent-plan.ts";
import { HostError } from "./errors.ts";
import { type BrowserUserIo, writeUserFile } from "./user-files.ts";
import { type BrowserUser, browserUserPaths, runAsUserArgv } from "./users.ts";

export const AGENT_BROWSER_PATH = `${BROWSER_IMAGE_ROOT}/agent-browser/bin/agent-browser-linux-x64`;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** agent-browser's own action timeout; the host's per-op deadline is enforced around it. */
const AGENT_DEFAULT_TIMEOUT_MS = 30_000;
/** Time on top of the op's own timeout for the CLI and daemon to answer. */
const CLI_GRACE_MS = 5_000;

interface CliResult {
  data: Record<string, unknown>;
}

export class AgentCli {
  /** CDP target agent-browser's session is on, as far as the host knows. */
  currentTarget: string | null = null;
  private readonly configPath: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly user: BrowserUser,
    private readonly cdpUrl: string,
  ) {
    this.configPath = `${browserUserPaths(user).agent}/config.json`;
  }

  /** Writes the connection config as the browser user (0600 in its own 0700 agent dir). */
  async prepare(io: BrowserUserIo): Promise<void> {
    await writeUserFile(io, this.configPath, new TextEncoder().encode(JSON.stringify({ cdp: this.cdpUrl })));
  }

  /**
   * Runs one command on `targetId` after the previous one finished — one
   * daemon, one tab at a time — switching agent-browser's tab first when needed.
   */
  run(targetId: string, argv: string[], timeoutMs: number): Promise<CliResult> {
    const task = async () => {
      if (this.currentTarget !== targetId) {
        this.currentTarget = null;
        await this.exec(["tab", targetId], 10_000);
        this.currentTarget = targetId;
      }
      return this.exec(argv, timeoutMs);
    };
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private exec(argv: string[], timeoutMs: number): Promise<CliResult> {
    const paths = browserUserPaths(this.user);
    const [setpriv, ...prefix] = runAsUserArgv(this.user);
    if (!setpriv) return Promise.reject(new Error("setpriv argv is empty"));
    const env: Record<string, string> = {
      HOME: paths.agent,
      PATH: "/usr/bin:/bin",
      TMPDIR: paths.tmp,
      AGENT_BROWSER_CONFIG: this.configPath,
      AGENT_BROWSER_SOCKET_DIR: `${paths.agent}/s`,
      AGENT_BROWSER_SESSION: "tabs",
      // Dialogs belong to the person watching; the host answers them.
      AGENT_BROWSER_NO_AUTO_DIALOG: "1",
      // Constant on purpose: a different launch environment restarts the daemon,
      // which forgets every element ref of the last snapshot.
      AGENT_BROWSER_DEFAULT_TIMEOUT: String(AGENT_DEFAULT_TIMEOUT_MS),
      AGENT_BROWSER_DOWNLOAD_PATH: paths.downloads,
    };
    return new Promise((resolve, reject) => {
      const child = spawn(setpriv, [...prefix, AGENT_BROWSER_PATH, "--json", ...argv], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      child.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_OUTPUT_BYTES) chunks.push(chunk);
      });
      // agent-browser's stderr can echo page text; it is drained, never logged.
      child.stderr?.resume();
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new HostError("browser_timeout", "The browser did not answer in time."));
      }, timeoutMs + CLI_GRACE_MS);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", () => {
        clearTimeout(timer);
        if (size > MAX_OUTPUT_BYTES) {
          reject(new HostError("browser_action_failed", "The page returned too much output."));
          return;
        }
        try {
          resolve(parseCliOutput(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          reject(error);
        }
      });
    });
  }
}

/** agent-browser `--json` output → its `data`, or a typed `HostError`. */
export function parseCliOutput(stdout: string): CliResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new HostError("browser_action_failed", "The browser tool returned an unreadable answer.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HostError("browser_action_failed", "The browser tool returned an unreadable answer.");
  }
  const result = parsed as { success?: unknown; data?: unknown; error?: unknown };
  if (result.success !== true) {
    const message =
      typeof result.error === "string" && result.error ? result.error.slice(0, 500) : "The action failed.";
    throw new HostError(cliErrorCode(message), message);
  }
  const data = typeof result.data === "object" && result.data !== null ? (result.data as Record<string, unknown>) : {};
  return { data };
}

/** The page text an agent-browser answer carries for snapshot / read / get text. */
export function cliText(data: Record<string, unknown>): string {
  for (const key of ["snapshot", "text", "content", "markdown", "result", "value"]) {
    const value = data[key];
    if (typeof value === "string") return value;
  }
  return "";
}
