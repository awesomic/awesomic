/**
 * QR code sign-in.
 *
 * A device that is already signed in (the approver) signs another device (the
 * requester) in. The approver always decides, by typing the two-digit number the
 * requester shows: one try, a wrong number or Deny kills the request. A QR code
 * or link alone never signs anyone in.
 *
 * Two directions:
 * - Request: the requester shows `<page origin>/qr#r.<code>` (the page builds the link); the approver scans it and
 *   approves with `code` + number.
 * - Offer: the approver shows `<page origin>/qr#o.<code>`; the requester claims it, which
 *   creates a request linked to the offer. The owner's status poll then hands the
 *   owner (and only the owner) the approve code for that request.
 *
 * POST /auth/qr/requests                 public   new request
 * POST /auth/qr/requests/claim           public   claim an offer code (single use)
 * GET  /auth/qr/requests/:id             public   status, `X-QR-Poll-Secret` header
 * POST /auth/qr/requests/:id/complete    public   session-issuing, single use
 * POST /auth/qr/approvals/inspect        auth     what an approve code would approve
 * POST /auth/qr/approvals                auth     approve or deny (single use)
 * POST /auth/qr/offers                   auth     new offer (10 per 10 min per user)
 * POST /auth/qr/offers/inspect           public   whose offer a code is
 * GET  /auth/qr/offers/:id               auth     owner's offer status
 *
 * State lives in Redis only, under `qr:<PUBLIC_APP_URL origin>:`, so Studio and
 * Super sharing a Redis never read each other's codes. Only sha256 hex of codes
 * and poll secrets is stored. Request bodies are read with `readSensitiveJsonBody`
 * so no body fingerprint is logged.
 */

import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type Redis from "ioredis";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { createRateLimiter } from "@/api/middleware/rate-limit.ts";
import { preAuthClientIp } from "@/api/pre-auth-mutation-rate-limit.ts";
import { jsonResponse, readSensitiveJsonBody } from "@/api/utils.ts";
import { deviceLabelFromUserAgent } from "@/auth/qr-device-label.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  WorkerError,
} from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";

export const QR_LOGIN_TTL_MS = 120_000;
export const QR_LOGIN_READY_TTL_MS = 60_000;
export const QR_LOGIN_OFFER_LIMIT = 10;
export const QR_LOGIN_OFFER_WINDOW_SEC = 600;
/** Public request starts (show a code, claim an offer) per client IP, shared by both routes. */
export const QR_LOGIN_REQUEST_LIMIT = 20;
export const QR_LOGIN_REQUEST_WINDOW_SEC = 60;
/** The requester's poll secret travels in this header on the status read. Mirrored by the UI client. */
export const QR_POLL_SECRET_HEADER = "X-QR-Poll-Secret";
/** The session-issuing route; listed in `SESSION_ISSUING_PATHS` with this exact spelling. */
export const QR_LOGIN_COMPLETE_PATH = "/auth/qr/requests/:id/complete";

export const QR_LOGIN_PATHS = {
  requests: "/auth/qr/requests",
  claim: "/auth/qr/requests/claim",
  // `:id` is unconstrained so the guard pattern equals the route; handlers 404 a non-UUID id.
  request: "/auth/qr/requests/:id",
  complete: QR_LOGIN_COMPLETE_PATH,
  approvalsInspect: "/auth/qr/approvals/inspect",
  approvals: "/auth/qr/approvals",
  offers: "/auth/qr/offers",
  offersInspect: "/auth/qr/offers/inspect",
  offer: "/auth/qr/offers/:id",
} as const;

/** The two QR payload kinds: `r` = a requester's code, `o` = an approver's offer. */
const QR_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const REQUEST_STATUSES = ["pending", "approved", "denied"] as const;
type StoredRequestStatus = (typeof REQUEST_STATUSES)[number];

/** 32 random bytes, base64url (43 chars): QR codes and poll secrets. */
export function mintQrSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** The two-digit number the approver must type: 10–99, uniform. */
export function drawQrMatchNumber(): number {
  return randomInt(10, 100);
}

export function qrLoginKeys(appOrigin: string) {
  const prefix = `qr:${new URL(appOrigin).origin}:`;
  return {
    prefix,
    request: (requestId: string) => `${prefix}req:${requestId}`,
    approve: (codeHash: string) => `${prefix}approve:${codeHash}`,
    offer: (offerId: string) => `${prefix}offer:${offerId}`,
    offerCode: (codeHash: string) => `${prefix}offercode:${codeHash}`,
    ready: (requestId: string) => `${prefix}ready:${requestId}`,
    approveMinted: (requestId: string) => `${prefix}approve-minted:${requestId}`,
    offerRatePrefix: `${prefix}offer-rate:`,
    requestRatePrefix: `${prefix}req-rate:`,
  };
}

