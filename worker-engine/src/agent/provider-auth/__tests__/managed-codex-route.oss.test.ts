import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import {
  codexRouteOnWire,
  isManagedCodexRoute,
  loadUserCodexRoute,
  resolveManagedCodexRoute,
} from "../managed-codex-route.ts";

const author = "10000000-0000-4000-8000-000000000001";
const turn = {
  sessionId: "20000000-0000-4000-8000-000000000002",
  taskId: "30000000-0000-4000-8000-000000000003",
  messageId: "40000000-0000-4000-8000-000000000004",
  provider: "codex",
};

function fakePool(options: { session?: boolean; userExists?: boolean }) {
  return {
    async query(sql: string) {
      if (sql.startsWith("SELECT provider_options"))
        return { rows: options.session === false ? [] : [{ provider_options: {}, provider_session_id: null }] };
      if (sql.includes("FROM agent_messages"))
        return {
          rows: [
            {
              id: turn.messageId,
              session_id: turn.sessionId,
              task_id: turn.taskId,
              role: "user",
              message_type: "message",
              content: { type: "message", role: "user", author: { id: author } },
            },
          ],
        };
      if (sql.includes("AS group_codex_route"))
        return {
          rows: options.userExists === false ? [] : [{ codex_route: "another-route", group_codex_route: null }],
        };
      throw new Error(`Unexpected query: ${sql}`);
    },
  } as unknown as PgPool;
}

describe("open-source edition: every Codex turn is on the standard route", () => {
  test("no stored value is the managed route, and the groups API answers standard", () => {
    for (const value of ["standard", "another-route", null, undefined]) expect(isManagedCodexRoute(value)).toBe(false);
    expect(codexRouteOnWire("another-route")).toBe("standard");
  });

  test("the turn's root author stays the actor; a deleted author leaves none", async () => {
    expect(await resolveManagedCodexRoute(fakePool({}), turn)).toEqual({
      snapshot: { route: "standard", messageId: turn.messageId, actorUserId: author },
      resetProviderContinuity: false,
    });
    const deleted = await resolveManagedCodexRoute(fakePool({ userExists: false }), turn);
    expect(deleted.snapshot.actorUserId).toBeNull();
    expect(await loadUserCodexRoute(fakePool({}), author, null)).toBe("standard");
    expect(await loadUserCodexRoute(fakePool({ userExists: false }), author, null)).toBeNull();
  });

  test("a missing session fails as in the full edition", async () => {
    await expect(resolveManagedCodexRoute(fakePool({ session: false }), turn)).rejects.toThrow(
      "Managed Codex route session is unavailable",
    );
  });
});
