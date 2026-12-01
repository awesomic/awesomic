import { describe, expect, mock, test } from "bun:test";
import { MEMORY_MUTATION_GRANT_HEADER } from "@/memory/memory-broker-contract.ts";
import { MemoryRevisionError } from "@/memory/memory-service.ts";
import { issueMemoryTurnCapability } from "@/memory/memory-turn-capability.ts";
import { RUNTIME_TOKEN_AUDIENCE_MEMORY } from "@/runtime/runtime-wire.ts";
import { issueSandboxToken, revokeSandboxToken } from "../tokens.ts";

const calls: Array<{ method: string; args: unknown[] }> = [];
const service = {
  list: mock(async (userId: string) => ({ items: [], revision: 0, userId })),
  saveExplicit: mock(async (...args: unknown[]) => ({ ok: "save", args })),
  updateExplicit: mock(async (...args: unknown[]) => {
    if (args[4] === 6) throw new MemoryRevisionError("memory_revision_conflict", 7);
    return { ok: "update", args };
  }),
  removeExplicit: mock(async (...args: unknown[]) => ({ ok: "delete", args })),
};

import { handleMemoryProxy } from "../memory.ts";

const USER = "00000000-0000-0000-0000-000000000001";
const SESSION = "00000000-0000-0000-0000-000000000002";
const MESSAGE = "00000000-0000-0000-0000-000000000003";
const OTHER = "00000000-0000-0000-0000-000000000004";
const SECRET = "memory-capability-test-secret-00000001";

function turnGrant(claims: Partial<{ sessionId: string; messageId: string; userId: string }> = {}) {
  return issueMemoryTurnCapability({ sessionId: SESSION, messageId: MESSAGE, userId: USER, ...claims }, SECRET);
}

function poolFor(scope = SESSION, message = MESSAGE) {
  return {
    query: mock(async (sql: string, args: unknown[] = []) => {
      calls.push({ method: sql, args });
      if (sql.includes("SELECT t.created_by AS user_id")) {
        return {
          rows: args[0] === scope && args[1] === message ? [{ user_id: USER, source_message_id: message }] : [],
        };
      }
      return { rows: [] };
    }),
  } as never;
}

function request(token: string, action: string, input: Record<string, unknown> = {}, grant?: string) {
  return new Request("https://studio.example/proxy/memory", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(grant ? { [MEMORY_MUTATION_GRANT_HEADER]: grant } : {}),
    },
    body: JSON.stringify({ action, input }),
  });
}