interface RequestRecord {
  pollHash: string;
  number: number;
  deviceLabel: string;
  createdAt: number;
  expiresAt: number;
  status: StoredRequestStatus;
  offerOwnerUserId: string | null;
}

interface OfferRecord {
  userId: string;
  expiresAt: number;
  requestId: string | null;
}

interface ReadyRecord {
  userId: string;
  approverSessionId: string;
}

function asObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isString = (value: unknown): value is string => typeof value === "string";
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === "string";
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function parseRequestRecord(raw: string | null): RequestRecord | null {
  const o = asObject(raw);
  if (!o) return null;
  const { pollHash, number, deviceLabel, createdAt, expiresAt, status, offerOwnerUserId } = o;
  if (!isString(pollHash) || !isFiniteNumber(number) || !isString(deviceLabel)) return null;
  if (!isFiniteNumber(createdAt) || !isFiniteNumber(expiresAt) || !isNullableString(offerOwnerUserId)) return null;
  if (!REQUEST_STATUSES.includes(status as StoredRequestStatus)) return null;
  return {
    pollHash,
    number,
    deviceLabel,
    createdAt,
    expiresAt,
    status: status as StoredRequestStatus,
    offerOwnerUserId,
  };
}

function parseOfferRecord(raw: string | null): OfferRecord | null {
  const o = asObject(raw);
  if (!o) return null;
  const { userId, expiresAt, requestId } = o;
  if (!isString(userId) || !isFiniteNumber(expiresAt) || !isNullableString(requestId)) return null;
  return { userId, expiresAt, requestId };
}

function parseReadyRecord(raw: string | null): ReadyRecord | null {
  const o = asObject(raw);
  if (!o || !isString(o.userId) || !isString(o.approverSessionId)) return null;
  return { userId: o.userId, approverSessionId: o.approverSessionId };
}

function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function parseCode(value: unknown, field = "code"): string {
  if (typeof value !== "string" || !QR_CODE_PATTERN.test(value)) {
    throw new ValidationError(`Invalid ${field}`, { [field]: "must be a QR sign-in code" });
  }
  return value;
}

/** The `:id` of `/auth/qr/<requests|offers>/:id[/…]` (the fourth path segment), when it is a UUID. */
function pathId(req: Request): string | null {
  const id = new URL(req.url).pathname.split("/").filter(Boolean)[3] ?? "";
  return isValidUUID(id) ? id : null;
}

function refuseImpersonation(ctx: AuthContext): void {
  if (ctx.impersonatedByUserId) {
    throw new ForbiddenError("QR sign-in is not available while impersonating");
  }
}

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

/** The one 404 for an unknown, expired, or not-yours request — callers cannot tell them apart. */
const requestNotFound = () => new NotFoundError("Sign-in request", "unknown or expired");
const codeNotFound = () => new NotFoundError("QR code", "unknown or expired");

export interface QrLoginDeps {
  pool: Pick<PgPool, "query">;
  redis: Redis;
  /** `PUBLIC_APP_URL` origin: the Redis key namespace, so Studio and Super never share codes. */
  appOrigin: string;
  /** The canonical session issuer from `createAuthHandlers` — the same response as password login. */
  issueSession: (req: Request, userId: string) => Promise<Response>;
  now?: () => number;
}

