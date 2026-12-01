import { createHash, randomBytes } from "node:crypto";
import type Redis from "ioredis";
import { isSecureCookieRequest, readHostCookie } from "@/api/auth-cookies.ts";
import { configuredAppOrigin } from "@/auth/auth-email.ts";
import { isValidEmail } from "@/auth/helpers.ts";
import { normalizeReturnTo, type OAuthProfile, type OAuthStateRecord } from "@/auth/oauth/oauth-core.ts";

export const EMAIL_CONFIRM_TTL_SECONDS = 30 * 60;
export const EMAIL_CONFIRM_COOLDOWN_MS = 60_000;
export const EMAIL_CONFIRM_COOKIE_NAME = "__Host-somic_email_confirm";
const LOCAL_EMAIL_CONFIRM_COOKIE_NAME = "somic_email_confirm";
const EMAIL_CONFIRM_RECORD_PREFIX = "oauth:email-confirm:";

const CREATE_PENDING_EMAIL_CONFIRMATION_SCRIPT = `
-- create-pending-email-confirmation-v2
local existing_hash = redis.call("GET", KEYS[1])
if existing_hash and string.len(existing_hash) == 64 and string.match(existing_hash, "^[0-9a-f]+$") then
  local existing_key = ARGV[1] .. existing_hash
  local existing_raw = redis.call("GET", existing_key)
  if existing_raw then
    local decoded_ok, existing = pcall(cjson.decode, existing_raw)
    if decoded_ok and existing.email == ARGV[8] and type(existing.createdAt) == "number"
      and tonumber(ARGV[5]) - existing.createdAt < tonumber(ARGV[6]) then
      if existing.provider == ARGV[9] and existing.sub == ARGV[10]
        and existing.bindingHash == ARGV[11] then
        return {0, existing_raw}
      end
      return {2, existing_raw}
    end
  end
  redis.call("DEL", existing_key)
end
redis.call("SET", KEYS[2], ARGV[3], "EX", ARGV[4])
redis.call("SET", KEYS[1], ARGV[2], "EX", ARGV[4])
return {1, ARGV[3]}
`;

const CONSUME_PENDING_EMAIL_CONFIRMATION_SCRIPT = `
-- consume-pending-email-confirmation-v1
local raw = redis.call("GET", KEYS[1])
if not raw then
  return {0}
end
local decoded_ok, record = pcall(cjson.decode, raw)
if not decoded_ok or type(record.bindingHash) ~= "string"
  or string.len(record.bindingHash) ~= 64
  or not string.match(record.bindingHash, "^[0-9a-f]+$") then
  return {0}
end
if record.bindingHash ~= ARGV[1] then
  return {2}
end
redis.call("DEL", KEYS[1])
return {1, raw}
`;

const DELETE_PENDING_EMAIL_CONFIRMATION_SCRIPT = `
-- delete-pending-email-confirmation-v1
redis.call("DEL", KEYS[1])
if redis.call("GET", KEYS[2]) == ARGV[1] then
  redis.call("DEL", KEYS[2])
end
return 1
`;

