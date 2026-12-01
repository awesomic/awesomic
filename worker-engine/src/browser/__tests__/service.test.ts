import { describe, expect, test } from "bun:test";
import type { ProjectEvent } from "@/events/project-event-bus.ts";
import { BROWSER_AGENT_OPS, BROWSER_IDLE_CLOSE_MS, BROWSER_STATE_PULL_MS } from "@/shared/browser-contract.ts";
import { buildBrowserResolverRules } from "../resolver-rules.ts";
import { type BrowserRuntimeDeps, createBrowserRuntime, REPEATABLE_AGENT_OPS, siteOfUrl } from "../service.ts";
import { BrowserError } from "../service-contract.ts";
import { createFakeBrowserStore, createFakeHostClient, PROJECT_ID, TAB_1, USER_A, USER_B } from "./browser-fakes.ts";

function harness(overrides: Partial<BrowserRuntimeDeps> = {}) {
  let nowMs = 1_800_000_000_000;
  const store = createFakeBrowserStore();
  store.setClock(() => new Date(nowMs));
  const host = createFakeHostClient();
  const events: Array<{ projectId: string; event: ProjectEvent }> = [];
  const intervals: Array<() => void> = [];
  const extensions: number[] = [];
  const leaseOpens: string[] = [];
  const vm = { name: `pvm-${PROJECT_ID}` } as never;
  const ensureCalls: number[] = [];
  const hostStops: Array<string | null> = [];
  const locks: string[] = [];
  const runtime = createBrowserRuntime({
    store: store.store,
    runtimeBackendKind: async () => "vercel",
    sealedHosts: async () => ["api.sealed.example.com"],
    getRunningVm: async () => vm,
    publishEvent: async (projectId, event) => {
      events.push({ projectId, event });
    },
    env: {},
    ensureHost: (async () => {
      ensureCalls.push(nowMs);
      return {
        client: host.client,
        hostSessionId: host.hostSessionId,
        health: await host.client.health(),
        started: false,
      };
    }) as never,
    attachHost: (async () => ({
      client: host.client,
      receipt: { cmdId: "c", port: 3907, version: "v", hostSessionId: host.hostSessionId },
    })) as never,
    stopHost: (async (_vm: unknown, cmdId: string | null) => {
      hostStops.push(cmdId);
    }) as never,
    withHostLock: async (projectId, operation) => {
      locks.push(projectId);
      return operation();
    },
    extendTimeout: async (_vm, ms) => {
      extensions.push(ms);
    },
    now: () => nowMs,
    setInterval: (fn) => {
      intervals.push(fn);
      return intervals.length;
    },
    clearInterval: () => {},
    ...overrides,
  });
  runtime.bindLeases({
    openBrowser: async ({ projectId }) => {
      leaseOpens.push(projectId);
      return { handle: vm, release: async () => {} };
    },
  });
  return {
    runtime,
    store,
    host,
    events,
    intervals,
    extensions,
    leaseOpens,
    ensureCalls,
    hostStops,
    locks,
    advance(ms: number) {
      nowMs += ms;
    },
    async tickAll() {
      for (const fn of intervals) fn();
      await new Promise((resolve) => setTimeout(resolve, 5));
    },
  };
}

const cookie = (domain: string) => ({ name: "sid", value: "v", domain, path: "/", httpOnly: true, secure: true });

