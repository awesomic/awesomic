import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { matchRouteEntries } from "@/api/route-registry.ts";
import { createFakeBrowserStore, PROJECT_ID, TAB_1, tab, USER_A, USER_B } from "@/browser/__tests__/browser-fakes.ts";
import { BROWSER_ERROR_MESSAGES, BrowserError, type BrowserService } from "@/browser/service-contract.ts";
import { BROWSER_SITE_ALREADY_SHARED_CODE, BrowserSiteAlreadySharedError } from "@/browser-store/logins.ts";
import type { PgPool } from "@/db/pool.ts";
import { BROWSER_ERROR_CODES } from "@/shared/browser-contract.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import {
  BROWSER_NO_LOGIN_TO_SAVE_CODE,
  BROWSER_SHARED_LOGIN_IN_USE_CODE,
  BROWSER_SITE_UNCLEAR_MESSAGE,
  buildBrowserRouteEntries,
  createBrowserRouteHandlers,
} from "../browser.ts";

const TEAM = "66666666-6666-4666-8666-666666666666";
const OTHER_TEAM = "77777777-7777-4777-8777-777777777777";

function ctx(userId: string, teamId = TEAM): AuthContext {
  return {
    userId,
    email: "",
    name: "",
    userRole: "user",
    sessionToken: "t",
    teamId,
    teamName: null,
    teamRole: "member",
  };
}

/** Project owned by USER_A in TEAM; USER_B is a viewer collaborator; anyone else is outside the team. */
function fakePool(): PgPool {
  return {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("FROM projects")) {
        return {
          rows: [
            {
              id: PROJECT_ID,
              team_id: TEAM,
              status: "active",
              visibility: "team",
              default_access: "edit",
              created_by: USER_A,
            },
          ],
        };
      }
      if (sql.includes("FROM project_collaborators")) return { rows: params[1] === USER_B ? [{ role: "viewer" }] : [] };
      if (sql.includes("has_project_team_membership"))
        return { rows: [{ has_project_team_membership: false, has_task_as_creator: false }] };
      return { rows: [] };
    },
  } as unknown as PgPool;
}

function fakeService() {
  const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
  const record = (method: string) => async (input: Record<string, unknown>) => {
    calls.push({ method, input });
    if (input.tabId && input.tabId !== TAB_1) throw new BrowserError("browser_tab_not_found", "This tab was closed");
    if (method === "session") return { state: "ready", tabs: [tab()] };
    if (method === "captureSiteCookies") {
      return {
        site: "example.com",
        cookies: [{ name: "sid", value: "v", domain: "example.com", path: "/", httpOnly: true, secure: true }],
      };
    }
    if (method === "closeTab") return undefined;
    return tab();
  };
  const service = {
    session: record("session"),
    openTab: record("openTab"),
    closeTab: record("closeTab"),
    navigate: record("navigate"),
    captureSiteCookies: record("captureSiteCookies"),
    pushSharedLogin: record("pushSharedLogin"),
  } as unknown as BrowserService;
  return { service, calls };
}

const url = (path: string) => `http://worker.test/projects/${PROJECT_ID}/browser${path}`;
const json = (method: string, path: string, body?: unknown) =>
  new Request(url(path), {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
  });

function setup() {
  const store = createFakeBrowserStore();
  const { service, calls } = fakeService();
  const handlers = createBrowserRouteHandlers(fakePool(), service, store.store);
  return { store, calls, handlers };
}

