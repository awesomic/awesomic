import { createHash } from "node:crypto";
import type Redis from "ioredis";
import { isConnectPublicPath } from "@/connect/public-paths.ts";
import {
  RUNTIME_RUNNER_HEARTBEAT_PATH,
  RUNTIME_RUNNER_TUNNEL_COMPLETE_PATH,
  RUNTIME_RUNNER_TUNNEL_POLL_PATH,
  RUNTIME_RUNNER_VERIFY_PATH,
} from "@/runtime/runner-bootstrap.ts";
import { extractBearerTokenCandidates } from "./middleware/auth.ts";
import { createRateLimiter, type PeekableRateLimiter, type RateLimiter } from "./middleware/rate-limit.ts";
import { pathMatchesRoutePattern } from "./route-registry.ts";
import { AD_CLICK_PATH, MARKETING_VISITOR_PATH } from "./routes/marketing-visitor.ts";
import { bypassesGlobalMutationRateLimit } from "./task-read-receipt-rate-limit.ts";
import { bypassesGlobalUploadMutationRateLimit } from "./upload-mutation-rate-limit.ts";

/** Writes a minute for one client IP without a credential, and for one signed-in session. */
const MUTATIONS_PER_MINUTE = 60;
/**
 * Writes a minute for every credential-carrying request from one IP together: twenty people
 * at the full per-session rate. It bounds what forged or rotated credentials can push through
 * one address while a room of real people behind one network keeps working.
 */
const CREDENTIALED_IP_MUTATIONS_PER_MINUTE = 1200;
/**
 * Marketing visitor requests a minute for one client IP, reads and posts together. The app
 * sends them on a landing that carries `?mkt_vid=` or a campaign, before anyone signs in, so
 * they get their own bucket: a burst of landings cannot spend the room's sign-in budget, and
 * a flood of visitor requests cannot lock out sign-in.
 */
const MARKETING_VISITOR_POSTS_PER_MINUTE = 60;
/**
 * Runner-protocol writes a minute for one verified server. Every RPC the worker
 * sends a runner costs it two writes (the long-poll that carries the request
 * and the completion), and seeding one turn's workspace is one RPC per file, so
 * the anonymous 60-a-minute bucket capped a runner at about 30 RPCs a minute
 * and stalled those pushes. Our config; raise it if a runner's bulk transfer
 * legitimately needs more.
 */
const RUNNER_PROTOCOL_WRITES_PER_MINUTE = 6000;
/** The runner's own control-plane writes, authenticated by its runner token in each handler. */
const RUNNER_PROTOCOL_MUTATION_PATHS: ReadonlySet<string> = new Set([
  RUNTIME_RUNNER_HEARTBEAT_PATH,
  RUNTIME_RUNNER_VERIFY_PATH,
  RUNTIME_RUNNER_TUNNEL_POLL_PATH,
  RUNTIME_RUNNER_TUNNEL_COMPLETE_PATH,
]);

export interface PreAuthMutationLimiters {
  /** Writes without a usable credential: one bucket per client IP. */
  mutation: RateLimiter;
  /** Read receipts: their own per-IP bucket, credential or not. */
  taskReadReceipt: RateLimiter;
  /** `GET` and `POST /marketing/visitor`: their own per-IP bucket, credential or not. */
  marketingVisitor: RateLimiter;
  /** Every credential-carrying write to a signed-in route from one IP. */
  credentialedIp: RateLimiter;
  /** One bucket per credential token. */
  session: PeekableRateLimiter;
  /** Runner-protocol writes: one bucket per verified runtime server id. */
  runnerProtocol: RateLimiter;
}

export function createPreAuthMutationLimiters(redis: Redis, taskReadReceipt: RateLimiter): PreAuthMutationLimiters {
  return {
    mutation: createRateLimiter(redis, { maxRequests: MUTATIONS_PER_MINUTE, windowSec: 60 }),
    taskReadReceipt,
    marketingVisitor: createRateLimiter(redis, {
      maxRequests: MARKETING_VISITOR_POSTS_PER_MINUTE,
      windowSec: 60,
      prefix: "rl:marketing-visitor:",
    }),
    credentialedIp: createRateLimiter(redis, {
      maxRequests: CREDENTIALED_IP_MUTATIONS_PER_MINUTE,
      windowSec: 60,
      prefix: "rl:credentialed-ip:",
    }),
    session: createRateLimiter(redis, { maxRequests: MUTATIONS_PER_MINUTE, windowSec: 60, prefix: "rl:session:" }),
    runnerProtocol: createRateLimiter(redis, {
      maxRequests: RUNNER_PROTOCOL_WRITES_PER_MINUTE,
      windowSec: 60,
      prefix: "rl:runner-protocol:",
    }),
  };
}

