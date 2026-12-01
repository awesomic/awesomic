// Public-only: social login through the Marketplace is not in the open-source edition. The real core
// caller (`createAuthHandlers` in auth.ts) still hands out the three social handlers, and each one
// answers 404 not-installed instead of starting a broker sign-in.
import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { OSS_EDITION_HEADER, OSS_EDITION_NOT_INSTALLED } from "@/ee/not-installed.ts";
import { createAuthHandlers } from "../auth.ts";

const pool = {
  query: () => {
    throw new Error("social login must not touch the database");
  },
} as unknown as PgPool;

describe("social login in the open-source edition", () => {
  for (const [name, path] of [
    ["handleSocialStart", "/api/auth/social/google/start?return_to=%2F"],
    ["handleSocialCallback", "/api/auth/social/google/callback?code=x&state=y"],
    ["handleSocialStatus", "/api/auth/social/marketplace/status"],
  ] as const) {
    test(`${name} answers 404 not-installed`, async () => {
      const handlers = createAuthHandlers(pool, undefined, { internalAdmissionMode: "public" });
      const response = await handlers[name](new Request(`https://studio.example.test${path}`));
      expect(response.status).toBe(404);
      expect(response.headers.get(OSS_EDITION_HEADER)).toBe(OSS_EDITION_NOT_INSTALLED);
    });
  }
});