describe("browser REST routes", () => {
  test("session start and poll always act for the signed-in person", async () => {
    const { handlers, calls } = setup();
    const started = await handlers.startSession(json("POST", "/session"), ctx(USER_A));
    expect(started.status).toBe(200);
    expect((await started.json()).state).toBe("ready");
    await handlers.pollSession(json("GET", "/session"), ctx(USER_B));
    expect(calls.map((c) => c.input)).toEqual([
      { projectId: PROJECT_ID, userId: USER_A, start: true },
      { projectId: PROJECT_ID, userId: USER_B, start: false },
    ]);
  });

  test("someone without access to the project gets 404 and the service is never called", async () => {
    const { handlers, calls } = setup();
    const outsider = "88888888-8888-4888-8888-888888888888";
    await expect(handlers.startSession(json("POST", "/session"), ctx(outsider, OTHER_TEAM))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(calls).toEqual([]);
  });

  test("another person's tab is 404, and a malformed tab id never reaches the service", async () => {
    const { handlers, calls } = setup();
    const other = "99999999-9999-4999-8999-999999999999";
    const res = await handlers.closeTab(json("DELETE", `/tabs/${other}`), ctx(USER_B));
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("browser_tab_not_found");
    await expect(handlers.closeTab(json("DELETE", "/tabs/not-a-tab"), ctx(USER_A))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(calls.map((c) => c.input.userId)).toEqual([USER_B]);
  });

  test("opening and navigating validate the body shape", async () => {
    const { handlers, calls } = setup();
    expect((await handlers.openTab(json("POST", "/tabs", { url: "https://github.com/" }), ctx(USER_A))).status).toBe(
      201,
    );
    await expect(handlers.openTab(json("POST", "/tabs", { url: 5 }), ctx(USER_A))).rejects.toBeInstanceOf(
      ValidationError,
    );
    await handlers.navigate(json("POST", `/tabs/${TAB_1}/navigate`, { action: "back" }), ctx(USER_A));
    await expect(
      handlers.navigate(json("POST", `/tabs/${TAB_1}/navigate`, { action: "devtools" }), ctx(USER_A)),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls.map((c) => c.input)).toEqual([
      { projectId: PROJECT_ID, userId: USER_A, url: "https://github.com/" },
      { projectId: PROJECT_ID, userId: USER_A, tabId: TAB_1, to: { action: "back" } },
    ]);
  });

  test("a browser error maps to its status and code", async () => {
    const store = createFakeBrowserStore();
    const service = {
      openTab: async () => {
        throw new BrowserError("browser_url_not_allowed", "Only http, https and about:blank pages can be opened");
      },
    } as unknown as BrowserService;
    const handlers = createBrowserRouteHandlers(fakePool(), service, store.store);
    const res = await handlers.openTab(json("POST", "/tabs", { url: "javascript:alert(1)" }), ctx(USER_A));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "BrowserError",
      code: "browser_url_not_allowed",
      message: "Only http and https addresses can be opened.",
      statusCode: 400,
    });
  });

  test("a person reads every code in plain words, never the internal message behind it", async () => {
    const internal = "Browser host error 500: The browser runtime is not bound to project VMs";
    for (const code of BROWSER_ERROR_CODES) {
      const service = {
        openTab: async () => {
          throw new BrowserError(code, internal);
        },
      } as unknown as BrowserService;
      const handlers = createBrowserRouteHandlers(fakePool(), service, createFakeBrowserStore().store);
      const body = (await (
        await handlers.openTab(json("POST", "/tabs", { url: "https://example.com/" }), ctx(USER_A))
      ).json()) as { code: string; message: string };
      expect(body.code).toBe(code);
      expect(body.message).toBe(BROWSER_ERROR_MESSAGES[code]);
      expect(body.message).not.toMatch(/host|runtime|VM|server|\d{3}/);
    }
  });
});