describe("browser session", () => {
  test("a project not on a Vercel VM is unavailable with runtime_unsupported", async () => {
    const h = harness({ runtimeBackendKind: async () => "digitalocean" });
    await expect(h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true })).resolves.toEqual({
      state: "unavailable",
      reason: "runtime_unsupported",
      tabs: [],
    });
    expect(h.leaseOpens).toEqual([]);
  });

  test("start wakes the VM, ensures the host, restores state with the resolver rules, then reports ready", async () => {
    const h = harness();
    h.store.states.set(`${PROJECT_ID}:${USER_A}`, {
      cookies: [],
      local_storage: [],
      tabs: [{ tab_id: TAB_1, url: "https://example.com/", title: "Example" }],
    });
    const session = await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true });
    expect(session.state).toBe("ready");
    expect(session.tabs.map((t) => t.tab_id)).toEqual([TAB_1]);
    expect(h.leaseOpens).toEqual([PROJECT_ID]);
    expect(h.host.starts[0]?.body.resolver_rules).toEqual(
      buildBrowserResolverRules({ sealedHosts: ["api.sealed.example.com"], env: {} }),
    );
    expect(h.host.starts[0]?.body.state?.tabs[0]?.tab_id).toBe(TAB_1);
  });

  test("the host is ensured under the project's cross-worker host lock", async () => {
    const locked: Array<{ projectId: string; ensuresInside: number }> = [];
    let ensures: () => number = () => 0;
    const h = harness({
      withHostLock: async (projectId, operation) => {
        const before = ensures();
        const result = await operation();
        locked.push({ projectId, ensuresInside: ensures() - before });
        return result;
      },
    });
    ensures = () => h.ensureCalls.length;
    await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true });
    expect(locked).toEqual([{ projectId: PROJECT_ID, ensuresInside: 1 }]);
  });

  test("a slow start answers starting with its stage, and a poll sees ready once it finishes", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness();
    h.runtime.bindLeases({
      openBrowser: async () => {
        await gate;
        return { handle: { name: "vm" } as never, release: async () => {} };
      },
    });
    const first = await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true });
    expect(first).toEqual({ state: "starting", stage: "waking_computer", tabs: [] });
    release();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const poll = await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: false });
    expect(poll.state).toBe("ready");
  });

  test("while starting, the session lists the tabs the saved state will reopen", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness();
    h.store.states.set(`${PROJECT_ID}:${USER_A}`, {
      cookies: [],
      local_storage: [],
      tabs: [{ tab_id: TAB_1, url: "https://example.com/", title: "Example" }],
    });
    h.runtime.bindLeases({
      openBrowser: async () => {
        await gate;
        return { handle: { name: "vm" } as never, release: async () => {} };
      },
    });
    const first = await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true });
    expect(first.state).toBe("starting");
    expect(first.tabs).toMatchObject([{ tab_id: TAB_1, url: "https://example.com/", title: "Example" }]);
    const poll = await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: false });
    expect(poll).toMatchObject({ state: "starting", tabs: [{ tab_id: TAB_1 }] });
    release();
  });

  test("a read never wakes the VM: asleep with the tabs the saved state will reopen", async () => {
    const h = harness({ getRunningVm: async () => null });
    h.store.states.set(`${PROJECT_ID}:${USER_A}`, {
      cookies: [],
      local_storage: [],
      tabs: [{ tab_id: TAB_1, url: "https://example.com/", title: "Example" }],
    });
    const read = await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: false });
    expect(read).toMatchObject({ state: "asleep", tabs: [{ tab_id: TAB_1, url: "https://example.com/" }] });
    expect(h.leaseOpens).toEqual([]);
    expect(h.ensureCalls).toEqual([]);
  });

  test("a read on a running VM whose host has no browser for the person is asleep and starts nothing", async () => {
    const h = harness();
    const read = await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: false });
    expect(read.state).toBe("asleep");
    expect(h.leaseOpens).toEqual([]);
    expect(h.host.starts).toEqual([]);
  });

  test("a read attaches to the person's running browser without the lease", async () => {
    const h = harness();
    await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true });
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://example.com/" });
    h.advance(60_000);
    const other = createBrowserRuntime({
      store: h.store.store,
      runtimeBackendKind: async () => "vercel",
      sealedHosts: async () => [],
      getRunningVm: async () => ({ name: "vm" }) as never,
      publishEvent: async () => {},
      env: {},
      withHostLock: (_projectId, operation) => operation(),
      attachHost: (async () => ({
        client: h.host.client,
        receipt: { cmdId: "c", port: 3907, version: "v", hostSessionId: h.host.hostSessionId },
      })) as never,
    });
    const opens: string[] = [];
    other.bindLeases({
      openBrowser: async ({ projectId }) => {
        opens.push(projectId);
        throw new Error("a read must not open the lease");
      },
    });
    const read = await other.service.session({ projectId: PROJECT_ID, userId: USER_A, start: false });
    expect(read.state).toBe("ready");
    expect(read.tabs.map((tab) => tab.url)).toEqual(["https://example.com/"]);
    expect(opens).toEqual([]);
  });

  test("a host at capacity reports capacity; a poll repeats the failure and a POST retries", async () => {
    const h = harness();
    let full = true;
    const start = h.host.client.start;
    h.host.client.start = async (userId, body) => {
      if (full) throw new BrowserError("browser_capacity", "full");
      return start(userId, body);
    };
    expect(await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true })).toMatchObject({
      state: "unavailable",
      reason: "capacity",
    });
    expect(await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: false })).toMatchObject({
      state: "unavailable",
      reason: "capacity",
    });
    full = false;
    expect((await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true })).state).toBe(
      "ready",
    );
  });
});

