/**
 * Someone who signs up from an invitation and proves the address it was sent to
 * lands in the inviting team, with the team's new-member budget, and gets no empty
 * workspace of their own. Only the invitation they followed is accepted: another
 * team's invitation to the same address keeps waiting for its Join. Real migrated
 * schema: the invitation, the membership budget trigger (migration 356) and the
 * personal-workspace step all take part.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import type { PgPool } from "@/db/pool.ts";
import { acceptSignupInvitation } from "../joined-team.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("a person who signs up from an invitation joins that team", () => {
  const created = { users: [] as string[], teams: [] as string[] };

  afterAll(async () => {
    const pool = await getTestPool();
    await pool.query("DELETE FROM sessions WHERE user_id = ANY($1::uuid[])", [created.users]);
    await pool.query("DELETE FROM memberships WHERE user_id = ANY($1::uuid[])", [created.users]);
    await pool.query("DELETE FROM teams WHERE id = ANY($1::uuid[]) OR slug = ANY($2::text[])", [
      created.teams,
      created.users.map((id) => `personal-${id}`),
    ]);
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [created.users]);
  });

  async function user(pool: PgPool, email: string, verificationToken: string | null = null): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, email_verified, verification_token, verification_token_created_at)
       VALUES ($1, $2, 'x', 'Candidate', $3, $4, $5)`,
      [id, email, verificationToken === null, verificationToken, verificationToken ? new Date() : null],
    );
    created.users.push(id);
    return id;
  }

  async function team(pool: PgPool, name: string, newMemberBudgetUsd: number | null = null): Promise<string> {
    const id = randomUUID();
    await pool.query(`INSERT INTO teams (id, name, slug, new_member_budget_usd) VALUES ($1, $2, $3, $4)`, [
      id,
      name,
      `invite-join-${id}`,
      newMemberBudgetUsd,
    ]);
    created.teams.push(id);
    return id;
  }

  async function invite(
    pool: PgPool,
    teamId: string,
    email: string,
    invitedBy: string,
    opts: { status?: string; expired?: boolean } = {},
  ): Promise<{ id: string; token: string }> {
    const result = await pool.query<{ id: string; token: string }>(
      `INSERT INTO invitations (team_id, email, role, invited_by, status, expires_at)
       VALUES ($1, $2, 'member', $3, $4, NOW() + $5::interval)
       RETURNING id, token`,
      [teamId, email, invitedBy, opts.status ?? "pending", opts.expired ? "-1 hour" : "7 days"],
    );
    return result.rows[0]!;
  }

  async function verify(pool: PgPool, verificationToken: string, invitationToken?: string): Promise<Response> {
    const { createAuthHandlers } = await import("@/api/routes/auth.ts");
    return createAuthHandlers(pool).handleVerifyEmail(
      new Request("http://test/auth/verify-email", {
        method: "POST",
        body: JSON.stringify(
          invitationToken ? { token: verificationToken, invite: invitationToken } : { token: verificationToken },
        ),
      }),
    );
  }

  test("verifying with the invite they signed up from puts them in that team with its $30 budget, and no workspace of their own", async () => {
    const pool = await getTestPool();
    const owner = await user(pool, `owner-${randomUUID()}@example.test`);
    const invited = await team(pool, "Candidates", 30);
    const other = await team(pool, "Someone else's team");
    const email = `candidate-${randomUUID()}@example.test`;
    const token = `verify-${randomUUID()}`;
    const candidate = await user(pool, email, token);
    const followed = await invite(pool, invited, email, owner);
    const unfollowed = await invite(pool, other, email, owner);

    expect((await verify(pool, token, followed.token)).status).toBe(200);

    const memberships = await pool.query<{ team_id: string; role: string; limit: string | null }>(
      `SELECT team_id, role, spend_limit_usd::text AS limit FROM memberships WHERE user_id = $1`,
      [candidate],
    );
    expect(memberships.rows).toEqual([{ team_id: invited, role: "member", limit: "30.00" }]);
    const active = await pool.query<{ team_id: string }>(`SELECT team_id FROM users WHERE id = $1`, [candidate]);
    expect(active.rows[0]?.team_id).toBe(invited);
    const statuses = await pool.query<{ id: string; status: string }>(
      `SELECT id, status FROM invitations WHERE id = ANY($1::uuid[])`,
      [[followed.id, unfollowed.id]],
    );
    expect(Object.fromEntries(statuses.rows.map((row) => [row.id, row.status]))).toEqual({
      [followed.id]: "accepted",
      [unfollowed.id]: "pending",
    });
    const personal = await pool.query(`SELECT 1 FROM teams WHERE slug = $1`, [`personal-${candidate}`]);
    expect(personal.rows).toHaveLength(0);
  });

  test("signing up with the invite's `invite_token` where verification is off joins that team at once", async () => {
    const pool = await getTestPool();
    const { createAuthHandlers } = await import("@/api/routes/auth.ts");
    const owner = await user(pool, `owner-${randomUUID()}@example.test`);
    const invited = await team(pool, "Candidates", 30);
    const email = `candidate-${randomUUID()}@example.test`;
    const followed = await invite(pool, invited, email, owner);
    const previous = process.env.SKIP_EMAIL_VERIFICATION;
    process.env.SKIP_EMAIL_VERIFICATION = "true";
    try {
      const res = await createAuthHandlers(pool).handleRegister(
        new Request("http://test/auth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "Candidate",
            email,
            password: "test-only-password",
            invite_token: followed.token,
          }),
        }),
      );
      expect(res.status).toBe(201);
    } finally {
      if (previous === undefined) delete process.env.SKIP_EMAIL_VERIFICATION;
      else process.env.SKIP_EMAIL_VERIFICATION = previous;
    }

    const account = await pool.query<{ id: string; team_id: string }>(
      `SELECT id, team_id FROM users WHERE email = $1`,
      [email],
    );
    const candidate = account.rows[0]!.id;
    created.users.push(candidate);
    expect(account.rows[0]?.team_id).toBe(invited);
    const memberships = await pool.query<{ team_id: string; limit: string | null }>(
      `SELECT team_id, spend_limit_usd::text AS limit FROM memberships WHERE user_id = $1`,
      [candidate],
    );
    expect(memberships.rows).toEqual([{ team_id: invited, limit: "30.00" }]);
  });

  test("a verify link re-sent when they sign in from the invite still carries it, and verifying it joins the team", async () => {
    const pool = await getTestPool();
    const { createAuthHandlers } = await import("@/api/routes/auth.ts");
    const { hashPassword } = await import("../helpers.ts");
    const owner = await user(pool, `owner-${randomUUID()}@example.test`);
    const invited = await team(pool, "Candidates", 30);
    const email = `candidate-${randomUUID()}@example.test`;
    const password = "test-only-password";
    const candidate = randomUUID();
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, email_verified, verification_token, verification_token_created_at)
       VALUES ($1, $2, $3, 'Candidate', FALSE, $4, NOW() - INTERVAL '1 day')`,
      [candidate, email, await hashPassword(password), `lost-${randomUUID()}`],
    );
    created.users.push(candidate);
    const followed = await invite(pool, invited, email, owner);

    const env = { ...process.env };
    const realFetch = globalThis.fetch;
    const sent: string[] = [];
    Object.assign(process.env, {
      SKIP_EMAIL_VERIFICATION: "false",
      MAILTRAP_API_KEY: "token",
      MAILTRAP_API_URL: "https://send.api.mailtrap.test/api/send",
      PUBLIC_APP_URL: "https://studio.example.com",
    });
    globalThis.fetch = (async (_url, init) => {
      sent.push(String(JSON.parse(String(init?.body)).text));
      return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
    }) as typeof fetch;
    try {
      await createAuthHandlers(pool)
        .handleLogin(
          new Request("http://test/auth/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, password, invite_token: followed.token }),
          }),
        )
        .catch(() => {});
    } finally {
      globalThis.fetch = realFetch;
      process.env = env;
    }

    const link = sent[0]?.match(/\/verify-email\?token=([^&\s]+)&invite=([0-9a-f-]+)/);
    expect(link?.[2]).toBe(followed.token);
    expect((await verify(pool, decodeURIComponent(link![1]!), link![2])).status).toBe(200);
    const active = await pool.query<{ team_id: string }>(`SELECT team_id FROM users WHERE id = $1`, [candidate]);
    expect(active.rows[0]?.team_id).toBe(invited);
  });

  test("verifying without an invite still gives them a workspace of their own and accepts nothing", async () => {
    const pool = await getTestPool();
    const owner = await user(pool, `owner-${randomUUID()}@example.test`);
    const teamId = await team(pool, "Invited them");
    const email = `candidate-${randomUUID()}@example.test`;
    const token = `verify-${randomUUID()}`;
    const candidate = await user(pool, email, token);
    const pending = await invite(pool, teamId, email, owner);

    expect((await verify(pool, token)).status).toBe(200);

    const memberships = await pool.query<{ slug: string; role: string }>(
      `SELECT t.slug, m.role FROM memberships m JOIN teams t ON t.id = m.team_id WHERE m.user_id = $1`,
      [candidate],
    );
    expect(memberships.rows).toEqual([{ slug: `personal-${candidate}`, role: "owner" }]);
    const status = await pool.query<{ status: string }>(`SELECT status FROM invitations WHERE id = $1`, [pending.id]);
    expect(status.rows[0]?.status).toBe("pending");
  });

  test("an invite to another address, a revoked one or an expired one is never accepted", async () => {
    const pool = await getTestPool();
    const owner = await user(pool, `owner-${randomUUID()}@example.test`);
    const email = `Candidate-${randomUUID()}@Example.test`;
    const candidate = await user(pool, email.toLowerCase());
    const [elsewhere, revoked, expired, live] = await Promise.all([
      team(pool, "Sent elsewhere"),
      team(pool, "Revoked"),
      team(pool, "Expired"),
      team(pool, "Live"),
    ]);
    const toSomeoneElse = await invite(pool, elsewhere, `someone-${randomUUID()}@example.test`, owner);
    const revokedInvite = await invite(pool, revoked, email.toLowerCase(), owner, { status: "revoked" });
    const expiredInvite = await invite(pool, expired, email.toLowerCase(), owner, { expired: true });
    const liveInvite = await invite(pool, live, email.toLowerCase(), owner);

    for (const followed of [toSomeoneElse, revokedInvite, expiredInvite]) {
      await acceptSignupInvitation(pool, { id: candidate, email }, followed.token);
    }
    expect((await pool.query(`SELECT 1 FROM memberships WHERE user_id = $1`, [candidate])).rows).toHaveLength(0);

    // The address matches whatever its case; a second run changes nothing.
    await acceptSignupInvitation(pool, { id: candidate, email }, liveInvite.token);
    await acceptSignupInvitation(pool, { id: candidate, email }, liveInvite.token);
    const joined = await pool.query<{ team_id: string }>(`SELECT team_id FROM memberships WHERE user_id = $1`, [
      candidate,
    ]);
    expect(joined.rows).toEqual([{ team_id: live }]);
  });
});