/** The proxy-written client address; Caddy overwrites client-supplied X-Forwarded-For. */
export function preAuthClientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? req.headers.get("x-real-ip") ?? "unknown";
}

/**
 * One opaque bucket key per distinct token `withAuth` will try. Auth falls through its
 * candidates, so every one is charged: a real session cannot shed its count by riding
 * beside a fresh forged bearer. The raw token never reaches Redis.
 */
function sessionRateLimitKeys(req: Request): string[] {
  return extractBearerTokenCandidates(req).map(({ token }) =>
    createHash("sha256").update(token).digest("hex").slice(0, 32),
  );
}

/**
 * The limit every mutation passes before routing. Without a credential — or on any route
 * that is not `access: "auth"` (login, signup, optional-auth, unmatched paths) — writes share
 * one per-IP bucket. A credential-carrying write to a signed-in route first reads, without
 * charging, each of its credentials' buckets and is refused if any is full, so one person's
 * sequential refused retries never spend the room's budget and fresh tokens riding beside a
 * spent one create no session keys. It is then charged to the loose per-IP backstop, and only
 * a write the backstop admits is charged to each credential: the backstop's single atomic
 * count caps the session keys one address can create per window, even for a concurrent burst.
 * The trade: writes one session sends concurrently all pass its read before any is counted, so
 * such a burst spends up to its in-flight count of the backstop even where the session then
 * refuses them. People behind one network do not block each other. A fresh forged credential
 * passes its own empty bucket and so is charged to the backstop; the route's own auth then
 * rejects it.
 * Read receipts keep their own per-IP bucket, which bounds invalid-token floods before the
 * session lookup, and so do the public marketing visitor routes, the visitor read included
 * (`MARKETING_VISITOR_PATH` and `AD_CLICK_PATH`, matched the way the router matches). Upload writes have their own bounds and the public
 * Connect OAuth/MCP endpoints apply their own per-client limits, so those skip this check.
 * Returns the 429 to send, or null.
 */
export async function checkPreAuthMutationRateLimit(
  req: Request,
  pathname: string,
  limiters: PreAuthMutationLimiters,
  requiresAuth: (req: Request) => boolean,
): Promise<Response | null> {
  const method = req.method;
  if (bypassesGlobalMutationRateLimit(method, pathname)) return limiters.taskReadReceipt.check(preAuthClientIp(req));
  if (
    ((method === "POST" || method === "GET") && pathMatchesRoutePattern(MARKETING_VISITOR_PATH, pathname)) ||
    (method === "POST" && pathMatchesRoutePattern(AD_CLICK_PATH, pathname))
  ) {
    return limiters.marketingVisitor.check(preAuthClientIp(req));
  }
  if (
    (method !== "POST" && method !== "PATCH" && method !== "DELETE") ||
    bypassesGlobalUploadMutationRateLimit(method, pathname) ||
    isConnectPublicPath(pathname)
  ) {
    return null;
  }

  // An exact runner-protocol path with a bearer is authenticated and budgeted
  // by its handler. Do not charge the shared room or derive a key from an
  // unverified token: forged tokens must all fall into the handler's IP backstop.
  // A bearer-less request stays here, so it is charged exactly once.
  if (RUNNER_PROTOCOL_MUTATION_PATHS.has(pathname) && /^Bearer\s+\S+/i.test(req.headers.get("authorization") ?? "")) {
    return null;
  }

  const ip = preAuthClientIp(req);
  const sessionKeys = sessionRateLimitKeys(req);
  if (sessionKeys.length === 0 || !requiresAuth(req)) return limiters.mutation.check(ip);

  // Read, not charged: a retry its own session already refuses must not spend the room's
  // shared budget, or one person's retries would 429 everyone. Concurrent writes from one
  // session all pass this read, so only sequential retries are kept off the room's count.
  for (const key of sessionKeys) {
    const spent = await limiters.session.peek(key);
    if (spent) return spent;
  }
  // The room's count is one atomic increment, so it admits at most its ceiling however many
  // writes are in flight; only an admitted write creates session keys.
  const full = await limiters.credentialedIp.check(ip);
  if (full) return full;
  for (const key of sessionKeys) {
    const limited = await limiters.session.check(key);
    if (limited) return limited;
  }
  return null;
}