describe("tabs", () => {
  test("opening a tab records history and tells the person's devices", async () => {
    const h = harness();
    const opened = await h.runtime.service.openTab({
      projectId: PROJECT_ID,
      userId: USER_A,
      url: "https://github.com/",
    });
    expect(opened.url).toBe("https://github.com/");
    expect(h.store.visits).toEqual([
      { projectId: PROJECT_ID, userId: USER_A, url: "https://github.com/", title: "https://github.com/" },
    ]);
    expect(h.events).toEqual([
      {
        projectId: PROJECT_ID,
        event: { type: "browser_tabs_changed", payload: { project_id: PROJECT_ID, owner_user_id: USER_A } },
      },
    ]);
  });

  test("javascript:, file: and data: URLs never reach the host", async () => {
    const h = harness();
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "chrome://settings"]) {
      await expect(h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url })).rejects.toMatchObject({
        code: "browser_url_not_allowed",
      });
      await expect(
        h.runtime.service.agentOp({ projectId: PROJECT_ID, userId: USER_A, op: "open", args: { url } }),
      ).rejects.toMatchObject({ code: "browser_url_not_allowed" });
    }
    expect(h.host.calls.filter((call) => call.startsWith("open") || call.startsWith("agent"))).toEqual([]);
  });

  test("a stream opens only for a tab in the caller's own browser", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    const tabA = h.host.running.get(USER_A)?.tabs[0]?.tab_id ?? "";
    await expect(
      h.runtime.service.openStream({ projectId: PROJECT_ID, userId: USER_B, tabId: tabA }),
    ).rejects.toMatchObject({
      code: "browser_tab_not_found",
    });
    await expect(
      h.runtime.service.openStream({ projectId: PROJECT_ID, userId: USER_A, tabId: tabA }),
    ).resolves.toMatchObject({
      url: expect.stringContaining(tabA),
    });
  });
});

describe("agent ops", () => {
  test("an op outside the allowlist is refused before any host call", async () => {
    const h = harness();
    await expect(
      h.runtime.service.agentOp({ projectId: PROJECT_ID, userId: USER_A, op: "cookies" as never, args: {} }),
    ).rejects.toMatchObject({ code: "browser_op_not_allowed" });
    expect(h.leaseOpens).toEqual([]);
  });

  test("read-only ops publish nothing; acting ops publish and record the page", async () => {
    const h = harness();
    await h.runtime.service.agentOp({
      projectId: PROJECT_ID,
      userId: USER_A,
      op: "open",
      args: { url: "https://example.com/" },
    });
    expect(h.events).toHaveLength(1);
    expect(h.store.visits.map((v) => v.url)).toEqual(["https://example.com/"]);
    const snap = await h.runtime.service.agentOp({ projectId: PROJECT_ID, userId: USER_A, op: "snapshot", args: {} });
    expect(snap.text).toBe("snapshot");
    expect(h.events).toHaveLength(1);
    const shot = await h.runtime.service.agentOp({ projectId: PROJECT_ID, userId: USER_A, op: "screenshot", args: {} });
    expect(new TextDecoder().decode(shot.image)).toBe("jpeg");
  });

  test("a host that restarted elsewhere is ensured again once", async () => {
    const h = harness();
    await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true });
    h.host.running.delete(USER_A);
    const tabs = await h.runtime.service.agentOp({ projectId: PROJECT_ID, userId: USER_A, op: "tabs", args: {} });
    expect(tabs.tab).toBeNull();
    expect(h.host.calls.filter((call) => call === `start:${USER_A}`)).toHaveLength(2);
  });
});

describe("retries after a host went away", () => {
  function failOnce(
    h: ReturnType<typeof harness>,
    code: "browser_unavailable" | "browser_unauthorized" | "browser_not_started",
  ) {
    const agent = h.host.client.agent;
    let failed = false;
    h.host.client.agent = async (userId, input) => {
      if (!failed) {
        failed = true;
        throw new BrowserError(code, "host gone");
      }
      return agent(userId, input);
    };
  }

  const WRITE_OPS = BROWSER_AGENT_OPS.filter((op) => !REPEATABLE_AGENT_OPS.has(op));

  test("an action that may have run is never repeated after an ambiguous failure", async () => {
    expect(WRITE_OPS).toContain("click");
    expect(WRITE_OPS).not.toContain("wait");
    for (const op of WRITE_OPS) {
      const h = harness();
      await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true });
      failOnce(h, "browser_unavailable");
      await expect(
        h.runtime.service.agentOp({ projectId: PROJECT_ID, userId: USER_A, op, args: { url: "https://e.com/" } }),
      ).rejects.toMatchObject({ code: "browser_unavailable" });
      expect(h.host.calls.filter((call) => call.startsWith("agent"))).toHaveLength(0);
    }
  });

  test("an action the host refused before running is retried once on a fresh host", async () => {
    for (const code of ["browser_unauthorized", "browser_not_started"] as const) {
      const h = harness();
      await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true });
      failOnce(h, code);
      await h.runtime.service.agentOp({ projectId: PROJECT_ID, userId: USER_A, op: "click", args: { ref: "e1" } });
      expect(h.host.calls.filter((call) => call.startsWith("agent"))).toEqual([`agent:${USER_A}:click`]);
    }
  });

  test("every read, wait included, is retried after an unreachable host", async () => {
    for (const op of REPEATABLE_AGENT_OPS) {
      const h = harness();
      await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true });
      failOnce(h, "browser_unavailable");
      await h.runtime.service.agentOp({ projectId: PROJECT_ID, userId: USER_A, op, args: {} });
      expect(h.host.calls.filter((call) => call.startsWith("agent"))).toEqual([`agent:${USER_A}:${op}`]);
    }
  });

  test("a blocked address reaches the caller as its own code, never retried or turned into another", async () => {
    const h = harness();
    await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true });
    let attempts = 0;
    h.host.client.agent = async () => {
      attempts += 1;
      throw new BrowserError("browser_address_blocked", "blocked");
    };
    await expect(
      h.runtime.service.agentOp({
        projectId: PROJECT_ID,
        userId: USER_A,
        op: "open",
        args: { url: "https://x.sites.example/" },
      }),
    ).rejects.toMatchObject({ code: "browser_address_blocked" });
    expect(attempts).toBe(1);
  });

  test("a read that fails twice is retried once: two ensures, then the failure", async () => {
    const h = harness();
    h.host.client.agent = async () => {
      throw new BrowserError("browser_unavailable", "host gone");
    };
    await expect(
      h.runtime.service.agentOp({ projectId: PROJECT_ID, userId: USER_A, op: "snapshot", args: {} }),
    ).rejects.toMatchObject({ code: "browser_unavailable" });
    expect(h.ensureCalls).toHaveLength(2);
  });
});

