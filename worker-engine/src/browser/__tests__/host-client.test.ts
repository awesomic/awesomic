import { describe, expect, test } from "bun:test";
import { createBrowserHostClient } from "../host-client.ts";
import { BROWSER_ERROR_MESSAGES, BrowserError } from "../service-contract.ts";
import { verifyBrowserTicket } from "../ticket-format.ts";
import { browserTicketMinter } from "../tickets.ts";
import { PROJECT_ID, TAB_1, tab, USER_A } from "./browser-fakes.ts";

const KEY = new Uint8Array(32).fill(3);

function clientWith(respond: (url: URL, init: RequestInit) => Response) {
  const seen: Array<{ url: URL; init: RequestInit }> = [];
  const client = createBrowserHostClient({
    baseUrl: "https://host-sub.vercel.run/",
    tickets: browserTicketMinter({ key: KEY, projectId: PROJECT_ID }),
    fetch: async (raw, init) => {
      const url = new URL(raw);
      seen.push({ url, init });
      return respond(url, init);
    },
  });
  return { client, seen };
}

function ticketOf(init: RequestInit): string {
  return String((init.headers as Record<string, string>).Authorization).replace(/^Bearer /, "");
}

describe("browser host client", () => {
  test("every call carries a ticket bound to its op, user and tab", async () => {
    const { client, seen } = clientWith((url) =>
      url.pathname.endsWith("/navigate") ? Response.json({ tab: tab() }) : new Response(null, { status: 204 }),
    );
    await client.navigate(USER_A, TAB_1, { url: "https://example.com/" });
    await client.closeTab(USER_A, TAB_1);
    const [navigate, close] = seen;
    expect(navigate?.url.pathname).toBe(`/users/${USER_A}/tabs/${TAB_1}/navigate`);
    expect(JSON.parse(String(navigate?.init.body))).toEqual({ url: "https://example.com/" });
    const expected = { op: "tabs", userId: USER_A, projectId: PROJECT_ID, tabId: TAB_1 } as const;
    expect(verifyBrowserTicket(KEY, ticketOf(navigate?.init ?? {}), expected, Date.now())).not.toBeNull();
    expect(close?.init.method).toBe("DELETE");
    expect(verifyBrowserTicket(KEY, ticketOf(close?.init ?? {}), expected, Date.now())).not.toBeNull();
    expect(ticketOf(navigate?.init ?? {})).not.toBe(ticketOf(close?.init ?? {}));
  });

  test("a shared login is pushed to /shared-logins with a start ticket", async () => {
    const { client, seen } = clientWith(() => Response.json({ ok: true }));
    await client.addSharedLogins(USER_A, [{ site: "example.com", cookies: [], shared: true }]);
    expect(seen[0]?.url.pathname).toBe(`/users/${USER_A}/shared-logins`);
    expect(JSON.parse(String(seen[0]?.init.body))).toEqual({
      shared_logins: [{ site: "example.com", cookies: [], shared: true }],
    });
    const expected = { op: "start", userId: USER_A, projectId: PROJECT_ID } as const;
    expect(verifyBrowserTicket(KEY, ticketOf(seen[0]?.init ?? {}), expected, Date.now())).not.toBeNull();
  });

  test("health uses a user-less ticket", async () => {
    const { client, seen } = clientWith(() => Response.json({ host_session_id: "s", users: [] }));
    await client.health();
    const expected = { op: "health", userId: null, projectId: PROJECT_ID } as const;
    expect(verifyBrowserTicket(KEY, ticketOf(seen[0]?.init ?? {}), expected, Date.now())).not.toBeNull();
  });

  test("host failures become typed errors; unknown codes are browser_unavailable", async () => {
    const statuses: Array<[number, unknown, string]> = [
      [409, { code: "browser_user_in_control", message: "The person has control" }, "browser_user_in_control"],
      [401, {}, "browser_unauthorized"],
      [500, { code: "made_up" }, "browser_unavailable"],
    ];
    for (const [status, body, code] of statuses) {
      const { client } = clientWith(() => Response.json(body, { status }));
      const error = await client.agent(USER_A, { op: "click", args: { ref: "e1" } }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BrowserError);
      expect((error as BrowserError).code).toBe(code as BrowserError["code"]);
    }
  });

  test("a host's code passes through unchanged with plain words, never the host's own message", async () => {
    const cases: Array<[number, unknown, BrowserError["code"]]> = [
      [403, { code: "browser_address_blocked", message: "resolver rule MAP x ~NOTFOUND" }, "browser_address_blocked"],
      [500, { code: "browser_unavailable", message: "chrome exited with 139" }, "browser_unavailable"],
      [502, null, "browser_unavailable"],
      [401, { message: "ticket signature mismatch" }, "browser_unauthorized"],
    ];
    for (const [status, body, code] of cases) {
      const { client } = clientWith(() =>
        body === null ? new Response("<html>bad gateway</html>", { status }) : Response.json(body, { status }),
      );
      const error = (await client
        .agent(USER_A, { op: "open", args: { url: "https://x/" } })
        .catch((e: unknown) => e)) as BrowserError | undefined;
      expect(error?.code).toBe(code);
      expect(error?.message).toBe(BROWSER_ERROR_MESSAGES[code]);
      expect(error?.message).not.toMatch(/host|ticket|chrome|resolver|\d{3}/i);
      expect(error?.details.status).toBe(status);
    }
  });

  test("an unreachable host is browser_unavailable", async () => {
    const client = createBrowserHostClient({
      baseUrl: "https://host-sub.vercel.run/",
      tickets: browserTicketMinter({ key: KEY, projectId: PROJECT_ID }),
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(client.listTabs(USER_A)).rejects.toMatchObject({ code: "browser_unavailable" });
  });

  test("the stream is a wss URL to /stream with a one-time stream ticket as its protocol", () => {
    const { client } = clientWith(() => new Response(null));
    const stream = client.stream(USER_A, TAB_1);
    expect(stream.url).toBe(`wss://host-sub.vercel.run/stream?tab=${TAB_1}`);
    const expected = { op: "stream", userId: USER_A, projectId: PROJECT_ID, tabId: TAB_1 } as const;
    expect(verifyBrowserTicket(KEY, stream.protocol, expected, Date.now())).not.toBeNull();
    expect(stream.url).not.toContain(stream.protocol);
  });
});
