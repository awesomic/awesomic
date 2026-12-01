import { describe, expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";
import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";
import {
  issueMemoryTurnCapability,
  MEMORY_CAPABILITY_PREFIX,
  resolveMemoryBrokerCapability,
  verifyMemoryTurnCapability,
} from "../memory-turn-capability.ts";

const SECRET = "memory-capability-test-secret-00000001";
const claims = {
  sessionId: "session-a",
  messageId: "message-a",
  userId: "user-a",
};
const turn = {
  sessionId: "session-a",
  taskId: "task-a",
  messageId: "message-a",
  secret: SECRET,
  proxyBaseUrl: "https://studio.example",
};

function signLegacyToken(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", SECRET).update(encoded).digest("base64url");
  return `${MEMORY_CAPABILITY_PREFIX}${encoded}.${signature}`;
}

describe("Memory turn mutation capability", () => {
  test("a default capability lasts as long as a turn may run", () => {
    const token = issueMemoryTurnCapability(claims, SECRET, { now: 0 });
    expect(verifyMemoryTurnCapability(token, SECRET, { now: 0 })?.expiresAt).toBe(PROJECT_VM_SESSION_CEILING_MS);
  });

  test("signs an expiring capability bound to the server-owned user, session, and persisted message", () => {
    const token = issueMemoryTurnCapability(claims, SECRET, { now: 1_000, ttlMs: 100 });
    expect(
      verifyMemoryTurnCapability(token, SECRET, {
        sessionId: "session-a",
        messageId: "message-a",
        userId: "user-a",
        now: 1_050,
      }),
    ).toEqual({ ...claims, expiresAt: 1_100 });
    expect(verifyMemoryTurnCapability(token, SECRET, { sessionId: "other", now: 1_050 })).toBeNull();
    expect(verifyMemoryTurnCapability(token, SECRET, { messageId: "replayed-turn", now: 1_050 })).toBeNull();
    expect(verifyMemoryTurnCapability(token, SECRET, { userId: "user-b", now: 1_050 })).toBeNull();
    expect(verifyMemoryTurnCapability(token, SECRET, { now: 1_100 })).toBeNull();
    expect(verifyMemoryTurnCapability(`${token}x`, SECRET, { now: 1_050 })).toBeNull();
    expect(verifyMemoryTurnCapability(token, "another-memory-capability-secret-0001", { now: 1_050 })).toBeNull();
  });

  test("refuses to issue or verify with a short secret", () => {
    expect(() => issueMemoryTurnCapability(claims, "short")).toThrow("memory_capability_secret_unavailable");
    const token = issueMemoryTurnCapability(claims, SECRET);
    expect(verifyMemoryTurnCapability(token, "short")).toBeNull();
  });

  test("still verifies a token issued before the action/target claims were dropped", () => {
    const token = signLegacyToken({
      v: 1,
      session_id: "session-a",
      message_id: "message-a",
      user_id: "user-a",
      mutation_action: "delete",
      mutation_target_id: "11111111-1111-4111-8111-111111111111",
      expires_at: 2_000,
      nonce: "legacy-nonce",
    });
    expect(
      verifyMemoryTurnCapability(token, SECRET, {
        sessionId: "session-a",
        messageId: "message-a",
        userId: "user-a",
        now: 1_000,
      }),
    ).toEqual({ ...claims, expiresAt: 2_000 });
  });

  test("grants mutation on an eligible owner turn written in any language", async () => {
    // Eligibility is project ownership and turn state only; the persisted text (here
    // "Запам'ятай, що я люблю темні теми") is never read, so no language can lose the grant.
    const query = mock(async (_sql: string, _args?: unknown[]) => ({ rows: [{ user_id: "user-a" }] }));

    const resolved = await resolveMemoryBrokerCapability({ query } as never, turn);

    expect(resolved?.mutationGrant).toBe(resolved?.token);
    expect(
      verifyMemoryTurnCapability(resolved?.mutationGrant ?? "", SECRET, {
        sessionId: "session-a",
        messageId: "message-a",
        userId: "user-a",
      }),
    ).toMatchObject(claims);
    expect(query.mock.calls[0]?.[0]).not.toContain("->>'text'");
    expect(query).toHaveBeenCalledTimes(1);
  });

  test("a grant does not verify for a different session, message, or user", async () => {
    const resolved = await resolveMemoryBrokerCapability(
      { query: mock(async () => ({ rows: [{ user_id: "user-a" }] })) } as never,
      turn,
    );
    const grant = resolved?.mutationGrant ?? "";
    expect(verifyMemoryTurnCapability(grant, SECRET, { sessionId: "session-b" })).toBeNull();
    expect(verifyMemoryTurnCapability(grant, SECRET, { messageId: "message-b" })).toBeNull();
    expect(verifyMemoryTurnCapability(grant, SECRET, { userId: "user-b" })).toBeNull();
  });

  test("resolves authority only from the exact persisted current user message", async () => {
    const query = mock(async (_sql: string, _args?: unknown[]) => ({ rows: [{ user_id: "user-a" }] }));
    const resolved = await resolveMemoryBrokerCapability({ query } as never, {
      ...turn,
      proxyBaseUrl: "https://studio.example/",
    });
    expect(resolved?.url).toBe("https://studio.example/proxy/memory");
    expect(resolved?.mutationGrant).toBe(resolved?.token);
    expect(query.mock.calls[0]?.[1]).toEqual(["message-a", "session-a", "task-a"]);
    expect(query.mock.calls[0]?.[0]).toContain("LEFT JOIN projects p ON p.id=t.project_id");
    expect(query.mock.calls[0]?.[0]).toContain("s.status='running'");
    expect(query.mock.calls[0]?.[0]).toContain("newer.seq>msg.seq");
    expect(query.mock.calls[0]?.[0]).toContain("p.visibility='private'");
    expect(query.mock.calls[0]?.[0]).toContain("p.created_by=t.created_by");
    expect(query.mock.calls[0]?.[0]).toContain("transfer.task_id=t.id");
    expect(query.mock.calls[0]?.[0]).toContain("transfer.session_id=s.id");
    expect(query.mock.calls[0]?.[0]).toContain("transfer.user_id=t.created_by");
    expect(query.mock.calls[0]?.[0]).not.toContain("transfer.team_id=t.team_id");
    expect(query.mock.calls[0]?.[0]).toContain("t.project_id IS NULL");
    expect(query.mock.calls[0]?.[0]).toContain("t.team_id IS NULL");
    expect(query.mock.calls[0]?.[0]).toContain("transfer_member.user_id IS NOT NULL");

    const rejected = await resolveMemoryBrokerCapability({ query: mock(async () => ({ rows: [] })) } as never, {
      ...turn,
      sessionId: "wrong-session",
    });
    expect(rejected).toBeNull();
  });

  test("returns no capability without a secret or a valid proxy origin", async () => {
    const query = mock(async () => ({ rows: [{ user_id: "user-a" }] }));
    expect(await resolveMemoryBrokerCapability({ query } as never, { ...turn, secret: undefined })).toBeNull();
    expect(await resolveMemoryBrokerCapability({ query } as never, { ...turn, proxyBaseUrl: undefined })).toBeNull();
    expect(await resolveMemoryBrokerCapability({ query } as never, { ...turn, proxyBaseUrl: "not a url" })).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  test("a shared or collaborator-owned project turn gets no capability", async () => {
    const sharedTaskQuery = mock(async (sql: string) => ({
      rows:
        sql.includes("p.visibility='private'") && sql.includes("p.created_by=t.created_by")
          ? []
          : [{ user_id: "user-a" }],
    }));
    const collaboratorVisible = await resolveMemoryBrokerCapability({ query: sharedTaskQuery } as never, {
      ...turn,
      sessionId: "shared-session",
      taskId: "shared-task",
      messageId: "shared-message",
    });
    expect(collaboratorVisible).toBeNull();
    expect(sharedTaskQuery).toHaveBeenCalledTimes(1);
  });

  test("a transfer turn outside its own task, session, or team membership gets no capability", async () => {
    const mismatchedTransferQuery = mock(async (sql: string) => ({
      rows:
        sql.includes("transfer.task_id=t.id") &&
        sql.includes("transfer.session_id=s.id") &&
        sql.includes("t.project_id IS NULL") &&
        sql.includes("transfer_member.user_id IS NOT NULL")
          ? []
          : [{ user_id: "user-a" }],
    }));
    const mismatchedTransfer = await resolveMemoryBrokerCapability({ query: mismatchedTransferQuery } as never, turn);
    expect(mismatchedTransfer).toBeNull();
  });

  test("fails closed unless the persisted message is the active session's current user turn", async () => {
    const query = mock(async (sql: string) => ({
      rows:
        sql.includes("s.status='running'") &&
        sql.includes("NOT EXISTS") &&
        sql.includes("newer.session_id=s.id") &&
        sql.includes("newer.seq>msg.seq")
          ? []
          : [{ user_id: "user-a" }],
    }));
    const resolved = await resolveMemoryBrokerCapability({ query } as never, {
      ...turn,
      sessionId: "inactive-session",
      messageId: "stale-message",
    });
    expect(resolved).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });
});
