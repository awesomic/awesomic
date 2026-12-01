/**
 * Every person's browser on this VM: start (idempotent, capacity-capped),
 * stop, idle close, and the loopback CDP endpoint agent-browser connects to.
 *
 * Idle close never loses state: the host cannot push state to the worker, so
 * an idle browser closes only after the worker pulled its state *after* its
 * last activity (`GET /users/:u/state` records the export time).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";
import { BROWSER_IDLE_CLOSE_MS, MAX_BROWSERS_PER_VM } from "@/shared/browser-contract.ts";
import type { CdpEndpoint, CdpMessage } from "./cdp.ts";
import { FIRST_DISPLAY, LAST_DISPLAY, pickDisplay, RECLAIM_STALE_DISPLAYS_SCRIPT } from "./chrome.ts";
import { CdpCommandError, HostError } from "./errors.ts";
import { UserBrowser } from "./user-browser.ts";
import {
  BROWSER_USER_COLLISION_EXIT,
  browserUserFor,
  PREPARE_BROWSER_USER_SCRIPT,
  WIPE_BROWSER_USER_SCRIPT,
} from "./users.ts";
import type { StartBody } from "./wire.ts";

const SWEEP_MS = 30_000;
/** Degrade-ladder tick; a recovered viewer climbs from step 3 to 0 in about 1 s (three 250 ms quiet steps). */
const TICK_MS = 250;
const MAX_PROXY_MESSAGE = 64 * 1024 * 1024;

interface ProxySocketData {
  secret: string;
  endpoint: CdpEndpoint | null;
}

/** Runs a fixed root script with positional arguments and a minimal environment. */
function runRootScript(script: string, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/bash", ["-c", script, "browser-host", ...args], {
      env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
      stdio: ["ignore", "ignore", "ignore"],
    });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/**
 * A browser closes when nobody watches it, nothing used it for
 * `BROWSER_IDLE_CLOSE_MS`, and the worker pulled its state after that last use.
 */
export function shouldIdleClose(
  browser: { watched: boolean; lastActivityAt: number; lastExportAt: number },
  now: number,
): boolean {
  if (browser.watched) return false;
  if (now - browser.lastActivityAt < BROWSER_IDLE_CLOSE_MS) return false;
  return browser.lastExportAt > browser.lastActivityAt;
}

/**
 * What a failed start logs: the CDP method and code Chrome refused, or the
 * host's own launch error. Never Chrome's message text, which can carry URLs.
 */
export function startFailure(error: unknown): string {
  if (error instanceof CdpCommandError) return `CdpCommandError ${error.method} ${error.cdpCode}`;
  return error instanceof Error ? `${error.name}: ${error.message.slice(0, 200)}` : "unknown";
}

/**
 * People holding a browser slot: running or starting. A starting browser is in
 * both maps once its launch registers it, so each person counts once.
 */
export function occupiedSlots(running: Iterable<string>, starting: Iterable<string>): number {
  return new Set([...running, ...starting]).size;
}

export class BrowserHost {
  private readonly browsers = new Map<string, UserBrowser>();
  private readonly starting = new Map<string, Promise<UserBrowser>>();
  /** Wipes in flight: a new start for that person waits, or the wipe would hit the new browser. */
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly bySecret = new Map<string, UserBrowser>();
  private readonly secretOf = new Map<UserBrowser, string>();
  private proxy: Server<ProxySocketData> | null = null;
  private timers: Timer[] = [];

  constructor(
    readonly projectId: string,
    private readonly now: () => number = Date.now,
  ) {}

