/**
 * Invitation integration tests — create, validate, accept, revoke,
 * duplicate handling, and edge cases.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { FetchAdapter } from "./in-process-fetch.ts";
import { cleanupAuth, getTestPool, isDbReachable, type PgPool, teardownPool } from "./setup.ts";

const ORIGINAL_OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
process.env.OPENROUTER_API_KEY ??= "test-openrouter-key";

const DB_AVAILABLE = await isDbReachable();

import {
  acceptInvite,
  createInvite,
  createVerifiedUser,
  listInvites,
  loginUser,
  registerFromInvite,
  registerUser,
  revokeInvite,
  uniqueAwesomicEmail,
  uniqueEmail,
  validateInvite,
  verifyEmail,
} from "./helpers.ts";

// ---------------------------------------------------------------------------
// Suite-level setup — boot server in-process (no TCP socket)
// ---------------------------------------------------------------------------

let pool: PgPool;
let adapter: FetchAdapter;
// Same database, but the worker runs as the private invite-only Studio.
let inviteOnlyAdapter: FetchAdapter;
let teardown: (() => void) | null = null;

beforeAll(async () => {
  if (!DB_AVAILABLE) return;
  pool = await getTestPool();

  const { createServer } = await import("../api/server.ts");
  const { createFetchAdapter } = await import("./in-process-fetch.ts");
  const Redis = (await import("ioredis")).default;
  const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
    maxRetriesPerRequest: 3,
    lazyConnect: true,
  });
  await redis.connect();

  const eventBus = {
    emit: async () => {},
    subscribe: () => () => {},
    shutdown: async () => {},
  } as any;
  const eventStore = {
    append: async () => {},
    getEvents: async () => [],
  } as any;

  const srv = createServer({
    pool,
    redis,
    eventBus,
    eventStore,
    port: 0,
  });

  adapter = createFetchAdapter(srv);

  const previousMode = process.env.INTERNAL_ADMISSION_MODE;
  process.env.INTERNAL_ADMISSION_MODE = "invite-only";
  const inviteOnlySrv = createServer({ pool, redis, eventBus, eventStore, port: 0 });
  if (previousMode === undefined) delete process.env.INTERNAL_ADMISSION_MODE;
  else process.env.INTERNAL_ADMISSION_MODE = previousMode;
  inviteOnlyAdapter = createFetchAdapter(inviteOnlySrv);

  teardown = () => {
    srv.stop();
    inviteOnlySrv.stop();
    redis.disconnect();
  };
});

afterEach(async () => {
  if (DB_AVAILABLE) await cleanupAuth(pool);
});

afterAll(async () => {
  if (DB_AVAILABLE) {
    teardown?.();
    await teardownPool();
  }
  if (ORIGINAL_OPENROUTER_API_KEY === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = ORIGINAL_OPENROUTER_API_KEY;
});

// ---------------------------------------------------------------------------
// Helper: create an awesomic admin user (member of the seeded team)
// ---------------------------------------------------------------------------

async function createAwesomicAdmin() {
  const email = uniqueAwesomicEmail("admin");
  const { token, user } = await createVerifiedUser(adapter, pool, {
    email,
    password: "AdminPass1!",
    name: "Admin User",
  });

  // The DB-level verifyEmail shortcut does not trigger auto-join,
  // so we must create the membership + set user.team_id manually.
  const teamRow = await pool.query("SELECT id FROM teams WHERE slug = 'awesomic'");
  const teamId = teamRow.rows[0]?.id as string;
  await pool.query(
    `INSERT INTO memberships (user_id, team_id, role)
     VALUES ($1, $2, 'admin')
     ON CONFLICT (user_id, team_id) DO UPDATE SET role = 'admin'`,
    [user.id, teamId],
  );
  await pool.query(`UPDATE users SET team_id = $1 WHERE id = $2`, [teamId, user.id]);

  return { token, user, teamId };
}

// ===========================================================================
// Invitations
// ===========================================================================

describe.skipIf(!DB_AVAILABLE)("Invitations", () => {
  test("personal invite atomically creates a usable account in the invited team", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const email = uniqueEmail("invite-register", "external.com");
    const createdInvite = await createInvite(adapter, adminToken, teamId, { email });
    const inviteToken = createdInvite.body.invite.token;

    const registration = await registerFromInvite(inviteOnlyAdapter, inviteToken, {
      email,
      password: "InvitePass1!",
      name: "Invited teammate",
    });
    expect(registration.status).toBe(201);
    expect(registration.body.teamId).toBe(teamId);

    const login = await loginUser(adapter, email, "InvitePass1!");
    expect(login.status).toBe(200);
    expect(login.body.user.teamId).toBe(teamId);

    const settled = await pool.query<{ status: string; memberships: number; selected_team: string | null }>(
      `SELECT i.status,
              (SELECT COUNT(*)::int FROM memberships m WHERE m.user_id = u.id AND m.team_id = i.team_id) memberships,
              u.team_id AS selected_team
         FROM invitations i
         JOIN users u ON u.email = i.email
        WHERE i.token = $1`,
      [inviteToken],
    );
    expect(settled.rows[0]).toMatchObject({ status: "accepted", memberships: 1, selected_team: teamId });
  });

  test("customer Studio does not offer invite registration, so no verified account can be squatted", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const email = uniqueEmail("invite-public", "external.com");
    const createdInvite = await createInvite(adapter, adminToken, teamId, { email });

    const registration = await registerFromInvite(adapter, createdInvite.body.invite.token, {
      email,
      password: "InvitePass1!",
      name: "Someone else",
    });
    expect(registration.status).toBe(404);
    expect((await pool.query("SELECT 1 FROM users WHERE email = $1", [email])).rows).toHaveLength(0);
    const invite = await pool.query("SELECT status FROM invitations WHERE id = $1", [createdInvite.body.invite.id]);
    expect(invite.rows[0]?.status).toBe("pending");
  });

  test("personal invite rejects wrong email without creating an account or consuming the token", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const invitedEmail = uniqueEmail("invite-bound", "external.com");
    const wrongEmail = uniqueEmail("invite-wrong", "external.com");
    const createdInvite = await createInvite(adapter, adminToken, teamId, { email: invitedEmail });

    const registration = await registerFromInvite(inviteOnlyAdapter, createdInvite.body.invite.token, {
      email: wrongEmail,
      password: "InvitePass1!",
      name: "Wrong teammate",
    });
    expect(registration.status).toBe(403);
    expect(registration.body.message).toBe("This invite was sent to a different email address");
    const users = await pool.query("SELECT 1 FROM users WHERE email = $1", [wrongEmail]);
    const invite = await pool.query("SELECT status FROM invitations WHERE id = $1", [createdInvite.body.invite.id]);
    expect(users.rows).toHaveLength(0);
    expect(invite.rows[0]?.status).toBe("pending");
  });

  for (const unavailable of ["expired", "revoked"] as const) {
    test(`personal invite rejects ${unavailable} token without partial account`, async () => {
      const { token: adminToken, teamId } = await createAwesomicAdmin();
      const email = uniqueEmail(`invite-${unavailable}`, "external.com");
      const createdInvite = await createInvite(adapter, adminToken, teamId, { email });
      if (unavailable === "expired") {
        await pool.query("UPDATE invitations SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [
          createdInvite.body.invite.id,
        ]);
      } else {
        await revokeInvite(adapter, adminToken, createdInvite.body.invite.id);
      }

      const registration = await registerFromInvite(inviteOnlyAdapter, createdInvite.body.invite.token, {
        email,
        password: "InvitePass1!",
        name: "Unavailable teammate",
      });
      expect(registration.status).toBe(400);
      expect(registration.body.message).toBe(
        unavailable === "expired" ? "This invitation has expired" : "This invitation was revoked",
      );
      expect((await pool.query("SELECT 1 FROM users WHERE email = $1", [email])).rows).toHaveLength(0);
      expect(
        (await pool.query("SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [email]))
          .rows,
      ).toHaveLength(0);
    });
  }

  test("concurrent and replayed personal invite registration settle exactly once", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const email = uniqueEmail("invite-race", "external.com");
    const createdInvite = await createInvite(adapter, adminToken, teamId, { email });
    const input = { email, password: "InvitePass1!", name: "Racing teammate" };

    const raced = await Promise.all([
      registerFromInvite(inviteOnlyAdapter, createdInvite.body.invite.token, input),
      registerFromInvite(inviteOnlyAdapter, createdInvite.body.invite.token, input),
    ]);
    expect(raced.map((result) => result.status).sort()).toEqual([201, 400]);
    expect(raced.find((result) => result.status === 400)?.body.message).toBe("This invitation has already been used");
    const replay = await registerFromInvite(inviteOnlyAdapter, createdInvite.body.invite.token, input);
    expect(replay.status).toBe(400);
    expect(replay.body.message).toBe("This invitation has already been used");

    const settled = await pool.query<{ users: number; memberships: number }>(
      `SELECT (SELECT COUNT(*)::int FROM users WHERE email = $1) users,
              (SELECT COUNT(*)::int FROM memberships m JOIN users u ON u.id = m.user_id
                WHERE u.email = $1 AND m.team_id = $2) memberships`,
      [email, teamId],
    );
    expect(settled.rows[0]).toEqual({ users: 1, memberships: 1 });
  });

  test("create invite returns 201 with token", async () => {
    const { token, teamId } = await createAwesomicAdmin();
    const inviteeEmail = uniqueEmail("invitee");

    const res = await createInvite(adapter, token, teamId, {
      email: inviteeEmail,
    });
    expect(res.status).toBe(201);
    expect(res.body.invite).toBeDefined();
    expect(res.body.invite.token).toBeDefined();
    expect(res.body.invite.email).toBe(inviteeEmail.toLowerCase());
  });

  test("validate invite token returns team info (public)", async () => {
    const { token, teamId, user } = await createAwesomicAdmin();
    const inviteeEmail = uniqueEmail("validate");

    const createRes = await createInvite(adapter, token, teamId, {
      email: inviteeEmail,
    });
    expect(createRes.status).toBe(201);
    const inviteToken = createRes.body.invite.token;

    // Validate is a public endpoint — no auth required
    const res = await validateInvite(adapter, inviteToken);
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.teamName).toBeDefined();
    expect(res.body.email).toBe(inviteeEmail.toLowerCase());
    expect(res.body.expiresAt).toBeDefined();
  });

  test("accept invite adds user to team", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const inviteeEmail = uniqueEmail("accept", "external.com");

    // Create invite
    const createRes = await createInvite(adapter, adminToken, teamId, {
      email: inviteeEmail,
    });
    expect(createRes.status).toBe(201);
    const inviteToken = createRes.body.invite.token;

    // Register + verify the invitee
    await registerUser(adapter, {
      email: inviteeEmail,
      password: "InviteePass1!",
      name: "Invitee",
    });
    await verifyEmail(pool, inviteeEmail);
    const loginRes = await loginUser(adapter, inviteeEmail, "InviteePass1!");
    expect(loginRes.status).toBe(200);

    // Accept the invite
    const acceptRes = await acceptInvite(adapter, loginRes.body.token, inviteToken);
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.teamId ?? acceptRes.body.team_id).toBeDefined();

    // Verify membership was created
    const membership = await pool.query(`SELECT 1 FROM memberships WHERE user_id = $1 AND team_id = $2`, [
      loginRes.body.user.id,
      teamId,
    ]);
    expect(membership.rows.length).toBe(1);
  });

  test("reject expired invite", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const inviteeEmail = uniqueEmail("expired");

    // Create invite
    const createRes = await createInvite(adapter, adminToken, teamId, {
      email: inviteeEmail,
    });
    expect(createRes.status).toBe(201);
    const inviteToken = createRes.body.invite.token;
    const inviteId = createRes.body.invite.id;

    // Expire it in DB
    await pool.query("UPDATE invitations SET expires_at = NOW() - INTERVAL '1 day' WHERE id = $1", [inviteId]);

    // Register the invitee
    await registerUser(adapter, {
      email: inviteeEmail,
      password: "ExpiredPass1!",
      name: "Expired Invitee",
    });
    await verifyEmail(pool, inviteeEmail);
    const loginRes = await loginUser(adapter, inviteeEmail, "ExpiredPass1!");

    // Try to accept — should fail
    const acceptRes = await acceptInvite(adapter, loginRes.body.token, inviteToken);
    expect([400, 403, 410]).toContain(acceptRes.status);
  });

  test("reject already-accepted invite", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const inviteeEmail = uniqueEmail("accepted", "external.com");

    // Create invite
    const createRes = await createInvite(adapter, adminToken, teamId, {
      email: inviteeEmail,
    });
    const inviteToken = createRes.body.invite.token;

    // Register + verify + login invitee
    await registerUser(adapter, {
      email: inviteeEmail,
      password: "AcceptedPass1!",
      name: "Accepted Invitee",
    });
    await verifyEmail(pool, inviteeEmail);
    const loginRes = await loginUser(adapter, inviteeEmail, "AcceptedPass1!");
    const userToken = loginRes.body.token;

    // Accept once
    const firstAccept = await acceptInvite(adapter, userToken, inviteToken);
    expect(firstAccept.status).toBe(200);

    // Create another user and try to accept the same invite
    const otherEmail = uniqueEmail("other", "external.com");
    await registerUser(adapter, {
      email: otherEmail,
      password: "OtherPass1!",
      name: "Other User",
    });
    await verifyEmail(pool, otherEmail);
    const otherLogin = await loginUser(adapter, otherEmail, "OtherPass1!");

    const secondAccept = await acceptInvite(adapter, otherLogin.body.token, inviteToken);
    // 403 = email mismatch (invite was for a different email), 400/409/410 = already used
    expect([400, 403, 409, 410]).toContain(secondAccept.status);
  });

  test("revoke invite changes status", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const inviteeEmail = uniqueEmail("revoke");

    const createRes = await createInvite(adapter, adminToken, teamId, {
      email: inviteeEmail,
    });
    expect(createRes.status).toBe(201);
    const inviteId = createRes.body.invite.id;

    const revokeRes = await revokeInvite(adapter, adminToken, inviteId);
    expect(revokeRes.status).toBe(200);

    // Verify status changed in DB
    const row = await pool.query("SELECT status FROM invitations WHERE id = $1", [inviteId]);
    expect(row.rows[0]?.status).toBe("revoked");
  });

  test("revoked invite cannot be accepted", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const inviteeEmail = uniqueEmail("revoked-accept", "external.com");

    // Create and revoke
    const createRes = await createInvite(adapter, adminToken, teamId, {
      email: inviteeEmail,
    });
    const inviteToken = createRes.body.invite.token;
    const inviteId = createRes.body.invite.id;
    await revokeInvite(adapter, adminToken, inviteId);

    // Register the invitee
    await registerUser(adapter, {
      email: inviteeEmail,
      password: "RevokedPass1!",
      name: "Revoked Invitee",
    });
    await verifyEmail(pool, inviteeEmail);
    const loginRes = await loginUser(adapter, inviteeEmail, "RevokedPass1!");

    // Try to accept — should fail
    const acceptRes = await acceptInvite(adapter, loginRes.body.token, inviteToken);
    expect([400, 403, 410]).toContain(acceptRes.status);
  });

  test("duplicate invite to same email upserts", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const inviteeEmail = uniqueEmail("dup-invite");

    // First invite
    const first = await createInvite(adapter, adminToken, teamId, {
      email: inviteeEmail,
    });
    expect(first.status).toBe(201);

    // Second invite to same email — should upsert or return existing
    const second = await createInvite(adapter, adminToken, teamId, {
      email: inviteeEmail,
    });
    // Could be 200 (upsert) or 201 (new) or 409 (duplicate)
    expect([200, 201, 409]).toContain(second.status);

    // Only one pending invite should exist for this email+team
    const rows = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM invitations
       WHERE email = $1 AND team_id = $2 AND status = 'pending'`,
      [inviteeEmail.toLowerCase(), teamId],
    );
    expect(rows.rows[0]?.cnt).toBeLessThanOrEqual(1);
  });

  test("inviting existing team member returns error", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();

    // Create another awesomic user (auto-joins team)
    const memberEmail = uniqueAwesomicEmail("existing-member");
    await createVerifiedUser(adapter, pool, {
      email: memberEmail,
      password: "MemberPass1!",
      name: "Existing Member",
    });

    // Try to invite someone who is already a member
    const res = await createInvite(adapter, adminToken, teamId, {
      email: memberEmail,
    });
    // Should return a conflict or error
    expect([400, 409]).toContain(res.status);
  });

  // -------------------------------------------------------------------------
  // Gap 1: handleListInvites
  // -------------------------------------------------------------------------

  test("list pending invites for own team", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const inviteeEmail = uniqueEmail("list-target");

    // Create an invite first
    const createRes = await createInvite(adapter, adminToken, teamId, {
      email: inviteeEmail,
    });
    expect(createRes.status).toBe(201);

    // List invites
    const listRes = await listInvites(adapter, adminToken, teamId);
    expect(listRes.status).toBe(200);
    expect(listRes.body.invites).toBeDefined();
    expect(Array.isArray(listRes.body.invites)).toBe(true);
    expect(listRes.body.invites.length).toBeGreaterThanOrEqual(1);

    const found = listRes.body.invites.find((inv: any) => inv.email === inviteeEmail.toLowerCase());
    expect(found).toBeDefined();
    expect(found.status).toBe("pending");
  });

  test("list invites returns empty array when none pending", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();

    const listRes = await listInvites(adapter, adminToken, teamId);
    expect(listRes.status).toBe(200);
    expect(listRes.body.invites).toBeDefined();
    expect(Array.isArray(listRes.body.invites)).toBe(true);
    expect(listRes.body.invites.length).toBe(0);
  });

  test("non-member cannot list invites (403)", async () => {
    // Get the awesomic team ID
    const teamRow = await pool.query("SELECT id FROM teams WHERE slug = 'awesomic'");
    const teamId = teamRow.rows[0]?.id as string;

    // Create a user on a different domain (no team membership)
    const extEmail = uniqueEmail("ext-list", "external.com");
    const { token: extToken } = await createVerifiedUser(adapter, pool, {
      email: extEmail,
      password: "ExtPass1!",
      name: "External Lister",
    });

    const listRes = await listInvites(adapter, extToken, teamId);
    expect(listRes.status).toBe(403);
  });

  // -------------------------------------------------------------------------
  // Gap 2: Non-member creating invite (403)
  // -------------------------------------------------------------------------

  test("user from different team cannot create invite (403)", async () => {
    // Get the awesomic team ID
    const teamRow = await pool.query("SELECT id FROM teams WHERE slug = 'awesomic'");
    const teamId = teamRow.rows[0]?.id as string;

    // Create a user on a different domain (no team membership)
    const extEmail = uniqueEmail("ext-create", "external.com");
    const { token: extToken } = await createVerifiedUser(adapter, pool, {
      email: extEmail,
      password: "ExtPass1!",
      name: "External Creator",
    });

    const inviteeEmail = uniqueEmail("target-ext");
    const res = await createInvite(adapter, extToken, teamId, {
      email: inviteeEmail,
    });
    expect(res.status).toBe(403);
  });

  // -------------------------------------------------------------------------
  // Gap 6: Invalid role value
  // -------------------------------------------------------------------------

  test("reject invalid role on invite creation (400)", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const inviteeEmail = uniqueEmail("bad-role");

    const res = await createInvite(adapter, adminToken, teamId, {
      email: inviteeEmail,
      role: "invalid_role",
    });
    expect(res.status).toBe(400);
  });

  // -------------------------------------------------------------------------
  // Gap 7: Invalid email on invite creation
  // -------------------------------------------------------------------------

  test("reject invalid email on invite creation (400)", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();

    const res = await createInvite(adapter, adminToken, teamId, {
      email: "not-an-email",
    });
    expect(res.status).toBe(400);
  });

  // -------------------------------------------------------------------------
  // Gap 8: Revoke non-existent invite (404)
  // -------------------------------------------------------------------------

  test("revoking non-existent invite returns 404", async () => {
    const { token: adminToken } = await createAwesomicAdmin();

    const res = await revokeInvite(adapter, adminToken, "00000000-0000-0000-0000-000000000000");
    expect(res.status).toBe(404);
  });

  // -------------------------------------------------------------------------
  // Gap 9: Validate expired invite returns valid:false
  // -------------------------------------------------------------------------

  test("validate expired invite returns valid:false", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const inviteeEmail = uniqueEmail("expired-validate");

    // Create invite
    const createRes = await createInvite(adapter, adminToken, teamId, {
      email: inviteeEmail,
    });
    expect(createRes.status).toBe(201);
    const inviteToken = createRes.body.invite.token;
    const inviteId = createRes.body.invite.id;

    // Expire it in DB
    await pool.query("UPDATE invitations SET expires_at = NOW() - INTERVAL '1 day' WHERE id = $1", [inviteId]);

    // Validate — should return valid:false
    const validateRes = await validateInvite(adapter, inviteToken);
    expect(validateRes.status).toBe(200);
    expect(validateRes.body.valid).toBe(false);
  });

  test("invite acceptance is idempotent for same user", async () => {
    const { token: adminToken, teamId } = await createAwesomicAdmin();
    const inviteeEmail = uniqueEmail("idempotent", "external.com");

    // Create invite
    const createRes = await createInvite(adapter, adminToken, teamId, {
      email: inviteeEmail,
    });
    const inviteToken = createRes.body.invite.token;

    // Register + verify + login
    await registerUser(adapter, {
      email: inviteeEmail,
      password: "IdempotentPass1!",
      name: "Idempotent User",
    });
    await verifyEmail(pool, inviteeEmail);
    const loginRes = await loginUser(adapter, inviteeEmail, "IdempotentPass1!");
    const userToken = loginRes.body.token;

    // Accept once
    const first = await acceptInvite(adapter, userToken, inviteToken);
    expect(first.status).toBe(200);

    // Accept again — should be idempotent (200) or a clear error (400/409)
    const second = await acceptInvite(adapter, userToken, inviteToken);
    expect([200, 400, 409]).toContain(second.status);

    // Either way, only one membership should exist
    const memberships = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM memberships
       WHERE user_id = $1 AND team_id = $2`,
      [loginRes.body.user.id, teamId],
    );
    expect(memberships.rows[0]?.cnt).toBe(1);
  });
});
