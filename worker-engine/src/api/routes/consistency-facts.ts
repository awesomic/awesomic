/**
 * Consistency profile facts routes — Feature 09 §2.6, §3.3, Req 5.1–5.3.
 *
 *   GET   /api/projects/:project_id/consistency-facts?status=…
 *   POST  /api/projects/:project_id/consistency-facts            (user-proposed)
 *   PATCH /api/consistency-facts/:id                             (review action)
 *
 * Promotion rule (PATCH → 'active'): when an active fact in the same
 * (project_id, scope, category) already exists, the previous fact is
 * marked 'superseded' in the same transaction so only one active fact
 * per slot remains. ACL: project member can list + propose; admin/owner
 * promotes/rejects (matches consistency-assets.ts publish/set-default).
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  createProjectAccessMiddleware,
  type ProjectAccessContext,
  projectIdFromPath,
} from "@/api/middleware/project-access.ts";
import { jsonResponse } from "@/api/utils.ts";
import { insertProposedFact } from "@/consistency/consistency-helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import { invalidateProjectContext } from "@/project-context/project-context-helpers.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import {
  type ConsistencyProfileFact,
  FACT_CATEGORIES,
  FACT_SCOPES,
  FACT_STATUSES,
  type FactCategory,
  type FactScope,
  type FactStatus,
} from "@/shared/types/consistency.ts";

const UUID_RE = /^[a-f0-9-]{36}$/;
const PROJECT_FACTS_PATTERN = /^\/projects\/([a-f0-9-]{36})\/consistency-facts$/;
const FACT_ID_PATTERN = /^\/consistency-facts\/([a-f0-9-]{36})$/;

// PATCH-allowed transitions. PATCH is reserved for review — re-proposing is
// a fresh POST, not a downgrade. 'superseded' is only set transitively by
// the promotion txn; the route surfaces it as a 400.
const REVIEW_STATUSES: ReadonlySet<FactStatus> = new Set(["active", "rejected"]);

interface FactRow {
  id: string;
  project_id: string;
  scope: FactScope;
  category: FactCategory;
  fact: string;
  source_refs: unknown;
  confidence: number | null;
  status: FactStatus;
  proposed_by: "user" | "agent";
  reviewed_by: string | null;
  created_at: Date;
  updated_at: Date;
}

function readBody(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") throw new ValidationError("body must be a JSON object");
  return raw as Record<string, unknown>;
}

function parseSourceRefs(raw: unknown): unknown {
  if (raw == null) return [];
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return raw;
}

function mapFact(row: FactRow): ConsistencyProfileFact {
  const refs = parseSourceRefs(row.source_refs);
  return {
    id: row.id,
    project_id: row.project_id,
    scope: row.scope,
    category: row.category,
    fact: row.fact,
    source_refs: Array.isArray(refs) ? (refs as ConsistencyProfileFact["source_refs"]) : [],
    confidence: row.confidence,
    status: row.status,
    proposed_by: row.proposed_by,
    reviewed_by: row.reviewed_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function validateScope(raw: unknown): FactScope {
  if (typeof raw !== "string" || !(FACT_SCOPES as readonly string[]).includes(raw)) {
    throw new ValidationError(`scope must be one of ${FACT_SCOPES.join(",")}`);
  }
  return raw as FactScope;
}

function validateCategory(raw: unknown): FactCategory {
  if (typeof raw !== "string" || !(FACT_CATEGORIES as readonly string[]).includes(raw)) {
    throw new ValidationError(`category must be one of ${FACT_CATEGORIES.join(",")}`);
  }
  return raw as FactCategory;
}

function validateFactText(raw: unknown): string {
  if (typeof raw !== "string") throw new ValidationError("fact must be a string");
  const trimmed = raw.trim();
  if (!trimmed) throw new ValidationError("fact must be non-empty");
  if (trimmed.length > 2000) throw new ValidationError("fact must be ≤2000 characters");
  return trimmed;
}

function requireTeamOwnerOrAdmin(ctx: AuthContext): void {
  if (ctx.teamRole !== "owner" && ctx.teamRole !== "admin") {
    throw new ForbiddenError("team owner/admin required to review consistency facts");
  }
}

export function createConsistencyFactsRoutes(pool: PgPool) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);

  // ── GET /projects/:project_id/consistency-facts ────────────────────
  async function listFacts(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const url = new URL(req.url);
    const statusFilter = url.searchParams.get("status");
    const params: unknown[] = [ctx.projectId];
    const where = ["project_id = $1"];
    if (statusFilter) {
      if (!(FACT_STATUSES as readonly string[]).includes(statusFilter)) {
        return jsonResponse({ error: "invalid_status", allowed: FACT_STATUSES }, 400);
      }
      params.push(statusFilter);
      where.push(`status = $${params.length}`);
    }
    const r = await pool.query<FactRow>(
      `SELECT id, project_id, scope, category, fact, source_refs, confidence, status,
              proposed_by, reviewed_by, created_at, updated_at
         FROM consistency_profile_facts
        WHERE ${where.join(" AND ")}
        ORDER BY updated_at DESC
        LIMIT 200`,
      params,
    );
    return jsonResponse({ facts: r.rows.map(mapFact) });
  }

  // ── POST /projects/:project_id/consistency-facts ───────────────────
  async function createFact(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const body = readBody(await req.json().catch(() => null));
    const scope = validateScope(body.scope);
    const category = validateCategory(body.category);
    const fact = validateFactText(body.fact);
    const confidenceRaw = body.confidence;
    let confidence: number | null = null;
    if (confidenceRaw != null) {
      const n = Number(confidenceRaw);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        throw new ValidationError("confidence must be a number in [0, 1]");
      }
      confidence = n;
    }
    const sourceRefs = Array.isArray(body.source_refs) ? body.source_refs : [];
    if (sourceRefs.length > 20) throw new ValidationError("source_refs may not exceed 20 entries");
    const cleanRefs: Array<{ type: string; id: string }> = [];
    for (const ref of sourceRefs) {
      if (!ref || typeof ref !== "object") {
        throw new ValidationError("each source_ref must be {type, id}");
      }
      const o = ref as Record<string, unknown>;
      if (typeof o.type !== "string" || typeof o.id !== "string") {
        throw new ValidationError("source_refs entries must have string type + id");
      }
      cleanRefs.push({ type: o.type.slice(0, 40), id: o.id.slice(0, 120) });
    }

    const id = await insertProposedFact({
      pool,
      projectId: ctx.projectId,
      scope,
      category,
      fact,
      confidence,
      sourceRefs: cleanRefs,
      proposedBy: "user",
    });
    const fresh = await pool.query<FactRow>(
      `SELECT id, project_id, scope, category, fact, source_refs, confidence, status,
              proposed_by, reviewed_by, created_at, updated_at
         FROM consistency_profile_facts WHERE id = $1`,
      [id],
    );
    const row = fresh.rows[0];
    if (!row) throw new NotFoundError("consistency_fact", id);
    return jsonResponse({ fact: mapFact(row) }, 201);
  }

  // ── PATCH /consistency-facts/:id ───────────────────────────────────
  async function reviewFact(req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.teamId) throw new NotFoundError("consistency_fact", "no_team");
    requireTeamOwnerOrAdmin(ctx);
    const m = new URL(req.url).pathname.match(FACT_ID_PATTERN);
    const id = m?.[1];
    if (!id || !UUID_RE.test(id)) throw new NotFoundError("consistency_fact", "");
    const body = readBody(await req.json().catch(() => null));
    if (typeof body.status !== "string" || !REVIEW_STATUSES.has(body.status as FactStatus)) {
      throw new ValidationError(`status must be one of ${[...REVIEW_STATUSES].join(",")}`);
    }
    const targetStatus = body.status as FactStatus;

    // Team-scope guard: facts live under projects under teams. Look up the
    // fact's project_id + team_id together; reject cross-team access as 404.
    const lookup = await pool.query<{
      id: string;
      project_id: string;
      scope: FactScope;
      category: FactCategory;
      status: FactStatus;
      team_id: string;
    }>(
      `SELECT cpf.id, cpf.project_id, cpf.scope, cpf.category, cpf.status, p.team_id
         FROM consistency_profile_facts cpf
         JOIN projects p ON p.id = cpf.project_id
        WHERE cpf.id = $1`,
      [id],
    );
    const factHead = lookup.rows[0];
    if (!factHead || factHead.team_id !== ctx.teamId) throw new NotFoundError("consistency_fact", id);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Re-read under FOR UPDATE so concurrent reviewers can't both flip
      // 'proposed' → 'active' and create two active facts in the same slot.
      const locked = await client.query<{ status: FactStatus }>(
        `SELECT status FROM consistency_profile_facts WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const currentStatus = locked.rows[0]?.status;
      if (!currentStatus) {
        await client.query("ROLLBACK");
        throw new NotFoundError("consistency_fact", id);
      }
      if (currentStatus !== "proposed") {
        await client.query("ROLLBACK");
        return jsonResponse(
          {
            error: "invalid_transition",
            reason: `fact status is '${currentStatus}'; only 'proposed' rows can be reviewed`,
          },
          409,
        );
      }
      if (targetStatus === "active") {
        // Supersede any existing active fact in the same slot first.
        await client.query(
          `UPDATE consistency_profile_facts SET status = 'superseded', updated_at = now()
            WHERE project_id = $1 AND scope = $2 AND category = $3 AND status = 'active' AND id <> $4`,
          [factHead.project_id, factHead.scope, factHead.category, id],
        );
      }
      const upd = await client.query<FactRow>(
        `UPDATE consistency_profile_facts
            SET status = $2, reviewed_by = $3, updated_at = now()
          WHERE id = $1
          RETURNING id, project_id, scope, category, fact, source_refs, confidence, status,
                    proposed_by, reviewed_by, created_at, updated_at`,
        [id, targetStatus, ctx.userId || null],
      );
      await client.query("COMMIT");
      const updatedRow = upd.rows[0];
      if (!updatedRow) throw new NotFoundError("consistency_fact", id);
      // Active facts ship into ProjectContext on the next run — flush cache
      // for the owning project so the new prompt picks them up.
      invalidateProjectContext(factHead.project_id);
      return jsonResponse({ fact: mapFact(updatedRow) });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    listFacts: withProjectAccess(projectIdFromPath(PROJECT_FACTS_PATTERN))(listFacts),
    createFact: withProjectAccess(projectIdFromPath(PROJECT_FACTS_PATTERN), "edit")(createFact),
    // reviewFact deliberately bypasses withProjectAccess: the path is
    // /consistency-facts/:fact_id (no project_id segment), and the handler
    // resolves project + team scope via a JOIN inside its own ACL check
    // (admin/owner team_role required to promote to active or reject).
    // See `assertReviewerAuthorized` in this file.
    reviewFact,
  };
}
