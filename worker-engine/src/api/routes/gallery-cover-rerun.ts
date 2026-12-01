import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import { requireRealAdmin } from "@/auth/require-real-admin.ts";
import type { PgPool } from "@/db/pool.ts";
import { admitGalleryCoverRender } from "@/gallery-covers/lifecycle.ts";
import { parseGalleryCoverIdempotencyKey } from "@/gallery-covers/types.ts";

const IMPERSONATION_REFUSAL = "An impersonated session cannot rerun a gallery cover";

type Admit = typeof admitGalleryCoverRender;

export function createGalleryCoverRerunHandler(deps: { pool?: PgPool; admit?: Admit }) {
  const admit = deps.admit ?? admitGalleryCoverRender;
  return async function handleGalleryCoverRerun(
    req: Request,
    ctx: AuthContext,
    galleryItemId: string,
  ): Promise<Response> {
    requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
    const idempotencyKey = parseGalleryCoverIdempotencyKey(req.headers.get("Idempotency-Key"));
    if (!deps.pool) throw new Error("Gallery cover rerun pool is not configured");
    const result = await admit(deps.pool, { galleryItemId, requestedBy: ctx.userId, idempotencyKey });
    return jsonResponse(
      {
        cover_render: {
          id: result.job.id,
          generation: result.job.generation,
          status: result.job.status,
          error_code: result.job.errorCode,
        },
        idempotency_replay: result.replay,
      },
      result.replay ? 200 : 202,
    );
  };
}