describe("state pull, hold and idle close", () => {
  test("a browser closed elsewhere is dropped from activity instead of failing every minute", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://example.com/" });
    h.host.running.delete(USER_A);
    h.advance(BROWSER_STATE_PULL_MS * 2 + BROWSER_IDLE_CLOSE_MS);
    await h.tickAll();
    const callsAfterClose = h.host.calls.length;
    h.advance(BROWSER_STATE_PULL_MS);
    await h.tickAll();
    expect(h.host.calls.length).toBe(callsAfterClose);
  });

  test("a host that went away under the cache is rechecked once, then the browser is no longer pulled", async () => {
    let vmRunning = true;
    const h = harness({ getRunningVm: async () => (vmRunning ? ({ name: "vm" } as never) : null) });
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://example.com/" });
    // The provider destroyed the VM: every call to the cached host now fails as unreachable.
    vmRunning = false;
    let pulls = 0;
    h.host.client.state = async () => {
      pulls += 1;
      throw new BrowserError("browser_unavailable", "unreachable");
    };
    h.advance(BROWSER_STATE_PULL_MS * 2 + BROWSER_IDLE_CLOSE_MS);
    for (let i = 0; i < 4; i += 1) {
      h.advance(BROWSER_STATE_PULL_MS);
      await h.tickAll();
    }
    expect(pulls).toBe(1);
  });

  test("a stale cache whose host restarted elsewhere is refreshed, and a browser it no longer runs is dropped", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://example.com/" });
    let pulls = 0;
    h.host.client.state = async () => {
      pulls += 1;
      throw new BrowserError("browser_unauthorized", "ticket refused");
    };
    // The route now leads to a new host (another worker restarted it) that runs no browser for the person.
    const fresh = createFakeHostClient("99999999-9999-4999-8999-999999999999");
    Object.assign(h.host, { hostSessionId: fresh.hostSessionId });
    h.host.client.health = fresh.client.health;
    h.advance(BROWSER_STATE_PULL_MS * 2 + BROWSER_IDLE_CLOSE_MS);
    for (let i = 0; i < 4; i += 1) {
      h.advance(BROWSER_STATE_PULL_MS);
      await h.tickAll();
    }
    expect(pulls).toBe(1);
    expect(fresh.calls).toContain("health");
  });

  test("while active the state is pulled, the hold renewed and the VM timeout extended", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://example.com/" });
    const stopViewing = h.runtime.attachViewer(PROJECT_ID, USER_A);
    h.advance(BROWSER_STATE_PULL_MS);
    await h.tickAll();
    expect(h.store.states.get(`${PROJECT_ID}:${USER_A}`)?.tabs).toHaveLength(1);
    expect(h.extensions.length).toBeGreaterThan(0);
    expect((await h.store.store.lastActiveAt(PROJECT_ID))?.getTime()).toBe(1_800_000_000_000 + BROWSER_STATE_PULL_MS);
    stopViewing();
  });

  test("a browser nobody used for 15 minutes is saved and closed", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://example.com/" });
    h.advance(BROWSER_STATE_PULL_MS * 2);
    await h.tickAll();
    expect(h.host.running.has(USER_A)).toBe(true);
    h.advance(BROWSER_IDLE_CLOSE_MS);
    await h.tickAll();
    expect(h.host.running.has(USER_A)).toBe(false);
    expect(h.store.states.get(`${PROJECT_ID}:${USER_A}`)?.tabs).toHaveLength(1);
  });

  test("before the VM is destroyed every running browser's state is saved", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_B, url: "https://b.example.com/" });
    h.store.states.clear();
    await h.runtime.hold.beforeDestroy(PROJECT_ID, {} as never);
    expect([...h.store.states.keys()].sort()).toEqual([`${PROJECT_ID}:${USER_A}`, `${PROJECT_ID}:${USER_B}`].sort());
  });
});

