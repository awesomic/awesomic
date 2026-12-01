import { ValidationError } from "@/shared/errors.ts";

export type RouteAccess = "public" | "auth" | "optional-auth" | "raw";
export type HttpMethod = "DELETE" | "GET" | "HEAD" | "PATCH" | "POST" | "PUT";

export interface RouteRequestContext {
  method: string;
  pathname: string;
  req?: Request;
}

export interface RouteContext<TAuthContext = unknown> {
  auth?: TAuthContext;
  params: Record<string, string>;
  pathname: string;
}

export type RouteHandler<TAuthContext = unknown> = (
  req: Request,
  ctx: RouteContext<TAuthContext>,
) => Promise<Response> | Response;

export interface RouteEntry<TAuthContext = unknown> {
  id: string;
  access: RouteAccess;
  handler: RouteHandler<TAuthContext>;
  method?: HttpMethod | HttpMethod[];
  path?: string;
  when?: (ctx: RouteRequestContext) => boolean;
}

export interface RouteMatch<TAuthContext = unknown> {
  entry: RouteEntry<TAuthContext>;
  params: Record<string, string>;
}

export interface RouteDispatcher<TAuthContext = unknown> {
  handle(req: Request): Promise<Response | null>;
  isPublicRequest(req: Request): boolean;
  /** Whether the matched route is `access: "auth"` — its handler rejects a credential it cannot verify. */
  requiresAuth(req: Request): boolean;
}

export interface RouteDispatcherOptions<TAuthContext = unknown> {
  entries: Array<RouteEntry<TAuthContext> | false | null | undefined>;
  hasAuthCredential: (req: Request) => boolean;
  requireAuth: boolean;
  unauthorizedResponse: () => Response;
  withErrorHandler?: (
    handler: (req: Request) => Promise<Response | null>,
  ) => (req: Request) => Promise<Response | null>;
  /** Called once per matched request with its route template label and handler time. */
  onRouteTiming?: (route: string, durationMs: number) => void;
  /** Called as a matched request starts; the returned function runs once it ends. */
  onRouteStart?: (route: string) => () => void;
  /**
   * Last word before a matched route's handler runs: return a Response to
   * refuse the request, or null to let the handler answer. Runs after the
   * credential check, so it never sees a request that check already turned away.
   */
  admitMatchedRequest?: (req: Request, entry: RouteEntry<TAuthContext>) => Promise<Response | null>;
  /**
   * The same policy's second half, for handlers that resolve their own resource
   * and were deferred to. Installed from the same wiring decision as
   * `admitMatchedRequest`, so the rule cannot exist in one half and not the
   * other.
   */
  admitMatchedResource?: AdmitForResource;
}

