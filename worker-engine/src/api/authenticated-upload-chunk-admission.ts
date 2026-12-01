import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RateLimiter } from "@/api/middleware/rate-limit.ts";

export const UPLOAD_CHUNK_RETRY_ATTEMPTS = 3;

export function uploadChunkAdmissionLimit(input: {
  maxActiveUploads: number;
  maxUploadBytes: number;
  chunkBytes: number;
}): number {
  return (
    input.maxActiveUploads * Math.ceil(input.maxUploadBytes / input.chunkBytes) * (1 + UPLOAD_CHUNK_RETRY_ATTEMPTS)
  );
}

export function withAuthenticatedUploadChunkAdmission(
  limiter: RateLimiter,
  handler: (req: Request, ctx: AuthContext) => Promise<Response>,
) {
  return async (req: Request, ctx: AuthContext): Promise<Response> => {
    const limited = await limiter.check(ctx.userId);
    return limited ?? handler(req, ctx);
  };
}
