import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  BROWSER_TICKET_MAX_TTL_S,
  BrowserTicketReplayGuard,
  encodeBrowserTicket,
  verifyBrowserTicket,
} from "../ticket-format.ts";
import { deriveBrowserHostKey } from "../tickets.ts";
import { PROJECT_ID, TAB_1, USER_A, USER_B } from "./browser-fakes.ts";

const KEY = new Uint8Array(32).fill(7);
const NOW = 1_800_000_000_000;

describe("browser ticket format", () => {
  test("is base64url JSON claims plus a 43-char HMAC-SHA256 over the labelled claims", () => {
    const ticket = encodeBrowserTicket(KEY, { op: "stream", userId: USER_A, projectId: PROJECT_ID, tabId: TAB_1 }, NOW);
    const [body = "", sig = ""] = ticket.split(".");
    expect(sig).toHaveLength(43);
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    expect(claims).toMatchObject({
      aud: "browser-host",
      op: "stream",
      user_id: USER_A,
      project_id: PROJECT_ID,
      tab_id: TAB_1,
      exp: NOW / 1000 + BROWSER_TICKET_MAX_TTL_S,
    });
    expect(claims.jti).toMatch(/^[0-9a-f-]{36}$/);
    const expected = createHmac("sha256", KEY).update(`browser-ticket-v1.${body}`).digest("base64url");
    expect(sig).toBe(expected);
  });

  test("verifies only for the exact op, user, project and tab, before expiry", () => {
    const expect_ = { op: "stream", userId: USER_A, projectId: PROJECT_ID, tabId: TAB_1 } as const;
    const ticket = encodeBrowserTicket(KEY, expect_, NOW);
    expect(verifyBrowserTicket(KEY, ticket, expect_, NOW)?.user_id).toBe(USER_A);
    expect(verifyBrowserTicket(KEY, ticket, { ...expect_, op: "agent" }, NOW)).toBeNull();
    expect(verifyBrowserTicket(KEY, ticket, { ...expect_, userId: USER_B }, NOW)).toBeNull();
    expect(verifyBrowserTicket(KEY, ticket, { ...expect_, tabId: undefined }, NOW)).toBeNull();
    expect(verifyBrowserTicket(KEY, ticket, { ...expect_, projectId: USER_B }, NOW)).toBeNull();
    expect(verifyBrowserTicket(KEY, ticket, expect_, NOW + 60_000)).toBeNull();
    expect(verifyBrowserTicket(new Uint8Array(32).fill(8), ticket, expect_, NOW)).toBeNull();
  });

  test("rejects a tampered body and a ticket that claims to live longer than 60 s", () => {
    const input = { op: "agent", userId: USER_A, projectId: PROJECT_ID } as const;
    const ticket = encodeBrowserTicket(KEY, input, NOW);
    const [, sig] = ticket.split(".");
    const forged = Buffer.from(
      JSON.stringify({
        aud: "browser-host",
        op: "agent",
        user_id: USER_B,
        project_id: PROJECT_ID,
        exp: NOW / 1000 + 30,
        jti: crypto.randomUUID(),
      }),
    ).toString("base64url");
    expect(verifyBrowserTicket(KEY, `${forged}.${sig}`, { ...input, userId: USER_B }, NOW)).toBeNull();
    // Signed correctly but with a far expiry: refused.
    const longBody = Buffer.from(
      JSON.stringify({
        aud: "browser-host",
        op: "agent",
        user_id: USER_A,
        project_id: PROJECT_ID,
        exp: NOW / 1000 + 3600,
        jti: crypto.randomUUID(),
      }),
    ).toString("base64url");
    const longSig = createHmac("sha256", KEY).update(`browser-ticket-v1.${longBody}`).digest("base64url");
    expect(verifyBrowserTicket(KEY, `${longBody}.${longSig}`, input, NOW)).toBeNull();
    expect(() => encodeBrowserTicket(KEY, input, NOW, 61)).toThrow();
  });

  test("health tickets carry no user; every other op needs one", () => {
    const health = encodeBrowserTicket(KEY, { op: "health", userId: null, projectId: PROJECT_ID }, NOW);
    expect(verifyBrowserTicket(KEY, health, { op: "health", userId: null, projectId: PROJECT_ID }, NOW)).not.toBeNull();
    expect(() => encodeBrowserTicket(KEY, { op: "state", userId: null, projectId: PROJECT_ID }, NOW)).toThrow();
    expect(() => encodeBrowserTicket(KEY, { op: "health", userId: USER_A, projectId: PROJECT_ID }, NOW)).toThrow();
  });

  test("a stream ticket is accepted once", () => {
    const input = { op: "stream", userId: USER_A, projectId: PROJECT_ID, tabId: TAB_1 } as const;
    const claims = verifyBrowserTicket(KEY, encodeBrowserTicket(KEY, input, NOW), input, NOW);
    if (!claims) throw new Error("expected claims");
    const guard = new BrowserTicketReplayGuard();
    expect(guard.accept(claims, NOW)).toBe(true);
    expect(guard.accept(claims, NOW + 1000)).toBe(false);
  });
});

describe("browser host key", () => {
  test("is bound to the VM and the host start, from the worker's own key material", () => {
    const material = new Uint8Array(32).fill(1);
    const a = deriveBrowserHostKey("pvm-x", "session-1", material);
    expect(a).toEqual(deriveBrowserHostKey("pvm-x", "session-1", material));
    expect(a).not.toEqual(deriveBrowserHostKey("pvm-x", "session-2", material));
    expect(a).not.toEqual(deriveBrowserHostKey("pvm-y", "session-1", material));
    expect(a.byteLength).toBe(32);
  });

  test("never derives from the sandbox broker token secret", async () => {
    const source = await Bun.file(new URL("../tickets.ts", import.meta.url)).text();
    expect(source).not.toMatch(/sandbox\/proxy\/tokens|process\.env/);
    expect(source).toContain("getSomicSecretEncryptionKeyStartupMaterial");
  });
});
