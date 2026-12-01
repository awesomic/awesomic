import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import {
  consumePendingEmailConfirmation,
  createPendingEmailConfirmation,
  deletePendingEmailConfirmation,
  emailConfirmationEmailKey,
  emailConfirmationKey,
  parseEmailConfirmationRecord,
  sha256Hex,
} from "../email-confirmation.ts";

const redisUrl = process.env.REDIS_URL;
let redisAvailable = false;
if (redisUrl) {
  const probe = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await probe.connect();
    await probe.ping();
    redisAvailable = true;
  } catch {
    redisAvailable = false;
  } finally {
    probe.disconnect();
  }
}

let redis: Redis;
const cleanupKeys = new Set<string>();

beforeAll(async () => {
  if (!redisAvailable) return;
  redis = new Redis(redisUrl as string, { lazyConnect: true, maxRetriesPerRequest: 1 });
  await redis.connect();
});

afterEach(async () => {
  if (!redisAvailable || cleanupKeys.size === 0) return;
  await redis.del(...cleanupKeys);
  cleanupKeys.clear();
});

afterAll(() => {
  redis?.disconnect();
});

function bindingCookie(cookie: string | null): string {
  const pair = cookie?.split(";")[0] ?? "";
  const binding = pair.slice(pair.indexOf("=") + 1);
  expect(binding).toHaveLength(43);
  return binding;
}

function input(email: string, sub: string, now: number, cookie?: string) {
  return {
    redis,
    req: new Request("https://studio.test/api/auth/facebook/callback", {
      headers: cookie ? { cookie: `__Host-somic_email_confirm=${cookie}` } : undefined,
    }),
    profile: { sub, email, name: "Attacker-controlled profile name", emailVerified: false },
    email,
    stateRecord: { verifier: "mailbox", returnTo: "/projects" },
    now,
  };
}

function track(email: string, token: string | null): void {
  cleanupKeys.add(emailConfirmationEmailKey(email));
  if (token) cleanupKeys.add(emailConfirmationKey(sha256Hex(token)));
}

describe.skipIf(!redisAvailable)("email confirmation Lua scripts (real Redis)", () => {
  test("creates a pending record with TTL and keeps it byte-for-byte for the same browser during cooldown", async () => {
    const email = `confirm-${crypto.randomUUID()}@example.test`;
    const now = Date.now();
    const created = await createPendingEmailConfirmation(input(email, "100000000000101", now));
    track(email, created.token);
    expect(created.token).toHaveLength(43);
    const key = emailConfirmationKey(sha256Hex(created.token as string));
    const raw = await redis.get(key);
    const ttlBefore = await redis.pttl(key);
    expect(parseEmailConfirmationRecord(raw ?? "")).toEqual(created.record);
    expect(ttlBefore).toBeGreaterThan(0);

    const sameBrowser = await createPendingEmailConfirmation(
      input(email, created.record.sub, now + 1_000, bindingCookie(created.cookie)),
    );
    expect(sameBrowser).toMatchObject({ token: null, cookie: null, record: created.record });
    expect(await redis.get(key)).toBe(raw);
    const ttlAfter = await redis.pttl(key);
    expect(ttlAfter).toBeGreaterThan(0);
    expect(ttlAfter).toBeLessThanOrEqual(ttlBefore);
  });

  test("does not transfer sub A's record or binding to sub B's browser during cooldown", async () => {
    const email = `confirm-${crypto.randomUUID()}@example.test`;
    const now = Date.now();
    const planted = await createPendingEmailConfirmation(input(email, "100000000000111", now));
    track(email, planted.token);
    const tokenHash = sha256Hex(planted.token as string);
    const key = emailConfirmationKey(tokenHash);
    const plantedRaw = await redis.get(key);

    const victimAttempt = await createPendingEmailConfirmation(input(email, "100000000000112", now + 1_000));
    expect(victimAttempt).toMatchObject({ token: null, cookie: null, record: planted.record });
    expect(await redis.get(key)).toBe(plantedRaw);
    expect(await redis.get(emailConfirmationEmailKey(email))).toBe(tokenHash);

    const victimClick = await consumePendingEmailConfirmation(redis, tokenHash, "");
    expect(victimClick).toEqual({ status: "mismatch" });
    expect(await redis.get(key)).toBe(plantedRaw);
  });

  test("replaces an expired-cooldown record and deletes the old token", async () => {
    const email = `confirm-${crypto.randomUUID()}@example.test`;
    const now = Date.now();
    const first = await createPendingEmailConfirmation(input(email, "100000000000121", now));
    track(email, first.token);
    const replacement = await createPendingEmailConfirmation(input(email, "100000000000122", now + 60_001));
    track(email, replacement.token);
    expect(replacement.token).toHaveLength(43);
    expect(replacement.token).not.toBe(first.token);
    expect(await redis.get(emailConfirmationKey(sha256Hex(first.token as string)))).toBeNull();
    expect(await redis.get(emailConfirmationEmailKey(email))).toBe(sha256Hex(replacement.token as string));
  });

  test("delete removes its record but leaves a foreign email index alone", async () => {
    const email = `confirm-${crypto.randomUUID()}@example.test`;
    const created = await createPendingEmailConfirmation(input(email, "100000000000131", Date.now()));
    track(email, created.token);
    const tokenHash = sha256Hex(created.token as string);
    const foreignHash = "f".repeat(64);
    await redis.set(emailConfirmationEmailKey(email), foreignHash, "EX", 1800);
    await deletePendingEmailConfirmation(redis, created.record, tokenHash);
    expect(await redis.get(emailConfirmationKey(tokenHash))).toBeNull();
    expect(await redis.get(emailConfirmationEmailKey(email))).toBe(foreignHash);
  });

  test("atomic consume keeps the record on mismatch and returns it only on a matching binding", async () => {
    const email = `confirm-${crypto.randomUUID()}@example.test`;
    const created = await createPendingEmailConfirmation(input(email, "100000000000141", Date.now()));
    track(email, created.token);
    const tokenHash = sha256Hex(created.token as string);
    const key = emailConfirmationKey(tokenHash);
    const raw = await redis.get(key);
    if (!raw) throw new Error("email confirmation record was not created");
    expect(await consumePendingEmailConfirmation(redis, tokenHash, sha256Hex("wrong-binding"))).toEqual({
      status: "mismatch",
    });
    expect(await redis.get(key)).toBe(raw);
    expect(await consumePendingEmailConfirmation(redis, tokenHash, sha256Hex(bindingCookie(created.cookie)))).toEqual({
      status: "consumed",
      raw,
    });
    expect(await redis.get(key)).toBeNull();
  });

  test("atomic consume fails closed without deleting a malformed stored binding", async () => {
    const email = `confirm-${crypto.randomUUID()}@example.test`;
    const created = await createPendingEmailConfirmation(input(email, "100000000000151", Date.now()));
    track(email, created.token);
    const tokenHash = sha256Hex(created.token as string);
    const key = emailConfirmationKey(tokenHash);
    const malformed = JSON.stringify({ ...created.record, bindingHash: "not-a-hash" });
    await redis.set(key, malformed, "EX", 1800);
    expect(await consumePendingEmailConfirmation(redis, tokenHash, sha256Hex(bindingCookie(created.cookie)))).toEqual({
      status: "missing",
    });
    expect(await redis.get(key)).toBe(malformed);
  });
});