describe("shared sites and sealed hosts", () => {
  test("forgetting a site signs every other running browser out of it", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_B, url: "https://b.example.com/" });
    await h.runtime.service.forgetSite({ projectId: PROJECT_ID, site: "example.com", keepUserId: USER_A });
    expect(h.host.calls.filter((call) => call.startsWith("forget"))).toEqual([`forget:${USER_B}:example.com`]);
  });

  test("one browser that cannot be signed out stops the whole host, after the others are saved without the site", async () => {
    const h = harness();
    const userC = "66666666-6666-4666-8666-666666666666";
    for (const user of [USER_A, USER_B, userC]) {
      await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: user, url: "https://x.example.com/" });
    }
    const forget = h.host.client.forgetSite;
    h.host.client.forgetSite = async (userId, site) => {
      if (userId === USER_B) throw new BrowserError("browser_timeout", "slow");
      return forget(userId, site);
    };
    const state = h.host.client.state;
    h.host.client.state = async (userId) => ({ ...(await state(userId)), cookies: [cookie(".example.com")] });
    h.store.states.clear();
    await h.runtime.service.forgetSite({ projectId: PROJECT_ID, site: "example.com", keepUserId: USER_A });
    expect(h.host.calls.filter((call) => call.startsWith("forget"))).toEqual([`forget:${userC}:example.com`]);
    expect(h.hostStops).toEqual(["c"]);
    expect(h.store.states.get(`${PROJECT_ID}:${userC}`)?.cookies).toEqual([]);
    expect(h.store.states.get(`${PROJECT_ID}:${USER_A}`)?.cookies).toHaveLength(1);
    expect(h.locks).toContain(PROJECT_ID);
  });

  test("a sign-out that cannot be confirmed fails in plain words, and the site stays stripped until it is", async () => {
    const h = harness({
      stopHost: (async () => {
        throw new BrowserError("browser_unavailable", "The browser host port could not be freed");
      }) as never,
    });
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_B, url: "https://b.example.com/" });
    h.host.client.health = async () => {
      throw new BrowserError("browser_unavailable", "Browser host error 502");
    };
    const failure = await h.runtime.service
      .forgetSite({ projectId: PROJECT_ID, site: "example.com", keepUserId: USER_A })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: "browser_unavailable",
      message: "Couldn't sign everyone out of example.com yet — try again.",
    });
    // Long past the two minutes, a state pulled from the still-running browser never saves the site.
    h.advance(10 * 60_000);
    const health = createFakeHostClient().client.health;
    h.host.client.health = async () => ({ ...(await health()), users: [{ user_id: USER_B, resolver_rules: [] }] });
    const state = h.host.client.state;
    h.host.client.state = async (userId) => ({
      ...(await state(userId)),
      cookies: [cookie(".example.com"), cookie(".other.org")],
    });
    await h.runtime.hold.beforeDestroy(PROJECT_ID, {} as never);
    expect(h.store.states.get(`${PROJECT_ID}:${USER_B}`)?.cookies.map((c) => c.domain)).toEqual([".other.org"]);
  });

  test("a sign-out that failed keeps the site stripped for an hour, not for the worker's whole life", async () => {
    const h = harness({
      stopHost: (async () => {
        throw new BrowserError("browser_unavailable", "The browser host port could not be freed");
      }) as never,
    });
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_B, url: "https://b.example.com/" });
    const health = h.host.client.health;
    h.host.client.health = async () => {
      throw new BrowserError("browser_unavailable", "Browser host error 502");
    };
    await h.runtime.service
      .forgetSite({ projectId: PROJECT_ID, site: "example.com", keepUserId: USER_A })
      .catch(() => undefined);
    h.host.client.health = health;
    const state = h.host.client.state;
    h.host.client.state = async (userId) => ({
      ...(await state(userId)),
      cookies: [cookie(".example.com"), cookie(".other.org")],
    });
    const domains = () => h.store.states.get(`${PROJECT_ID}:${USER_B}`)?.cookies.map((c) => c.domain);
    h.advance(59 * 60_000);
    await h.runtime.hold.beforeDestroy(PROJECT_ID, {} as never);
    expect(domains()).toEqual([".other.org"]);
    h.advance(2 * 60_000);
    await h.runtime.hold.beforeDestroy(PROJECT_ID, {} as never);
    expect(domains()).toEqual([".example.com", ".other.org"]);
  });

  test("a project whose VM is not running has nothing to sign out", async () => {
    const h = harness({ getRunningVm: async () => null });
    await h.runtime.service.forgetSite({ projectId: PROJECT_ID, site: "example.com", keepUserId: USER_A });
    expect(h.hostStops).toEqual([]);
    expect(h.host.calls).toEqual([]);
  });

  test("a running VM with no usable host receipt still has its host port freed before the sign-out succeeds", async () => {
    const h = harness({ attachHost: (async () => null) as never });
    await h.runtime.service.forgetSite({ projectId: PROJECT_ID, site: "example.com", keepUserId: USER_A });
    expect(h.hostStops).toEqual([null]);
  });

  test("another host answering on the route is not trusted: the receipt's host is stopped", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_B, url: "https://b.example.com/" });
    const health = h.host.client.health;
    h.host.client.health = async () => ({ ...(await health()), host_session_id: "someone-else" });
    await h.runtime.service.forgetSite({ projectId: PROJECT_ID, site: "example.com", keepUserId: USER_A });
    expect(h.host.calls.filter((call) => call.startsWith("forget"))).toEqual([]);
    expect(h.hostStops).toEqual(["c"]);
  });

  test("a state pulled just after a sign-out never writes the revoked site back, except for its owner", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_B, url: "https://b.example.com/" });
    const state = h.host.client.state;
    h.host.client.state = async (userId) => ({
      ...(await state(userId)),
      cookies: [cookie(".example.com"), cookie(".other.org")],
    });
    await h.runtime.service.forgetSite({ projectId: PROJECT_ID, site: "example.com", keepUserId: USER_A });
    await h.runtime.service.stopUserBrowser({ projectId: PROJECT_ID, userId: USER_B });
    await h.runtime.service.stopUserBrowser({ projectId: PROJECT_ID, userId: USER_A });
    const domains = (user: string) => h.store.states.get(`${PROJECT_ID}:${user}`)?.cookies.map((c) => c.domain);
    expect(domains(USER_B)).toEqual([".other.org"]);
    expect(domains(USER_A)).toEqual([".example.com", ".other.org"]);
    // Two minutes on, the memory is gone.
    h.advance(2 * 60_000 + 1);
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_B, url: "https://b.example.com/" });
    await h.runtime.service.stopUserBrowser({ projectId: PROJECT_ID, userId: USER_B });
    expect(domains(USER_B)).toEqual([".example.com", ".other.org"]);
  });

  test("a newly shared login is pushed to every other running browser, never the owner's", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_B, url: "https://b.example.com/" });
    await h.runtime.service.pushSharedLogin({
      projectId: PROJECT_ID,
      ownerUserId: USER_A,
      login: { site: "example.com", cookies: [], shared: false },
    });
    expect(h.host.calls.filter((call) => call.startsWith("shared"))).toEqual([`shared:${USER_B}:example.com`]);
  });

  test("a shared login reaches running browsers only; a stopped host or one failing browser is not an error", async () => {
    const h = harness();
    await h.runtime.service.pushSharedLogin({
      projectId: PROJECT_ID,
      ownerUserId: USER_A,
      login: { site: "example.com", cookies: [], shared: true },
    });
    expect(h.host.calls.filter((call) => call.startsWith("shared"))).toEqual([]);
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_B, url: "https://b.example.com/" });
    h.host.client.addSharedLogins = async () => {
      throw new BrowserError("browser_unavailable", "Browser host error 502");
    };
    await h.runtime.service.pushSharedLogin({
      projectId: PROJECT_ID,
      ownerUserId: USER_A,
      login: { site: "example.com", cookies: [], shared: true },
    });
  });

  test("forgetting a site when the host does not answer stops the whole host before it succeeds", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_B, url: "https://b.example.com/" });
    h.host.client.health = async () => {
      throw new BrowserError("browser_unavailable", "Browser host error 502");
    };
    await h.runtime.service.forgetSite({ projectId: PROJECT_ID, site: "example.com", keepUserId: USER_A });
    expect(h.host.calls.filter((call) => call.startsWith("forget"))).toEqual([]);
    expect(h.hostStops).toEqual(["c"]);
  });

  test("a browser that does not block a new sealed host is saved and restarted with it", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    await h.runtime.blockSealedHosts(PROJECT_ID, ["api.sealed.example.com"]);
    expect(h.host.calls.filter((call) => call.startsWith("stop"))).toEqual([]);
    await h.runtime.blockSealedHosts(PROJECT_ID, ["api.sealed.example.com", "new.sealed.example.com"]);
    expect(h.host.calls.filter((call) => call.startsWith("stop"))).toEqual([`stop:${USER_A}`]);
    expect(h.host.running.get(USER_A)?.rules).toContain("MAP new.sealed.example.com ~NOTFOUND");
    expect(h.host.running.get(USER_A)?.tabs).toHaveLength(1);
  });

  test("a running VM with no usable host receipt still has its host port freed before the push", async () => {
    const h = harness({ attachHost: (async () => null) as never });
    await h.runtime.blockSealedHosts(PROJECT_ID, ["new.sealed.example.com"]);
    expect(h.hostStops).toEqual([null]);
  });

  test("a sealed-host check takes the project's host lock", async () => {
    const locked: string[] = [];
    const h = harness({
      withHostLock: (async (projectId: string, operation: () => Promise<unknown>) => {
        locked.push(projectId);
        return operation();
      }) as never,
    });
    await h.runtime.blockSealedHosts(PROJECT_ID, ["new.sealed.example.com"]);
    expect(locked).toEqual([PROJECT_ID]);
  });

  test("a project whose VM is not running is left alone", async () => {
    const h = harness({ getRunningVm: async () => null });
    await h.runtime.blockSealedHosts(PROJECT_ID, ["new.sealed.example.com"]);
    expect(h.host.calls).toEqual([]);
  });

  test("a browser idle for hours is still checked and restarted: activity marks are not trusted", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    h.store.active.clear();
    h.advance(6 * 60 * 60_000);
    await h.runtime.blockSealedHosts(PROJECT_ID, ["new.sealed.example.com"]);
    expect(h.host.running.get(USER_A)?.rules).toContain("MAP new.sealed.example.com ~NOTFOUND");
  });

  test("one browser that cannot be stopped does not stop the others from being handled, and the push fails", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_B, url: "https://b.example.com/" });
    const stop = h.host.client.stop;
    h.host.client.stop = async (userId) => {
      if (userId === USER_A) throw new BrowserError("browser_timeout", "slow");
      return stop(userId);
    };
    await expect(h.runtime.blockSealedHosts(PROJECT_ID, ["new.sealed.example.com"])).rejects.toThrow(
      "could not be confirmed",
    );
    expect(h.host.running.get(USER_B)?.rules).toContain("MAP new.sealed.example.com ~NOTFOUND");
  });

  test("a browser whose restart fails stays stopped, which blocks too: no error", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    h.host.client.start = async () => {
      throw new BrowserError("browser_capacity", "full");
    };
    await h.runtime.blockSealedHosts(PROJECT_ID, ["new.sealed.example.com"]);
    expect(h.host.running.has(USER_A)).toBe(false);
  });

  test("a host that does not answer is stopped whole; one that cannot be stopped fails the push", async () => {
    const h = harness();
    h.host.client.health = async () => {
      throw new BrowserError("browser_unavailable", "Browser host error 502");
    };
    await h.runtime.blockSealedHosts(PROJECT_ID, ["new.sealed.example.com"]);
    expect(h.hostStops).toEqual(["c"]);
    const stuck = harness({
      stopHost: (async () => {
        throw new BrowserError("browser_unavailable", "The browser host port could not be freed");
      }) as never,
    });
    stuck.host.client.health = h.host.client.health;
    await expect(stuck.runtime.blockSealedHosts(PROJECT_ID, ["new.sealed.example.com"])).rejects.toThrow(
      "could not be freed",
    );
  });

  test("a running browser whose rules no longer match the project's is restarted on its next use", async () => {
    let sealed = ["api.sealed.example.com"];
    const h = harness({ sealedHosts: async () => sealed });
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    sealed = ["api.sealed.example.com", "other.sealed.example.com"];
    h.advance(60_000);
    await h.runtime.service.agentOp({ projectId: PROJECT_ID, userId: USER_A, op: "tabs", args: {} });
    expect(h.host.calls.filter((call) => call.startsWith("stop") || call.startsWith("start"))).toEqual([
      `start:${USER_A}`,
      `stop:${USER_A}`,
      `start:${USER_A}`,
    ]);
    expect(h.host.running.get(USER_A)?.rules).toContain("MAP other.sealed.example.com ~NOTFOUND");
    expect(h.host.running.get(USER_A)?.tabs).toHaveLength(1);
  });

  test("stopping a person's browser saves it first, under the host lock", async () => {
    const h = harness();
    await h.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    h.store.states.clear();
    h.locks.length = 0;
    await h.runtime.service.stopUserBrowser({ projectId: PROJECT_ID, userId: USER_A });
    expect(h.store.states.has(`${PROJECT_ID}:${USER_A}`)).toBe(true);
    expect(h.host.running.has(USER_A)).toBe(false);
    expect(h.locks).toEqual([PROJECT_ID]);
    expect(h.hostStops).toEqual([]);
  });

  test("a person's browser that cannot be confirmed stopped takes the whole host down", async () => {
    const unanswered = harness();
    await unanswered.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    unanswered.host.client.health = async () => {
      throw new BrowserError("browser_timeout", "slow");
    };
    await unanswered.runtime.service.stopUserBrowser({ projectId: PROJECT_ID, userId: USER_A });
    expect(unanswered.hostStops).toEqual(["c"]);

    const refusing = harness();
    await refusing.runtime.service.openTab({ projectId: PROJECT_ID, userId: USER_A, url: "https://a.example.com/" });
    refusing.host.client.stop = async () => {
      throw new BrowserError("browser_timeout", "slow");
    };
    await refusing.runtime.service.stopUserBrowser({ projectId: PROJECT_ID, userId: USER_A });
    expect(refusing.hostStops).toEqual(["c"]);

    // Everyone else's browser on the host is saved before the host goes down with it.
    const shared = harness();
    for (const user of [USER_A, USER_B]) {
      await shared.runtime.service.openTab({ projectId: PROJECT_ID, userId: user, url: "https://a.example.com/" });
    }
    shared.host.client.stop = async () => {
      throw new BrowserError("browser_timeout", "slow");
    };
    shared.store.states.clear();
    await shared.runtime.service.stopUserBrowser({ projectId: PROJECT_ID, userId: USER_A });
    expect(shared.hostStops).toEqual(["c"]);
    expect([...shared.store.states.keys()].sort()).toEqual(
      [`${PROJECT_ID}:${USER_A}`, `${PROJECT_ID}:${USER_B}`].sort(),
    );

    const stuck = harness({
      stopHost: (async () => {
        throw new BrowserError("browser_unavailable", "The browser host port could not be freed");
      }) as never,
    });
    stuck.host.client.health = unanswered.host.client.health;
    await expect(stuck.runtime.service.stopUserBrowser({ projectId: PROJECT_ID, userId: USER_A })).rejects.toThrow();
  });

  test("a person with no running browser, or a project with no running VM, has nothing to stop", async () => {
    const h = harness();
    await h.runtime.service.stopUserBrowser({ projectId: PROJECT_ID, userId: USER_A });
    const asleep = harness({ getRunningVm: async () => null });
    await asleep.runtime.service.stopUserBrowser({ projectId: PROJECT_ID, userId: USER_A });
    expect([...h.hostStops, ...asleep.hostStops]).toEqual([]);
    expect(h.host.calls.filter((call) => call.startsWith("stop"))).toEqual([]);
  });
});

