/**
 * Consistency profile facts API wrapper. Mirrors backend
 * `worker-engine/src/api/routes/consistency-facts.ts` (commit fd2821f2).
 *
 * Endpoints:
 *   GET   /api/projects/:project_id/consistency-facts?status=…
 *   POST  /api/projects/:project_id/consistency-facts             (proposes a fact)
 *   PATCH /api/consistency-facts/:id  {status: 'active'|'rejected'}  (admin)
 *
 * Backend invariants relevant to UI:
 *  - POST always lands status='proposed', proposedBy='user'.
 *  - PATCH→'active' supersedes the previous active fact in
 *    (project_id, scope, category) inside the same tx.
 *  - PATCH on a row whose status !== 'proposed' returns 409
 *    `invalid_transition` (e.g. trying to re-approve an already-active fact).
 *
 * Pattern parity (AGENTS.md): paired __tests__, Valibot at boundary,
 * URL builders use URLSearchParams, types camelCase end-to-end.
 */

import * as v from "valibot";
import { ApiError, request } from "./client";

const FactScopeSchema = v.picklist(["project", "team"]);
const FactCategorySchema = v.picklist(["brand", "product", "voice", "visual", "workflow", "negative_constraint"]);
const FactStatusSchema = v.picklist(["proposed", "active", "rejected", "superseded"]);
const FactProposedBySchema = v.picklist(["user", "agent"]);

const FactSourceRefSchema = v.object({
  type: v.string(),
  id: v.string(),
});

export const ConsistencyFactSchema = v.object({
  id: v.string(),
  projectId: v.string(),
  scope: FactScopeSchema,
  category: FactCategorySchema,
  fact: v.string(),
  sourceRefs: v.array(FactSourceRefSchema),
  confidence: v.nullable(v.number()),
  status: FactStatusSchema,
  proposedBy: FactProposedBySchema,
  reviewedBy: v.nullable(v.string()),
  createdAt: v.string(),
  updatedAt: v.string(),
});

const ConsistencyFactListSchema = v.object({ facts: v.array(ConsistencyFactSchema) });
const ConsistencyFactSingleSchema = v.object({ fact: ConsistencyFactSchema });

export type ConsistencyFact = v.InferOutput<typeof ConsistencyFactSchema>;
export type FactScope = v.InferOutput<typeof FactScopeSchema>;
export type FactCategory = v.InferOutput<typeof FactCategorySchema>;
export type FactStatus = v.InferOutput<typeof FactStatusSchema>;

export interface ProposeFactInput {
  scope: FactScope;
  category: FactCategory;
  fact: string;
  confidence?: number | null;
  sourceRefs?: Array<{ type: string; id: string }>;
}

export type ReviewFactStatus = "active" | "rejected";

export function buildListFactsPath(projectId: string, status?: FactStatus): string {
  const base = `/projects/${projectId}/consistency-facts`;
  if (!status) return base;
  return `${base}?${new URLSearchParams({ status }).toString()}`;
}

export async function listConsistencyFacts(projectId: string, status?: FactStatus): Promise<ConsistencyFact[]> {
  const { facts } = await request<{ facts: ConsistencyFact[] }>(buildListFactsPath(projectId, status), {
    schema: ConsistencyFactListSchema,
  });
  return facts;
}

export async function proposeConsistencyFact(projectId: string, input: ProposeFactInput): Promise<ConsistencyFact> {
  const { fact } = await request<{ fact: ConsistencyFact }>(`/projects/${projectId}/consistency-facts`, {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    schema: ConsistencyFactSingleSchema,
  });
  return fact;
}

export async function reviewConsistencyFact(factId: string, status: ReviewFactStatus): Promise<ConsistencyFact> {
  const { fact } = await request<{ fact: ConsistencyFact }>(`/consistency-facts/${factId}`, {
    method: "PATCH",
    body: { status } as Record<string, unknown>,
    schema: ConsistencyFactSingleSchema,
  });
  return fact;
}

/**
 * Type guard: PATCH returned 409 because the fact is no longer in
 * 'proposed' state (concurrent reviewer already promoted/rejected it).
 * Consumers should refetch + re-render rather than retry.
 */
export function isFactInvalidTransitionError(err: unknown): err is ApiError {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  const body = err.body as { error?: string } | null;
  return body?.error === "invalid_transition";
}
