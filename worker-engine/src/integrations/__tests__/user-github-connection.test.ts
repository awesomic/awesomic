import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  decryptUserGithubToken,
  encryptUserGithubToken,
  fetchGithubAccount,
  GITHUB_USER_API_URL,
  GithubTokenRejectedError,
  getUserGithubConnection,
  githubCommitIdentity,
  resolveTurnGitCredential,
  resolveUserGithubCredential,
} from "../user-github-connection.ts";

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  process.env.SOMIC_SECRET_ENC_KEY = "0".repeat(64);
});

afterEach(() => {
  delete process.env.SOMIC_SECRET_ENC_KEY;
});

function rowFor(userId: string, token: string) {
  return {
    encrypted_token: encryptUserGithubToken(userId, token),
    token_last4: token.slice(-4),
    github_login: "octocat",
    commit_name: "Octo Cat",
    commit_email: "1+octocat@users.noreply.github.com",
    created_at: "2026-09-28T10:00:00Z",
    updated_at: "2026-09-28T10:00:00Z",
  };
}

function poolReturning(row: unknown) {
  return { query: async () => ({ rows: row ? [row] : [] }) } as never;
}

describe("personal GitHub token encryption", () => {
  test("round-trips for the user it was saved for", () => {
    const envelope = encryptUserGithubToken(ALICE, "ghp_alice");
    expect(envelope).not.toContain("ghp_alice");
    expect(decryptUserGithubToken(ALICE, envelope)).toBe("ghp_alice");
  });

  test("a ciphertext copied onto another user's row does not decrypt", () => {
    const envelope = encryptUserGithubToken(ALICE, "ghp_alice");
    expect(() => decryptUserGithubToken(BOB, envelope)).toThrow();
  });
});