export function createQrLoginHandlers(deps: QrLoginDeps) {
  const { pool, redis, issueSession } = deps;
  const origin = new URL(deps.appOrigin).origin;
  const keys = qrLoginKeys(origin);
  const now = deps.now ?? Date.now;
  const offerRateLimiter = createRateLimiter(redis, {
    maxRequests: QR_LOGIN_OFFER_LIMIT,
    windowSec: QR_LOGIN_OFFER_WINDOW_SEC,
    prefix: keys.offerRatePrefix,
  });
  // The two public routes each write Redis keys for the request TTL; this bounds that per client.
  const requestRateLimiter = createRateLimiter(redis, {
    maxRequests: QR_LOGIN_REQUEST_LIMIT,
    windowSec: QR_LOGIN_REQUEST_WINDOW_SEC,
    prefix: keys.requestRatePrefix,
  });

  /**
   * Writes a value that expires at its own `expiresAt`; one already past it is not written.
   * A string (an id pointer) is stored as is, a record as JSON.
   */
  async function putUntil(key: string, value: string | object, expiresAt: number): Promise<void> {
    const ttl = Math.ceil(expiresAt - now());
    if (ttl > 0) await redis.set(key, typeof value === "string" ? value : JSON.stringify(value), "PX", ttl);
  }

  async function loadRequest(requestId: string): Promise<RequestRecord | null> {
    const record = parseRequestRecord(await redis.get(keys.request(requestId)));
    return record && record.expiresAt > now() ? record : null;
  }

  async function loadOffer(offerId: string): Promise<OfferRecord | null> {
    const record = parseOfferRecord(await redis.get(keys.offer(offerId)));
    return record && record.expiresAt > now() ? record : null;
  }

  /** The request a poll secret proves, or the shared 404. */
  async function loadPolledRequest(requestId: string | null, pollSecret: unknown): Promise<RequestRecord> {
    if (!requestId || typeof pollSecret !== "string" || pollSecret.length === 0 || pollSecret.length > 128) {
      throw requestNotFound();
    }
    const record = await loadRequest(requestId);
    if (!record || !hashesEqual(record.pollHash, sha256Hex(pollSecret))) throw requestNotFound();
    return record;
  }

  async function createRequestRecord(req: Request, offerOwnerUserId: string | null) {
    const requestId = randomUUID();
    const pollSecret = mintQrSecret();
    const createdAt = now();
    const record: RequestRecord = {
      pollHash: sha256Hex(pollSecret),
      number: drawQrMatchNumber(),
      deviceLabel: deviceLabelFromUserAgent(req.headers.get("user-agent")),
      createdAt,
      expiresAt: createdAt + QR_LOGIN_TTL_MS,
      status: "pending",
      offerOwnerUserId,
    };
    await putUntil(keys.request(requestId), record, record.expiresAt);
    return { requestId, pollSecret, record };
  }

  /** The approver's live, non-impersonated session row — the session a QR sign-in hangs off. */
  async function approverSessionId(ctx: AuthContext): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `SELECT id FROM sessions
        WHERE user_id = $1 AND token = $2 AND expires_at > now() AND impersonated_by_user_id IS NULL`,
      [ctx.userId, ctx.sessionToken],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new UnauthorizedError("Invalid or expired session");
    return id;
  }

  /** POST /auth/qr/requests */
  async function createRequest(req: Request): Promise<Response> {
    const limited = await requestRateLimiter.check(preAuthClientIp(req));
    if (limited) return limited;
    const { requestId, pollSecret, record } = await createRequestRecord(req, null);
    const code = mintQrSecret();
    await putUntil(keys.approve(sha256Hex(code)), requestId, record.expiresAt);
    return noStore(
      jsonResponse(
        {
          request_id: requestId,
          poll_secret: pollSecret,
          code,
          number: record.number,
          expires_at: new Date(record.expiresAt).toISOString(),
        },
        201,
      ),
    );
  }

  /** POST /auth/qr/requests/claim — single use: the offer code key is consumed with GETDEL. */
  async function claimOffer(req: Request): Promise<Response> {
    // Before the code is read, so a limited claim does not consume the offer.
    const limited = await requestRateLimiter.check(preAuthClientIp(req));
    if (limited) return limited;
    const body = await readSensitiveJsonBody(req);
    const code = parseCode(body.code);
    const offerId = await redis.getdel(keys.offerCode(sha256Hex(code)));
    const offer = offerId ? await loadOffer(offerId) : null;
    if (!offerId || !offer || offer.requestId) throw codeNotFound();

    const { requestId, pollSecret, record } = await createRequestRecord(req, offer.userId);
    // The offer lives as long as the request it now carries, so the owner's poll can reach it.
    await putUntil(keys.offer(offerId), { ...offer, requestId, expiresAt: record.expiresAt }, record.expiresAt);
    return noStore(
      jsonResponse(
        {
          request_id: requestId,
          poll_secret: pollSecret,
          number: record.number,
          expires_at: new Date(record.expiresAt).toISOString(),
        },
        201,
      ),
    );
  }

  /**
   * GET /auth/qr/requests/:id — once approved, also names the approving account, so the
   * waiting device can ask "Sign in as …?" before any session exists: only `complete`,
   * called on Continue, issues one. The poll secret already proves this is that device.
   */
  async function getRequestStatus(req: Request): Promise<Response> {
    const requestId = pathId(req);
    const record = await loadPolledRequest(requestId, req.headers.get(QR_POLL_SECRET_HEADER));
    if (record.status !== "approved" || !requestId) return noStore(jsonResponse({ status: record.status }));
    const ready = parseReadyRecord(await redis.get(keys.ready(requestId)));
    const account = ready
      ? (
          await pool.query<{ email: string; name: string | null }>(
            `SELECT email, name FROM users WHERE id = $1 AND disabled = FALSE`,
            [ready.userId],
          )
        ).rows[0]
      : undefined;
    return noStore(
      jsonResponse({
        status: record.status,
        ...(account ? { account: { email: account.email, name: account.name ?? "" } } : {}),
      }),
    );
  }

  /** POST /auth/qr/requests/:id/complete — issues the session exactly like password login. */
  async function completeRequest(req: Request): Promise<Response> {
    const requestId = pathId(req);
    const body = await readSensitiveJsonBody(req);
    const record = await loadPolledRequest(requestId, body.poll_secret);
    if (record.status !== "approved" || !requestId) throw new ConflictError("Sign-in request is not approved");

    const ready = parseReadyRecord(await redis.get(keys.ready(requestId)));
    if (!ready) throw requestNotFound();

    // Checked before the approval is spent, so a blip in this check leaves it usable for a retry.
    // The approving device must still be signed in: signing it out cancels a sign-in it approved.
    const session = await pool.query(
      `SELECT 1 FROM sessions
        WHERE id = $1 AND user_id = $2 AND expires_at > now() AND impersonated_by_user_id IS NULL`,
      [ready.approverSessionId, ready.userId],
    );
    if (session.rows.length === 0) {
      await redis.del(keys.ready(requestId), keys.request(requestId));
      throw new WorkerError("The approving device is no longer signed in", "QR_LOGIN_APPROVER_SIGNED_OUT", 410);
    }
    // Single use: only the caller that consumes the ready key gets a session.
    if (!(await redis.getdel(keys.ready(requestId)))) throw requestNotFound();
    await redis.del(keys.request(requestId));
    return noStore(await issueSession(req, ready.userId));
  }

  /** The pending request an approve code points at, without consuming the code. */
  async function peekApproval(code: string, ctx: AuthContext): Promise<RequestRecord> {
    const requestId = await redis.get(keys.approve(sha256Hex(code)));
    const record = requestId ? await loadRequest(requestId) : null;
    if (!record || record.status !== "pending") throw codeNotFound();
    if (record.offerOwnerUserId && record.offerOwnerUserId !== ctx.userId) {
      throw new ForbiddenError("This sign-in code belongs to another account");
    }
    return record;
  }

  /** POST /auth/qr/approvals/inspect */
  async function inspectApproval(req: Request, ctx: AuthContext): Promise<Response> {
    refuseImpersonation(ctx);
    const body = await readSensitiveJsonBody(req);
    const record = await peekApproval(parseCode(body.code), ctx);
    return noStore(
      jsonResponse({
        device_label: record.deviceLabel,
        created_at: new Date(record.createdAt).toISOString(),
      }),
    );
  }

  /**
   * POST /auth/qr/approvals — single use: the approve code is consumed with GETDEL
   * before the decision. `number: null` denies; a wrong number denies (one try). An
   * offer-linked request approved by anyone but the offer owner is denied too
   * (fail closed: the code only ever reached the owner, so another account holding
   * it means it leaked) and answered 403.
   */
  async function decideApproval(req: Request, ctx: AuthContext): Promise<Response> {
    refuseImpersonation(ctx);
    const body = await readSensitiveJsonBody(req);
    const code = parseCode(body.code);
    const number = body.number;
    if (number !== null && !(Number.isInteger(number) && (number as number) >= 10 && (number as number) <= 99)) {
      throw new ValidationError("Invalid number", { number: "must be a two-digit number or null" });
    }
    const sessionId = await approverSessionId(ctx);

    const requestId = await redis.getdel(keys.approve(sha256Hex(code)));
    const record = requestId ? await loadRequest(requestId) : null;
    if (!requestId || !record || record.status !== "pending") throw codeNotFound();

    const ownerMismatch = record.offerOwnerUserId !== null && record.offerOwnerUserId !== ctx.userId;
    const approved = !ownerMismatch && number === record.number;
    if (approved) {
      const expiresAt = now() + QR_LOGIN_READY_TTL_MS;
      const ready: ReadyRecord = { userId: ctx.userId, approverSessionId: sessionId };
      await putUntil(keys.ready(requestId), ready, expiresAt);
      await putUntil(keys.request(requestId), { ...record, status: "approved", expiresAt }, expiresAt);
    } else {
      await putUntil(keys.request(requestId), { ...record, status: "denied" }, record.expiresAt);
    }
    if (ownerMismatch) throw new ForbiddenError("This sign-in code belongs to another account");
    return noStore(jsonResponse({ status: approved ? "approved" : "denied" }));
  }

  /** POST /auth/qr/offers */
  async function createOffer(_req: Request, ctx: AuthContext): Promise<Response> {
    refuseImpersonation(ctx);
    // A signed-out or impersonated session must not mint an offer, nor spend the owner's budget.
    await approverSessionId(ctx);
    const limited = await offerRateLimiter.check(ctx.userId);
    if (limited) return limited;

    const offerId = randomUUID();
    const code = mintQrSecret();
    const expiresAt = now() + QR_LOGIN_TTL_MS;
    const offer: OfferRecord = { userId: ctx.userId, expiresAt, requestId: null };
    await putUntil(keys.offer(offerId), offer, expiresAt);
    await putUntil(keys.offerCode(sha256Hex(code)), offerId, expiresAt);
    return noStore(
      jsonResponse(
        {
          offer_id: offerId,
          code,
          expires_at: new Date(expiresAt).toISOString(),
        },
        201,
      ),
    );
  }

  /** POST /auth/qr/offers/inspect — names the offer's account before the requester claims it. */
  async function inspectOffer(req: Request): Promise<Response> {
    const body = await readSensitiveJsonBody(req);
    const offerId = await redis.get(keys.offerCode(sha256Hex(parseCode(body.code))));
    const offer = offerId ? await loadOffer(offerId) : null;
    if (!offer || offer.requestId) throw codeNotFound();
    const user = await pool.query<{ email: string; name: string | null }>(
      `SELECT email, name FROM users WHERE id = $1 AND disabled = FALSE`,
      [offer.userId],
    );
    const row = user.rows[0];
    if (!row) throw codeNotFound();
    return noStore(jsonResponse({ email: row.email, name: row.name ?? "" }));
  }

  /** GET /auth/qr/offers/:id — the owner's view: waiting, claimed (with the approve code once), or expired. */
  async function getOfferStatus(req: Request, ctx: AuthContext): Promise<Response> {
    refuseImpersonation(ctx);
    const offerId = pathId(req);
    const offer = offerId ? await loadOffer(offerId) : null;
    if (!offerId || !offer || offer.userId !== ctx.userId) return noStore(jsonResponse({ status: "expired" }));
    if (!offer.requestId) return noStore(jsonResponse({ status: "waiting" }));

    const record = await loadRequest(offer.requestId);
    if (!record) return noStore(jsonResponse({ status: "expired" }));
    // The approve code is minted once, on the first owner read after the claim (SET NX on a
    // per-request marker), so two polling tabs can never hold two live codes. Redis keeps
    // only its hash; later reads report the claim without a code.
    const ttl = Math.ceil(record.expiresAt - now());
    const first =
      record.status === "pending" &&
      ttl > 0 &&
      (await redis.set(keys.approveMinted(offer.requestId), "1", "PX", ttl, "NX")) === "OK";
    if (!first) return noStore(jsonResponse({ status: "claimed", device_label: record.deviceLabel }));
    const approveCode = mintQrSecret();
    await putUntil(keys.approve(sha256Hex(approveCode)), offer.requestId, record.expiresAt);
    return noStore(jsonResponse({ status: "claimed", device_label: record.deviceLabel, approve_code: approveCode }));
  }

  return {
    createRequest,
    claimOffer,
    getRequestStatus,
    completeRequest,
    inspectApproval,
    decideApproval,
    createOffer,
    inspectOffer,
    getOfferStatus,
  };
}