describe("Memory broker authority", () => {
  test("accepts bound sbx turn for list/save/update/delete and ignores caller identity", async () => {
    const token = issueSandboxToken("sandbox", SESSION, RUNTIME_TOKEN_AUDIENCE_MEMORY, MESSAGE);
    const pool = poolFor();
    for (const [action, input] of [
      ["list", {}],
      [
        "save",
        {
          category: "topics",
          content: "likes tea",
          consent: "explicit_current_user_request",
          user_id: OTHER,
          session_id: OTHER,
          message_id: OTHER,
        },
      ],
      [
        "update",
        {
          id: OTHER,
          category: "profile",
          expected_revision: 3,
          consent: "explicit_current_user_request",
          user_id: OTHER,
          session_id: OTHER,
          message_id: OTHER,
        },
      ],
      [
        "delete",
        {
          id: OTHER,
          expected_revision: 4,
          consent: "explicit_current_user_request",
          user_id: OTHER,
          session_id: OTHER,
          message_id: OTHER,
        },
      ],
    ] as const) {
      const grant = action === "list" ? undefined : turnGrant();
      const response = await handleMemoryProxy(request(token, action, input, grant), {
        pool,
        memoryCapabilitySecret: SECRET,
        memoryService: service as never,
      });
      expect(response.status).toBe(200);
    }
    expect(service.list).toHaveBeenCalledWith(USER);
    expect(service.saveExplicit.mock.calls[0]?.[0]).toBe(USER);
    expect(service.updateExplicit.mock.calls[0]?.[0]).toBe(USER);
    expect(service.removeExplicit.mock.calls[0]?.[0]).toBe(USER);
    const sessionSql = calls.find(({ method }) => method.includes("SELECT t.created_by AS user_id"))?.method ?? "";
    expect(sessionSql).toContain("m.content->>'type'='message'");
    expect(sessionSql).toContain("m.content->>'role'='user'");
  });

  test("records transfer provenance only for the exact active null-project transfer turn", async () => {
    const token = issueSandboxToken("sandbox", SESSION, RUNTIME_TOKEN_AUDIENCE_MEMORY, MESSAGE);
    const grant = turnGrant();
    const pool = {
      query: mock(async (sql: string) => {
        if (sql.includes("SELECT t.created_by AS user_id"))
          return { rows: [{ user_id: USER, source_message_id: MESSAGE }] };
        if (sql.includes("FROM memory_transfer_actions a")) {
          const exact =
            sql.includes("a.session_id=s.id") &&
            sql.includes("a.task_id=t.id") &&
            sql.includes("t.project_id IS NULL") &&
            sql.includes("JOIN memberships member");
          return exact ? { rows: [{ id: "action-a", team_id: "team-a", source_message_key: MESSAGE }] } : { rows: [] };
        }
        return { rows: [] };
      }),
    } as never;
    const before = service.saveExplicit.mock.calls.length;
    const response = await handleMemoryProxy(
      request(
        token,
        "save",
        { category: "topics", content: "likes tea", consent: "explicit_current_user_request" },
        grant,
      ),
      { pool, memoryCapabilitySecret: SECRET, memoryService: service as never },
    );
    expect(response.status).toBe(200);
    expect(service.saveExplicit.mock.calls[before]?.[4]).toEqual({
      actionId: "action-a",
      teamId: "team-a",
      sourceMessageId: MESSAGE,
      sourceMessageKey: MESSAGE,
    });
  });

  test("rejects missing or wrong consent before invoking mutation", async () => {
    const token = issueSandboxToken("sandbox", SESSION, RUNTIME_TOKEN_AUDIENCE_MEMORY, MESSAGE);
    for (const action of ["save", "update", "delete"] as const) {
      const grant = turnGrant();
      const response = await handleMemoryProxy(
        request(token, action, { id: OTHER, category: "topics", content: "x" }, grant),
        {
          pool: poolFor(),
          memoryCapabilitySecret: SECRET,
        },
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "memory_explicit_consent_required" });
    }
  });

  test("rejects every mutation without a grant and lists without one", async () => {
    const token = issueSandboxToken("sandbox", SESSION, RUNTIME_TOKEN_AUDIENCE_MEMORY, MESSAGE);
    const consent = { consent: "explicit_current_user_request" };
    const before = {
      save: service.saveExplicit.mock.calls.length,
      update: service.updateExplicit.mock.calls.length,
      delete: service.removeExplicit.mock.calls.length,
    };
    for (const [action, input] of [
      ["save", { ...consent, category: "topics", content: "x" }],
      ["update", { ...consent, id: OTHER, category: "topics", expected_revision: 1 }],
      ["delete", { ...consent, id: OTHER, expected_revision: 1 }],
    ] as const) {
      const response = await handleMemoryProxy(request(token, action, input), {
        pool: poolFor(),
        memoryCapabilitySecret: SECRET,
        memoryService: service as never,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "memory_mutation_grant_required" });
    }
    expect(service.saveExplicit.mock.calls.length).toBe(before.save);
    expect(service.updateExplicit.mock.calls.length).toBe(before.update);
    expect(service.removeExplicit.mock.calls.length).toBe(before.delete);

    const listed = await handleMemoryProxy(request(token, "list"), {
      pool: poolFor(),
      memoryCapabilitySecret: SECRET,
      memoryService: service as never,
    });
    expect(listed.status).toBe(200);
  });

  test("rejects an expired, cross-user, cross-session, or replayed-turn mutation grant", async () => {
    const token = issueSandboxToken("sandbox", SESSION, RUNTIME_TOKEN_AUDIENCE_MEMORY, MESSAGE);
    const mutation = { category: "topics", content: "x", consent: "explicit_current_user_request" };
    const grants = [
      issueMemoryTurnCapability({ sessionId: SESSION, messageId: MESSAGE, userId: USER }, SECRET, {
        now: 1,
        ttlMs: 1,
      }),
      turnGrant({ userId: OTHER }),
      turnGrant({ sessionId: OTHER }),
      turnGrant({ messageId: OTHER }),
    ];
    for (const grant of grants) {
      const response = await handleMemoryProxy(request(token, "save", mutation, grant), {
        pool: poolFor(),
        memoryCapabilitySecret: SECRET,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "memory_mutation_grant_required" });
    }
  });

  test("one turn grant reaches save, update, and delete for any Memory id", async () => {
    const token = issueSandboxToken("sandbox", SESSION, RUNTIME_TOKEN_AUDIENCE_MEMORY, MESSAGE);
    const grant = turnGrant();
    const consent = { consent: "explicit_current_user_request" };
    const before = {
      save: service.saveExplicit.mock.calls.length,
      update: service.updateExplicit.mock.calls.length,
      delete: service.removeExplicit.mock.calls.length,
    };
    for (const [action, input] of [
      ["save", { ...consent, category: "topics", content: "likes dark themes" }],
      ["update", { ...consent, id: OTHER, category: "topics", content: "x", expected_revision: 1 }],
      ["delete", { ...consent, id: USER, expected_revision: 2 }],
    ] as const) {
      const response = await handleMemoryProxy(request(token, action, input, grant), {
        pool: poolFor(),
        memoryCapabilitySecret: SECRET,
        memoryService: service as never,
      });
      expect(response.status).toBe(200);
    }
    expect(service.saveExplicit.mock.calls.length).toBe(before.save + 1);
    expect(service.updateExplicit.mock.calls[before.update]?.[1]).toBe(OTHER);
    expect(service.removeExplicit.mock.calls[before.delete]?.[1]).toBe(USER);
  });

  test("rejects missing and stale aggregate revision with current state", async () => {
    const token = issueSandboxToken("sandbox", SESSION, RUNTIME_TOKEN_AUDIENCE_MEMORY, MESSAGE);
    const grant = turnGrant();
    const base = { id: OTHER, consent: "explicit_current_user_request" };
    const missing = await handleMemoryProxy(request(token, "update", base, grant), {
      pool: poolFor(),
      memoryCapabilitySecret: SECRET,
      memoryService: service as never,
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "memory_revision_required" });
    const stale = await handleMemoryProxy(request(token, "update", { ...base, expected_revision: 6 }, grant), {
      pool: poolFor(),
      memoryCapabilitySecret: SECRET,
      memoryService: service as never,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "memory_revision_conflict", current_revision: 7 });
  });

  test("fails closed for wrong audience, revoked token, wrong turn, and non-user message", async () => {
    const wrongAudience = issueSandboxToken("sandbox", SESSION, "llm.openai", MESSAGE);
    expect((await handleMemoryProxy(request(wrongAudience, "list"), { pool: poolFor() })).status).toBe(401);
    const revoked = issueSandboxToken("sandbox", SESSION, RUNTIME_TOKEN_AUDIENCE_MEMORY, MESSAGE);
    revokeSandboxToken(revoked);
    expect((await handleMemoryProxy(request(revoked, "list"), { pool: poolFor() })).status).toBe(401);
    const wrongTurn = issueSandboxToken("sandbox", SESSION, RUNTIME_TOKEN_AUDIENCE_MEMORY, OTHER);
    expect((await handleMemoryProxy(request(wrongTurn, "list"), { pool: poolFor() })).status).toBe(403);
    const nonUser = poolFor();
    (nonUser as { query: ReturnType<typeof mock> }).query = mock(async (sql: string) =>
      sql.includes("FROM agent_sessions") ? { rows: [] } : { rows: [] },
    );
    expect(
      (
        await handleMemoryProxy(
          request(issueSandboxToken("sandbox", SESSION, RUNTIME_TOKEN_AUDIENCE_MEMORY, MESSAGE), "list"),
          { pool: nonUser },
        )
      ).status,
    ).toBe(403);
  });

  test("rejects a signed host capability outside its active current user turn", async () => {
    const hostCapability = turnGrant();
    const activePool = poolFor();
    const accepted = await handleMemoryProxy(
      request(
        hostCapability,
        "save",
        { category: "topics", content: "likes tea", consent: "explicit_current_user_request" },
        hostCapability,
      ),
      { pool: activePool, memoryCapabilitySecret: SECRET, memoryService: service as never },
    );
    expect(accepted.status).toBe(200);
    const authoritySql = (activePool as { query: ReturnType<typeof mock> }).query.mock.calls[0]?.[0] as string;
    expect(authoritySql).toContain("s.status='running'");
    expect(authoritySql).toContain("NOT EXISTS");
    expect(authoritySql).toContain("newer.session_id=s.id");
    expect(authoritySql).toContain("newer.seq>m.seq");

    const stalePool = {
      query: mock(async (sql: string) => ({
        rows:
          sql.includes("s.status='running'") && sql.includes("NOT EXISTS") && sql.includes("newer.seq>m.seq")
            ? []
            : [{ user_id: USER, source_message_id: MESSAGE }],
      })),
    } as never;
    const rejected = await handleMemoryProxy(
      request(
        hostCapability,
        "save",
        { category: "topics", content: "likes tea", consent: "explicit_current_user_request" },
        hostCapability,
      ),
      { pool: stalePool, memoryCapabilitySecret: SECRET, memoryService: service as never },
    );
    expect(rejected.status).toBe(403);
    expect(await rejected.json()).toEqual({ error: "memory_capability_invalid" });
  });
});
