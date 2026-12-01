import { extractSessionCookieToken } from "./auth-cookies.ts";

export { createWaitlistHandler } from "./waitlist-handler.ts";

export function hasAuthCredential(req: Request): boolean {
  const authHeader = req.headers.get("Authorization");
  const hasBearerToken = authHeader?.startsWith("Bearer ");
  // SSE / file-download links carry the bearer as an `access_token` query param
  // because EventSource and <a download> can't set Authorization headers.
  const hasAccessToken = Boolean(new URL(req.url).searchParams.get("access_token")?.trim());
  return Boolean(hasBearerToken || hasAccessToken || extractSessionCookieToken(req));
}

export function unauthorizedResponse(): Response {
  return jsonResponse(
    {
      error: "UnauthorizedError",
      code: "UNAUTHORIZED",
      message: "Authentication required",
      statusCode: 401,
    },
    401,
  );
}

export function rootResponse(): Response {
  return jsonResponse(
    {
      service: "worker-engine",
      version: "0.1.0",
      status: "running",
    },
    200,
  );
}

export function notFoundResponse(method: string, pathname: string): Response {
  return jsonResponse(
    {
      error: "Not Found",
      code: "NOT_FOUND",
      message: `${method} ${pathname} not found`,
      statusCode: 404,
    },
    404,
  );
}

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