/**
 * The QR sign-in handlers wrapped for the route table — public ones with errors only,
 * approver ones with auth — as the route-scope names `server-route-sign-in-entries.ts` reads.
 */
export function createQrLoginRoutes(
  deps: QrLoginDeps,
  wrap: {
    withErrorHandler: (handler: (req: Request) => Promise<Response>) => (req: Request) => Promise<Response>;
    withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
  },
) {
  const h = createQrLoginHandlers(deps);
  const { withErrorHandler, withAuth } = wrap;
  return {
    wrappedQrLoginCreateRequest: withErrorHandler(h.createRequest),
    wrappedQrLoginClaimOffer: withErrorHandler(h.claimOffer),
    wrappedQrLoginRequestStatus: withErrorHandler(h.getRequestStatus),
    wrappedQrLoginComplete: withErrorHandler(h.completeRequest),
    wrappedQrLoginInspectApproval: withErrorHandler(withAuth(h.inspectApproval)),
    wrappedQrLoginDecideApproval: withErrorHandler(withAuth(h.decideApproval)),
    wrappedQrLoginCreateOffer: withErrorHandler(withAuth(h.createOffer)),
    wrappedQrLoginInspectOffer: withErrorHandler(h.inspectOffer),
    wrappedQrLoginOfferStatus: withErrorHandler(withAuth(h.getOfferStatus)),
  };
}
