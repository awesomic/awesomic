import { describe, expect, test } from "bun:test";
import type { ErrorEvent, EventHint } from "@sentry/bun";
import type { PgPool } from "@/db/pool.ts";
import { scrubSentryErrorEvent } from "@/monitoring/sentry.ts";
import { redactUrlSecretsInText } from "@/shared/redact-url-secrets.ts";
import { authenticateConnectBearer } from "./bearer.ts";
import { externalPrincipal, intersectScopes } from "./principal.ts";
import { scrubConnectTokens } from "./scrub.ts";
import { hashConnectToken, mintConnectToken, tokenLast4 } from "./tokens.ts";

const TOKEN_PREFIX = { key: "awsk_", access: "awat_", refresh: "awrt_", code: "awac_" } as const;

describe("connect trust root", () => {
  test("mints at least 256 random bits behind each disjoint prefix", () => {
    for (const kind of ["key", "access", "refresh", "code"] as const) {
      const first = mintConnectToken(kind);
      const second = mintConnectToken(kind);
      expect(first).toStartWith(TOKEN_PREFIX[kind]);
      expect(first).not.toBe(second);
      expect(Buffer.from(first.slice(TOKEN_PREFIX[kind].length), "base64url")).toHaveLength(32);
      expect(hashConnectToken(first)).toMatch(/^[0-9a-f]{64}$/);
      expect(tokenLast4(first)).toBe(first.slice(-4));
    }
  });

  test("forces every external principal to user", () => {
    const principal = externalPrincipal({
      grantId: "grant",
      kind: "personal_key",
      userId: "global-admin",
      teamId: null,
      scopes: new Set(["read", "chat"]),
      clientLabel: "Automation",
    });
    expect(principal.userRole).toBe("user");
  });

  test("intersects requested and approved scopes in canonical order", () => {
    expect(intersectScopes(["chat", "read"], ["read"])).toEqual(["read"]);
    expect(intersectScopes(["chat", "read"], ["chat", "read"])).toEqual(["read", "chat"]);
  });

  test("rejects a normal Studio session before querying the connect store", async () => {
    let queries = 0;
    const pool = {
      async query() {
        queries += 1;
        return { rows: [] };
      },
    } as unknown as PgPool;
    await expect(
      authenticateConnectBearer(
        pool,
        new Request("https://studio.example/mcp", { headers: { Authorization: "Bearer studio-session" } }),
        "https://studio.example/mcp",
      ),
    ).rejects.toThrow("Connect bearer required");
    expect(queries).toBe(0);
  });

  test("scrubs every connect credential form in direct, URL-text, and Sentry sinks", () => {
    const tokens = (["key", "access", "refresh", "code"] as const).map(mintConnectToken);
    const seeded = tokens.join(" ");
    expect(scrubConnectTokens(seeded)).not.toContain("aw");
    expect(redactUrlSecretsInText(`failed at https://studio.example/path ${seeded}`)).not.toContain(tokens[0]);
    const event = scrubSentryErrorEvent(
      {
        type: undefined,
        message: seeded,
        request: { headers: { "x-debug": seeded }, query_string: { note: seeded } },
        exception: { values: [{ value: seeded, type: "Error" }] },
      } as ErrorEvent,
      {} as EventHint,
    );
    expect(JSON.stringify(event)).not.toContain(tokens[1]);
    expect(JSON.stringify(event)).toContain("REDACTED_CONNECT_TOKEN");
  });
});