describe("stream navigations", () => {
  test("only http(s) pages go into history", () => {
    const h = harness();
    h.runtime.recordNavigation(PROJECT_ID, USER_A, "https://example.com/a", "A");
    h.runtime.recordNavigation(PROJECT_ID, USER_A, "about:blank", "");
    h.runtime.recordNavigation(PROJECT_ID, USER_A, "chrome-error://chromewebdata/", "");
    expect(h.store.visits.map((v) => v.url)).toEqual(["https://example.com/a"]);
  });
});

describe("save login site", () => {
  test("the worker names the tab's registrable site, subdomains included", async () => {
    const h = harness();
    h.store.states.set(`${PROJECT_ID}:${USER_A}`, {
      cookies: [],
      local_storage: [],
      tabs: [{ tab_id: TAB_1, url: "https://app.shop.example.co.uk/cart", title: "Cart" }],
    });
    await h.runtime.service.session({ projectId: PROJECT_ID, userId: USER_A, start: true });
    const captured = await h.runtime.service.captureSiteCookies({
      projectId: PROJECT_ID,
      userId: USER_A,
      tabId: TAB_1,
    });
    expect(captured.site).toBe("example.co.uk");
    expect(h.host.calls).toContain(`cookies:${USER_A}:example.co.uk`);
  });

  test("siteOfUrl reads only web pages with an ownable host", () => {
    expect(siteOfUrl("https://www.example.com/a")).toBe("example.com");
    expect(siteOfUrl("http://the-internet.herokuapp.com/")).toBe("the-internet.herokuapp.com");
    expect(siteOfUrl("about:blank")).toBeNull();
    expect(siteOfUrl("https://localhost:3000/")).toBeNull();
    expect(siteOfUrl("not a url")).toBeNull();
  });
});

describe("page-opened tabs", () => {
  test("a popup the stream reports tells the owner's devices their tab list changed", async () => {
    const h = harness();
    h.runtime.noteNewTab(PROJECT_ID, USER_A);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.events.map((e) => e.event.type)).toEqual(["browser_tabs_changed"]);
  });
});