  listen(): void {
    this.proxy = Bun.serve<ProxySocketData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, server) => {
        const match = /^\/cdp\/([A-Za-z0-9_-]{32})$/.exec(new URL(req.url).pathname);
        if (match?.[1] && this.bySecret.has(match[1])) {
          if (server.upgrade(req, { data: { secret: match[1], endpoint: null } })) return undefined;
        }
        return new Response(null, { status: 404 });
      },
      websocket: {
        maxPayloadLength: MAX_PROXY_MESSAGE,
        open: (ws) => this.proxyOpen(ws),
        message: (ws, message) => this.proxyMessage(ws, message),
        close: (ws) => ws.data.endpoint?.close(),
      },
    });
    this.timers.push(setInterval(() => void this.sweep(), SWEEP_MS));
    this.timers.push(setInterval(() => this.tick(), TICK_MS));
  }

  private proxyOpen(ws: ServerWebSocket<ProxySocketData>): void {
    const router = this.bySecret.get(ws.data.secret)?.cdpRouter;
    if (!router) {
      ws.close(1011, "gone");
      return;
    }
    ws.data.endpoint = router.connect((message: CdpMessage) => ws.send(JSON.stringify(message)), { guest: true });
  }

  private proxyMessage(ws: ServerWebSocket<ProxySocketData>, message: string | Buffer): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(typeof message === "string" ? message : message.toString("utf8"));
    } catch {
      // agent-browser only speaks JSON; anything else is dropped like Chrome would.
      return;
    }
    if (typeof parsed === "object" && parsed !== null) ws.data.endpoint?.send(parsed as CdpMessage);
  }

  private tick(): void {
    for (const browser of this.browsers.values()) browser.tick();
  }

  /** Closes browsers nobody used since the worker last pulled their state. */
  async sweep(): Promise<void> {
    const now = this.now();
    for (const [userId, browser] of this.browsers) {
      const idle = {
        watched: browser.hasViewers(),
        lastActivityAt: browser.lastActivityAt,
        lastExportAt: browser.lastExportAt,
      };
      if (!shouldIdleClose(idle, now)) continue;
      await this.stop(userId);
    }
  }

  get(userId: string): UserBrowser {
    const browser = this.browsers.get(userId);
    if (!browser || browser.status !== "running")
      throw new HostError("browser_not_started", "The browser is not running.");
    return browser;
  }

  /** Every running browser with the resolver rules it started with (for `/health`). */
  users(): Array<{ user_id: string; resolver_rules: string[] }> {
    return [...this.browsers.entries()]
      .filter(([, browser]) => browser.status === "running")
      .map(([userId, browser]) => ({ user_id: userId, resolver_rules: browser.resolverRules }));
  }

  async start(userId: string, body: StartBody): Promise<UserBrowser> {
    const running = this.browsers.get(userId);
    if (running?.status === "running") {
      running.touch();
      return running;
    }
    const pending = this.starting.get(userId);
    if (pending) return pending;
    if (occupiedSlots(this.browsers.keys(), this.starting.keys()) >= MAX_BROWSERS_PER_VM) {
      throw new HostError("browser_capacity", `This computer already runs ${MAX_BROWSERS_PER_VM} browsers.`);
    }
    const task = this.launch(userId, body);
    this.starting.set(userId, task);
    try {
      return await task;
    } finally {
      this.starting.delete(userId);
    }
  }

  private async launch(userId: string, body: StartBody): Promise<UserBrowser> {
    if (!this.proxy) throw new Error("browser host is not listening");
    await this.stopping.get(userId);
    const user = browserUserFor(this.projectId, userId);
    const prepared = await runRootScript(PREPARE_BROWSER_USER_SCRIPT, [user.name, String(user.uid), userId]);
    if (prepared === BROWSER_USER_COLLISION_EXIT) {
      throw new HostError("browser_unavailable", "This person's browser user collides with another on this computer.");
    }
    if (prepared !== 0) {
      throw new HostError("browser_unavailable", `The browser user could not be prepared (exit ${prepared}).`);
    }
    const held = () => new Set([...this.browsers.values()].map((b) => b.display));
    let display = pickDisplay(held());
    if (display === null) {
      // Every display looks taken: free the ones whose Xvfb is gone, then look again
      // (against the browsers registered meanwhile).
      await runRootScript(RECLAIM_STALE_DISPLAYS_SCRIPT, ["/tmp", String(FIRST_DISPLAY), String(LAST_DISPLAY)]);
      display = pickDisplay(held());
    }
    if (display === null) throw new HostError("browser_capacity", "No free display on this computer.");
    const secret = randomBytes(24).toString("base64url");
    const url = `ws://127.0.0.1:${this.proxy.port}/cdp/${secret}`;
    const browser = new UserBrowser(this.projectId, userId, user, display, url, this.now);
    this.bySecret.set(secret, browser);
    this.secretOf.set(browser, secret);
    browser.onExit(() => {
      if (this.browsers.get(userId) === browser) void this.stop(userId);
    });
    this.browsers.set(userId, browser);
    try {
      await browser.start(body);
      return browser;
    } catch (error) {
      await this.stop(userId);
      if (error instanceof HostError) throw error;
      console.error("browser-host: start failed", startFailure(error));
      throw new HostError("browser_unavailable", "The browser could not start.");
    }
  }

  async stop(userId: string): Promise<void> {
    const browser = this.browsers.get(userId);
    if (!browser) return;
    this.browsers.delete(userId);
    const secret = this.secretOf.get(browser);
    if (secret) this.bySecret.delete(secret);
    this.secretOf.delete(browser);
    browser.shutdown();
    const wipe = runRootScript(WIPE_BROWSER_USER_SCRIPT, [browser.user.name, String(browser.user.uid)]).then(
      () => undefined,
    );
    this.stopping.set(userId, wipe);
    try {
      await wipe;
    } finally {
      if (this.stopping.get(userId) === wipe) this.stopping.delete(userId);
    }
  }

  async stopAll(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    for (const userId of [...this.browsers.keys()]) await this.stop(userId);
    this.proxy?.stop(true);
  }
}