describe("save login", () => {
  test("saves the tab site's cookies as the signed-in person's login", async () => {
    const { handlers, store } = setup();
    const res = await handlers.saveLogin(json("POST", `/tabs/${TAB_1}/save-login`, { scope: "user" }), ctx(USER_A));
    expect(res.status).toBe(201);
    expect(store.logins).toHaveLength(1);
    expect(store.logins[0]).toMatchObject({
      site: "example.com",
      owner_user_id: USER_A,
      scope: "user",
      cookie_count: 1,
    });
    expect(JSON.stringify(await res.json())).not.toContain('"value"');
  });

  test("a viewer cannot share a login with the project", async () => {
    const { handlers, store } = setup();
    const res = await handlers.saveLogin(json("POST", `/tabs/${TAB_1}/save-login`, { scope: "project" }), ctx(USER_B));
    expect(res.status).toBe(403);
    expect(store.logins).toEqual([]);
  });

  test("refuses while the person is signed in with another member's shared login for that site", async () => {
    const { handlers, store } = setup();
    store.sharedOwners.set(`${PROJECT_ID}:example.com`, { owner_user_id: USER_A, owner_name: "Ada" });
    const res = await handlers.saveLogin(json("POST", `/tabs/${TAB_1}/save-login`, { scope: "user" }), ctx(USER_B));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "BrowserError",
      code: BROWSER_SHARED_LOGIN_IN_USE_CODE,
      message:
        "You're signed in with Ada's shared login, so only Ada can save it. Sign out of the site in this tab to save your own.",
      statusCode: 409,
    });
    expect(store.logins).toEqual([]);
  });

  test("an editor's project-scope save signs the other members' running browsers in at once", async () => {
    const { handlers, store, calls } = setup();
    const res = await handlers.saveLogin(json("POST", `/tabs/${TAB_1}/save-login`, { scope: "project" }), ctx(USER_A));
    expect(res.status).toBe(201);
    expect(store.logins[0]).toMatchObject({ scope: "project", site: "example.com" });
    const push = calls.find((call) => call.method === "pushSharedLogin");
    expect(push?.input).toMatchObject({
      projectId: PROJECT_ID,
      ownerUserId: USER_A,
      login: { site: "example.com", shared: true, cookies: [{ name: "sid" }] },
    });
    await handlers.saveLogin(json("POST", `/tabs/${TAB_1}/save-login`, { scope: "user" }), ctx(USER_A));
    expect(calls.filter((call) => call.method === "pushSharedLogin")).toHaveLength(1);
  });

  test("a share that loses a race to another member's share of the site answers 409 and signs no one in", async () => {
    const { handlers, store, calls } = setup();
    store.store.saveLogin = async () => {
      throw new BrowserSiteAlreadySharedError("Ada", "example.com");
    };
    const res = await handlers.saveLogin(json("POST", `/tabs/${TAB_1}/save-login`, { scope: "project" }), ctx(USER_A));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "BrowserError",
      code: BROWSER_SITE_ALREADY_SHARED_CODE,
      message:
        "Ada already shares a login for example.com with this project. Ask them to stop sharing it first, or keep yours for Just me.",
      statusCode: 409,
    });
    expect(calls.filter((call) => call.method === "pushSharedLogin")).toEqual([]);
  });

  test("a site the suffix list cannot tell is neither saved nor shared", async () => {
    const store = createFakeBrowserStore();
    const service = {
      captureSiteCookies: async () => ({
        site: "co.xx",
        cookies: [{ name: "sid", value: "v", domain: ".bbc.co.xx", path: "/", httpOnly: true, secure: true }],
      }),
    } as unknown as BrowserService;
    const handlers = createBrowserRouteHandlers(fakePool(), service, store.store);
    const res = await handlers.saveLogin(json("POST", `/tabs/${TAB_1}/save-login`, { scope: "user" }), ctx(USER_A));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      code: "browser_site_unclear",
      message: BROWSER_SITE_UNCLEAR_MESSAGE,
    });
    expect(store.logins).toEqual([]);
  });

  test("a site with no cookies has nothing to save", async () => {
    const store = createFakeBrowserStore();
    const service = {
      captureSiteCookies: async () => ({ site: "example.com", cookies: [] }),
    } as unknown as BrowserService;
    const handlers = createBrowserRouteHandlers(fakePool(), service, store.store);
    const res = await handlers.saveLogin(json("POST", `/tabs/${TAB_1}/save-login`, { scope: "user" }), ctx(USER_A));
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe(BROWSER_NO_LOGIN_TO_SAVE_CODE);
  });
});

describe("history", () => {
  test("search and clear only ever touch the signed-in person's history", async () => {
    const { handlers, store } = setup();
    await store.store.recordVisit(PROJECT_ID, USER_A, "https://a.example.com/", "A");
    await store.store.recordVisit(PROJECT_ID, USER_B, "https://b.example.com/", "B");
    const res = await handlers.searchHistory(json("GET", "/history?q=example&limit=500"), ctx(USER_B));
    expect((await res.json()).entries.map((item: { url: string }) => item.url)).toEqual(["https://b.example.com/"]);
    expect((await handlers.clearHistory(json("DELETE", "/history"), ctx(USER_B))).status).toBe(204);
    expect(store.visits.map((visit) => visit.userId)).toEqual([USER_A]);
  });
});

describe("route entries", () => {
  test("every browser route is mounted behind auth at its exact path", () => {
    const store = createFakeBrowserStore();
    const entries = buildBrowserRouteEntries(fakePool(), fakeService().service, store.store);
    expect(entries.every((entry) => entry.access === "auth")).toBe(true);
    const match = (method: string, path: string) =>
      matchRouteEntries(entries, { method, pathname: `/projects/${PROJECT_ID}/browser${path}` })?.entry.id ?? null;
    expect(match("POST", "/session")).toBe("projects.browser.session.start");
    expect(match("GET", "/session")).toBe("projects.browser.session.get");
    expect(match("POST", "/tabs")).toBe("projects.browser.tabs.create");
    expect(match("DELETE", `/tabs/${TAB_1}`)).toBe("projects.browser.tabs.delete");
    expect(match("POST", `/tabs/${TAB_1}/navigate`)).toBe("projects.browser.tabs.navigate");
    expect(match("POST", `/tabs/${TAB_1}/save-login`)).toBe("projects.browser.tabs.save-login");
    expect(match("GET", "/history")).toBe("projects.browser.history.search");
    expect(match("DELETE", "/history")).toBe("projects.browser.history.clear");
    expect(match("DELETE", "/tabs/not-a-uuid")).toBeNull();
  });
});
