import { describe, expect, test } from "bun:test";
import type { BrowserCookie, BrowserLoginForStart, BrowserState } from "@/browser/service-contract.ts";
import { HostError } from "../errors.ts";
import {
  type HostCookie,
  type HostLogin,
  type HostState,
  parseLogins,
  parseResolverRules,
  parseSite,
  parseStartBody,
} from "../wire.ts";

// The host's wire types and the worker's service types must stay interchangeable.
const asWorkerState = (state: HostState): BrowserState => state;
const asHostState = (state: BrowserState): HostState => state;
const asWorkerCookie = (cookie: HostCookie): BrowserCookie => cookie;
const asHostLogin = (login: BrowserLoginForStart): HostLogin => login;
void [asWorkerState, asHostState, asWorkerCookie, asHostLogin];

function code(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof HostError ? error.code : "other";
  }
}

describe("start body", () => {
  test("defaults and a full body parse", () => {
    expect(parseStartBody({})).toEqual({
      state: null,
      shared_logins: [],
      locale: "en-US",
      timezone: "UTC",
      resolver_rules: [],
      viewport: { width: 1280, height: 800 },
    });
    const body = parseStartBody({
      state: {
        cookies: [
          { name: "a", value: "1", domain: "Example.com", path: "/", httpOnly: true, secure: true, sameSite: "Lax" },
        ],
        local_storage: [{ origin: "https://example.com", items: [["k", "v"]] }],
        tabs: [{ tab_id: "A1B2C3D4-E5F6-4789-8ABC-DEF012345678", url: "https://example.com", title: "Ex" }],
      },
      shared_logins: [{ site: "example.com", cookies: [] }],
      locale: "pt-BR",
      timezone: "America/Sao_Paulo",
      resolver_rules: ["MAP sealed.example ~NOTFOUND", "MAP *.studio.example ~NOTFOUND"],
      viewport: { width: 390, height: 844 },
    });
    expect(body.state?.cookies[0]?.domain).toBe("example.com");
    expect(body.state?.tabs[0]?.tab_id).toBe("a1b2c3d4-e5f6-4789-8abc-def012345678");
    expect(body.resolver_rules).toEqual(["MAP sealed.example ~NOTFOUND", "MAP *.studio.example ~NOTFOUND"]);
    expect(body.shared_logins).toEqual([{ site: "example.com", cookies: [], shared: true }]);
  });

  test("a login is another member's shared one unless it says shared: false", () => {
    expect(
      parseLogins([
        { site: "a.com", cookies: [], shared: false },
        { site: "b.com", cookies: [], shared: true },
      ]).map((login) => login.shared),
    ).toEqual([false, true]);
  });

  test("resolver rules admit only MAP <host> ~NOTFOUND", () => {
    expect(code(() => parseResolverRules(["MAP x.com 127.0.0.1"]))).toBe("browser_op_not_allowed");
    expect(code(() => parseResolverRules(["MAP x.com ~NOTFOUND,MAP y.com ~NOTFOUND"]))).toBe("browser_op_not_allowed");
    expect(code(() => parseResolverRules(["MAP x.com ~NOTFOUND --no-sandbox"]))).toBe("browser_op_not_allowed");
    expect(code(() => parseResolverRules("MAP x.com ~NOTFOUND"))).toBe("browser_op_not_allowed");
  });

  test("locale, timezone, viewport and origins are validated", () => {
    expect(code(() => parseStartBody({ locale: "en US" }))).toBe("browser_op_not_allowed");
    expect(code(() => parseStartBody({ timezone: "../etc/passwd" }))).toBe("browser_op_not_allowed");
    expect(code(() => parseStartBody({ viewport: { width: 10, height: 800 } }))).toBe("browser_op_not_allowed");
    expect(code(() => parseStartBody({ state: { local_storage: [{ origin: "javascript:1", items: [] }] } }))).toBe(
      "browser_op_not_allowed",
    );
    expect(code(() => parseStartBody({ state: { tabs: [{ tab_id: "x", url: "" }] } }))).toBe("browser_op_not_allowed");
  });

  test("an oversized localStorage item is dropped, not fatal; a non-string one still fails", () => {
    const body = parseStartBody({
      state: {
        local_storage: [
          {
            origin: "https://en.wikipedia.org",
            items: [
              ["small", "v"],
              ["moduleStore", "x".repeat(1_000_001)],
            ],
          },
        ],
      },
    });
    expect(body.state?.local_storage).toEqual([{ origin: "https://en.wikipedia.org", items: [["small", "v"]] }]);
    expect(
      code(() => parseStartBody({ state: { local_storage: [{ origin: "https://a.test", items: [["k", 1]] }] } })),
    ).toBe("browser_op_not_allowed");
  });

  test("cookies are bounded and shaped", () => {
    const big = "x".repeat(4_097);
    expect(
      code(() => parseStartBody({ state: { cookies: [{ name: "a", value: big, domain: "a.com", path: "/" }] } })),
    ).toBe("browser_op_not_allowed");
    expect(
      code(() => parseStartBody({ state: { cookies: [{ name: "a", value: "1", domain: "a.com", path: "rel" }] } })),
    ).toBe("browser_op_not_allowed");
  });

  test("sites are registrable-domain shaped", () => {
    expect(parseSite("Example.co.uk")).toBe("example.co.uk");
    expect(code(() => parseSite("localhost"))).toBe("browser_op_not_allowed");
    expect(code(() => parseSite("a b.com"))).toBe("browser_op_not_allowed");
  });
});