export interface EmailConfirmationRecord {
  v: 1;
  provider: "facebook";
  sub: string;
  email: string;
  name: string | null;
  returnTo: string;
  bindingHash: string;
  createdAt: number;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function emailConfirmationKey(tokenHash: string): string {
  return `${EMAIL_CONFIRM_RECORD_PREFIX}${tokenHash}`;
}

export function emailConfirmationEmailKey(email: string): string {
  return `oauth:email-confirm-email:${sha256Hex(email)}`;
}

export function isEmailConfirmationToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function parseEmailConfirmationRecord(raw: string): EmailConfirmationRecord | null {
  try {
    const record = JSON.parse(raw) as Partial<EmailConfirmationRecord>;
    return record.v === 1 &&
      record.provider === "facebook" &&
      typeof record.sub === "string" &&
      /^\d{1,32}$/.test(record.sub) &&
      typeof record.email === "string" &&
      record.email === record.email.trim().toLowerCase() &&
      isValidEmail(record.email) &&
      (typeof record.name === "string" || record.name === null) &&
      typeof record.returnTo === "string" &&
      record.returnTo === normalizeReturnTo(record.returnTo) &&
      typeof record.bindingHash === "string" &&
      /^[a-f0-9]{64}$/.test(record.bindingHash) &&
      typeof record.createdAt === "number" &&
      Number.isSafeInteger(record.createdAt) &&
      record.createdAt > 0
      ? (record as EmailConfirmationRecord)
      : null;
  } catch {
    return null;
  }
}

export function buildEmailConfirmationCookie(
  req: Request,
  binding: string,
  maxAge = EMAIL_CONFIRM_TTL_SECONDS,
): string {
  const secure = isSecureCookieRequest(req);
  const name = secure ? EMAIL_CONFIRM_COOKIE_NAME : LOCAL_EMAIL_CONFIRM_COOKIE_NAME;
  return `${name}=${binding}; HttpOnly${secure ? "; Secure" : ""}; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

export function readEmailConfirmationCookie(req: Request): string | null {
  return readHostCookie(req, EMAIL_CONFIRM_COOKIE_NAME, LOCAL_EMAIL_CONFIRM_COOKIE_NAME);
}

export function buildEmailConfirmationUrl(token: string): string | null {
  const origin = configuredAppOrigin();
  if (!origin) return null;
  // The fragment never leaves the browser, so the bearer reaches no server or edge log.
  const url = new URL("/confirm-email", origin);
  url.hash = new URLSearchParams({ token }).toString();
  return url.toString();
}

export async function createPendingEmailConfirmation(input: {
  redis: Redis;
  req: Request;
  profile: OAuthProfile;
  email: string;
  stateRecord: OAuthStateRecord;
  now?: number;
}): Promise<{ token: string | null; record: EmailConfirmationRecord; cookie: string | null }> {
  const now = input.now ?? Date.now();
  const indexKey = emailConfirmationEmailKey(input.email);
  const token = randomBytes(32).toString("base64url");
  const tokenHash = sha256Hex(token);
  const binding = randomBytes(32).toString("base64url");
  const record: EmailConfirmationRecord = {
    v: 1,
    provider: "facebook",
    sub: input.profile.sub,
    email: input.email,
    name: input.profile.name?.trim() || null,
    returnTo: normalizeReturnTo(input.stateRecord.returnTo),
    bindingHash: sha256Hex(binding),
    createdAt: now,
  };
  const recordKey = emailConfirmationKey(tokenHash);
  const requestBinding = readEmailConfirmationCookie(input.req);
  const result = (await input.redis.eval(
    CREATE_PENDING_EMAIL_CONFIRMATION_SCRIPT,
    2,
    indexKey,
    recordKey,
    EMAIL_CONFIRM_RECORD_PREFIX,
    tokenHash,
    JSON.stringify(record),
    String(EMAIL_CONFIRM_TTL_SECONDS),
    String(now),
    String(EMAIL_CONFIRM_COOLDOWN_MS),
    record.bindingHash,
    input.email,
    record.provider,
    record.sub,
    requestBinding ? sha256Hex(requestBinding) : "",
  )) as [number, string];
  if (result[0] !== 1) {
    const existing = parseEmailConfirmationRecord(result[1]);
    if (!existing) throw new Error("Redis returned an invalid email confirmation record");
    return { token: null, record: existing, cookie: null };
  }
  return { token, record, cookie: buildEmailConfirmationCookie(input.req, binding) };
}

export async function consumePendingEmailConfirmation(
  redis: Redis,
  tokenHash: string,
  presentedBindingHash: string,
): Promise<{ status: "missing" | "mismatch" } | { status: "consumed"; raw: string }> {
  const result = (await redis.eval(
    CONSUME_PENDING_EMAIL_CONFIRMATION_SCRIPT,
    1,
    emailConfirmationKey(tokenHash),
    presentedBindingHash,
  )) as [number, string?];
  if (result[0] === 2) return { status: "mismatch" };
  if (result[0] !== 1 || typeof result[1] !== "string") return { status: "missing" };
  return { status: "consumed", raw: result[1] };
}

export async function deletePendingEmailConfirmation(redis: Redis, record: EmailConfirmationRecord, tokenHash: string) {
  await redis.eval(
    DELETE_PENDING_EMAIL_CONFIRMATION_SCRIPT,
    2,
    emailConfirmationKey(tokenHash),
    emailConfirmationEmailKey(record.email),
    tokenHash,
  );
}