describe("fetchGithubAccount", () => {
  test("reads who the token belongs to from GET /user", async () => {
    let seen = null as { url: string; auth: string | null } | null;
    const account = await fetchGithubAccount("ghp_alice", (async (url: string, init?: RequestInit) => {
      seen = { url, auth: new Headers(init?.headers).get("authorization") };
      return Response.json({ id: 583231, login: "octocat", name: " The Octocat " });
    }) as unknown as typeof fetch);
    expect(seen).toEqual({ url: GITHUB_USER_API_URL, auth: "Bearer ghp_alice" });
    expect(account).toEqual({ id: 583231, login: "octocat", name: "The Octocat" });
  });

  test("refuses a token GitHub rejects", async () => {
    const rejected = fetchGithubAccount(
      "ghp_expired",
      (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch,
    );
    await expect(rejected).rejects.toBeInstanceOf(GithubTokenRejectedError);
    await expect(rejected).rejects.toThrow("GitHub did not accept the token (HTTP 401)");
  });

  test("refuses a response that does not name an account", async () => {
    const odd = fetchGithubAccount("ghp_odd", (async () => Response.json({ login: "" })) as unknown as typeof fetch);
    await expect(odd).rejects.toBeInstanceOf(GithubTokenRejectedError);
  });
});

describe("githubCommitIdentity", () => {
  test("uses the display name and GitHub's private noreply address", () => {
    expect(githubCommitIdentity({ id: 583231, login: "octocat", name: "The Octocat" })).toEqual({
      name: "The Octocat",
      email: "583231+octocat@users.noreply.github.com",
    });
  });

  test("falls back to the login when the profile has no name", () => {
    expect(githubCommitIdentity({ id: 1, login: "octocat", name: null }).name).toBe("octocat");
  });
});

describe("resolveUserGithubCredential", () => {
  test("shows an unreadable stored connection as needing reconnection, not connected", async () => {
    const view = await getUserGithubConnection(poolReturning(rowFor(ALICE, "ghp_alice")), BOB);
    expect(view?.status).toBe("needs_reconnect");
    expect(view?.githubLogin).toBe("octocat");
  });
  test("shows a readable stored connection as connected", async () => {
    const view = await getUserGithubConnection(poolReturning(rowFor(ALICE, "ghp_alice")), ALICE);
    expect(view?.status).toBe("connected");
  });
  test("returns the token and the commit identity for a connected user", async () => {
    const credential = await resolveUserGithubCredential(poolReturning(rowFor(ALICE, "ghp_alice")), ALICE);
    expect(credential).toEqual({
      token: "ghp_alice",
      commitIdentity: { name: "Octo Cat", email: "1+octocat@users.noreply.github.com" },
    });
  });

  test("returns null for a user who has not connected GitHub", async () => {
    expect(await resolveUserGithubCredential(poolReturning(null), ALICE)).toBeNull();
  });

  test("surfaces an unreadable connected credential instead of treating it as disconnected", async () => {
    await expect(resolveUserGithubCredential(poolReturning(rowFor(ALICE, "ghp_alice")), BOB)).rejects.toThrow();
  });
});

describe("resolveTurnGitCredential", () => {
  const silentLog = { warn: () => {} };
  const TURN = {
    taskId: "33333333-3333-4333-8333-333333333333",
    sessionId: "66666666-6666-4666-8666-666666666666",
    messageId: "77777777-7777-4777-8777-777777777777",
  };

  function turnPool(options: { author: string; connectedUser: string | null }) {
    const sql: string[] = [];
    return {
      sql,
      pool: {
        query: async (text: string, params: unknown[] = []) => {
          sql.push(text);
          // A connection is only ever read by the id of the person it belongs to.
          if (!text.includes("FROM agent_messages") && !params.includes(options.connectedUser)) return { rows: [] };
          if (text.includes("FROM agent_messages")) {
            return {
              rows: [
                {
                  id: TURN.messageId,
                  session_id: TURN.sessionId,
                  task_id: TURN.taskId,
                  role: "user",
                  message_type: "message",
                  content: { type: "message", role: "user", author: { id: options.author } },
                },
              ],
            };
          }
          return { rows: options.connectedUser ? [rowFor(options.connectedUser, "ghp_alice")] : [] };
        },
      } as never,
    };
  }

  test("the person who sent the message pushes as themselves", async () => {
    const { pool } = turnPool({ author: ALICE, connectedUser: ALICE });
    expect(await resolveTurnGitCredential(pool, { ...TURN, personalEligible: true }, silentLog)).toEqual({
      token: "ghp_alice",
      commitIdentity: { name: "Octo Cat", email: "1+octocat@users.noreply.github.com" },
    });
  });

  test("another member's connected GitHub never covers the sender's turn", async () => {
    const { pool } = turnPool({ author: BOB, connectedUser: ALICE });
    expect(await resolveTurnGitCredential(pool, { ...TURN, personalEligible: true }, silentLog)).toBeNull();
  });

  test("a person without their own GitHub gets no credential at all", async () => {
    const { pool } = turnPool({ author: BOB, connectedUser: null });
    expect(await resolveTurnGitCredential(pool, { ...TURN, personalEligible: true }, silentLog)).toBeNull();
  });

  test("a scheduled run or internal continuation never reads anyone's token", async () => {
    const { pool, sql } = turnPool({ author: ALICE, connectedUser: ALICE });
    expect(await resolveTurnGitCredential(pool, { ...TURN, personalEligible: false }, silentLog)).toBeNull();
    expect(sql).toEqual([]);
  });

  test("a failed author lookup warns and the turn continues without GitHub", async () => {
    const pool = {
      query: async () => {
        throw new Error("database unavailable");
      },
    } as never;
    const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const log = { warn: (message: string, fields?: Record<string, unknown>) => warnings.push({ message, fields }) };
    expect(await resolveTurnGitCredential(pool, { ...TURN, personalEligible: true }, log)).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.fields?.error)).toContain("database unavailable");
  });

  test("an unreadable stored token warns without the token and the turn continues", async () => {
    const { pool: base } = turnPool({ author: ALICE, connectedUser: null });
    const storedRow = rowFor(ALICE, "ghp_alice");
    // The token was stored under a key the worker no longer has.
    process.env.SOMIC_SECRET_ENC_KEY = "1".repeat(64);
    const pool = {
      query: async (text: string) =>
        text.includes("FROM agent_messages")
          ? (base as { query: (t: string) => Promise<unknown> }).query(text)
          : { rows: [storedRow] },
    } as never;
    const warnings: string[] = [];
    const log = {
      warn: (message: string, fields?: Record<string, unknown>) => warnings.push(message + JSON.stringify(fields)),
    };
    expect(await resolveTurnGitCredential(pool, { ...TURN, personalEligible: true }, log)).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("ghp_alice");
  });
});