const KNOWN_METHODS: ReadonlySet<string> = new Set(["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]);

/**
 * Stable, privacy-safe label for a matched route: the method plus the static
 * path template with param constraints dropped (`GET /projects/:projectId`),
 * or the entry id for predicate-matched entries. Never contains a raw path
 * segment, id, or query string from the request.
 */
export function routeTemplateLabel(entry: Pick<RouteEntry, "id" | "path">, method: string): string {
  const template = entry.path ? entry.path.replace(/\((?:uuid|segment)\)/g, "") : `[${entry.id}]`;
  // Method-less entries match any method; an arbitrary client method must not mint new keys.
  const label = KNOWN_METHODS.has(method) ? method : "OTHER";
  return `${label} ${template}`;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEGMENT_PATTERN = /^[^/]+$/;
const CONSTRAINTS = {
  segment: SEGMENT_PATTERN,
  uuid: UUID_PATTERN,
} as const;

type ConstraintName = keyof typeof CONSTRAINTS;

export function matchRouteEntries<TAuthContext>(
  entries: Array<RouteEntry<TAuthContext> | false | null | undefined>,
  ctx: RouteRequestContext,
): RouteMatch<TAuthContext> | null {
  for (const entry of entries) {
    if (!entry) continue;
    const match = matchRouteEntry(entry, ctx);
    if (match) return match;
  }
  return null;
}

export function matchRouteEntry<TAuthContext>(
  entry: RouteEntry<TAuthContext>,
  ctx: RouteRequestContext,
): RouteMatch<TAuthContext> | null {
  if (!matchesMethod(entry, ctx.method)) return null;
  if (entry.path) {
    const params = matchPathPattern(entry.path, ctx.pathname);
    if (!params) return null;
    if (entry.when && !entry.when(ctx)) return null;
    return { entry, params };
  }
  if (entry.when?.(ctx)) return { entry, params: {} };
  return null;
}

/** Applies a plan verdict against a resource's resolved team. */
export type AdmitForResource = (req: Request, teamId: string) => Promise<Response | null>;

/**
 * What the dispatcher decided about this request before the handler ran.
 *
 * Set before the pre-handler hooks, because a hook may *defer* a decision to the
 * handler on the grounds that the handler is the only place with the answer —
 * and the handler still needs to apply the same policy it was handed, against
 * the resource it actually resolved.
 *
 * `admitForResource` travels with the entry on purpose. A policy that switches
 * on with billing has to switch off the same way in both halves, or a
 * deployment with billing off silently keeps half the rule. The one place that
 * decides whether the policy exists is the one place that builds it, so the two
 * halves cannot drift apart in wiring.
 */
const MATCHED_ENTRY = new WeakMap<Request, { entry: RouteEntry<never>; admitForResource?: AdmitForResource }>();

/** The id of the route the dispatcher matched for this request, if any. */
export function matchedRouteId(req: Request): string | null {
  return MATCHED_ENTRY.get(req)?.entry.id ?? null;
}

/**
 * The deferred half of this request's admission policy, or null when the
 * deployment installed no such policy at all.
 */
export function matchedResourceAdmitter(req: Request): AdmitForResource | null {
  return MATCHED_ENTRY.get(req)?.admitForResource ?? null;
}

export function createRouteDispatcher<TAuthContext = unknown>(
  options: RouteDispatcherOptions<TAuthContext>,
): RouteDispatcher<TAuthContext> {
  const entries = options.entries.filter(Boolean) as RouteEntry<TAuthContext>[];
  const unwired = entries.filter((entry) => typeof entry.handler !== "function").map((entry) => entry.id);
  if (unwired.length > 0) {
    throw new Error(`Route entries without a handler: ${unwired.join(", ")}`);
  }

  async function dispatch(req: Request): Promise<Response | null> {
    const url = new URL(req.url);
    const match = matchRouteEntries(entries, { method: req.method, pathname: url.pathname, req });
    if (!match) return null;

    if (options.requireAuth && match.entry.access === "auth" && !options.hasAuthCredential(req)) {
      return options.unauthorizedResponse();
    }

    // Before the pre-handler hooks, so a handler that has to make the same
    // decision they just deferred on can find out which route it is serving.
    MATCHED_ENTRY.set(req, {
      entry: match.entry as unknown as RouteEntry<never>,
      admitForResource: options.admitMatchedResource,
    });

    const refusal = await options.admitMatchedRequest?.(req, match.entry);
    if (refusal) return refusal;

    const label = routeTemplateLabel(match.entry, req.method);
    const ended = options.onRouteStart?.(label);
    const startedAt = performance.now();
    try {
      return await match.entry.handler(req, { params: match.params, pathname: url.pathname });
    } finally {
      ended?.();
      options.onRouteTiming?.(label, performance.now() - startedAt);
    }
  }

  return {
    isPublicRequest(req: Request): boolean {
      const url = new URL(req.url);
      const match = matchRouteEntries(entries, { method: req.method, pathname: url.pathname, req });
      return match?.entry.access === "public" || match?.entry.access === "raw";
    },
    requiresAuth(req: Request): boolean {
      try {
        const url = new URL(req.url);
        return matchRouteEntries(entries, { method: req.method, pathname: url.pathname, req })?.entry.access === "auth";
      } catch {
        // A path the matcher rejects (bad percent-escape) is never treated as a signed-in route.
        return false;
      }
    },
    handle: options.withErrorHandler ? options.withErrorHandler(dispatch) : dispatch,
  };
}

function matchesMethod<TAuthContext>(entry: RouteEntry<TAuthContext>, method: string): boolean {
  if (!entry.method) return true;
  if (Array.isArray(entry.method)) return entry.method.includes(method as HttpMethod);
  return entry.method === method;
}

/**
 * Whether the router would dispatch `pathname` to a route declared with `pattern`. A guard that
 * keys on route paths must ask this rather than compare strings: the router ignores leading and
 * trailing slashes, so `/auth/login/` and `//auth/login` reach `/auth/login`.
 */
export function pathMatchesRoutePattern(pattern: string, pathname: string): boolean {
  return matchPathPattern(pattern, pathname) !== null;
}

function matchPathPattern(pattern: string, pathname: string): Record<string, string> | null {
  const patternSegments = splitPath(pattern);
  const pathSegments = splitPath(pathname);
  if (patternSegments.length !== pathSegments.length) return null;

  const params: Record<string, string> = {};
  for (let i = 0; i < patternSegments.length; i += 1) {
    const expected = patternSegments[i] ?? "";
    const actual = pathSegments[i] ?? "";
    if (!expected.startsWith(":")) {
      if (expected !== actual) return null;
      continue;
    }

    const parsed = parseParamSegment(expected);
    if (!parsed) return null;
    if (!parsed.constraint.test(actual)) return null;
    params[parsed.name] = decodeParamSegment(parsed.name, actual);
  }

  return params;
}

/**
 * Decode one matched path segment.
 *
 * `decodeURIComponent` throws a bare `URIError` on an invalid escape such as
 * `%zz`. Untyped, that shapes into a 500 — the wrong answer for a malformed
 * request — and because matching runs before the dispatcher's auth check it is
 * reachable without credentials. Fail as a typed 400 instead. The offending
 * value is deliberately not echoed back; only the parameter name is.
 */
function decodeParamSegment(name: string, value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ValidationError(`Invalid percent-encoding in path parameter "${name}"`, {
      [name]: "invalid percent-encoding",
    });
  }
}

function splitPath(path: string): string[] {
  if (path === "/") return [];
  return path.replace(/^\/+|\/+$/g, "").split("/");
}

function parseParamSegment(segment: string): { name: string; constraint: RegExp } | null {
  const match = segment.match(/^:([A-Za-z][A-Za-z0-9_]*)(?:\((uuid|segment)\))?$/);
  if (!match) return null;
  const name = match[1];
  const constraintName = (match[2] ?? "segment") as ConstraintName;
  const constraint = CONSTRAINTS[constraintName];
  return name && constraint ? { name, constraint } : null;
}
