/**
 * Read-only flow definition surface for the v2 agentic runtime.
 *
 * The old implementation exposed editable DAG phase graphs backed by
 * `pipeline_configs` and `step-compiler`. v2 has no runtime pipeline or phase
 * compiler; this route remains only as an admin/diagnostic compatibility
 * surface while the UI is migrated away from `/flows`.
 */

import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { NotFoundError } from "@/shared/index.ts";

interface PipelinePhase {
  phase: string;
  role: string;
  dependsOn: string[];
  timeoutMs?: number;
}

interface PipelineRow {
  slug: string;
  name: string;
  phases: PipelinePhase[] | string;
  is_active: boolean;
}

const V2_PIPELINES: Array<{ slug: string; name: string; phases: PipelinePhase[]; is_active: boolean }> = [
  {
    slug: "agentic_loop",
    name: "Agentic Loop",
    is_active: true,
    phases: [
      {
        phase: "agent_turn",
        role: "selected_provider",
        dependsOn: [],
      },
    ],
  },
];

function parseJsonb(raw: PipelinePhase[] | string): PipelinePhase[] {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as PipelinePhase[];
  } catch {
    return [];
  }
}

export function createPipelinesHandlers(pool: PgPool) {
  async function handleListPipelines(_req: Request): Promise<Response> {
    const result = await pool.query<PipelineRow>(
      `SELECT slug, name, phases, is_active FROM pipeline_configs ORDER BY slug`,
    );

    if (result.rows.length === 0) {
      return jsonResponse({ pipelines: V2_PIPELINES });
    }

    return jsonResponse({
      pipelines: result.rows.map((row) => ({
        slug: row.slug,
        name: row.name,
        phases: parseJsonb(row.phases),
        is_active: row.is_active,
      })),
    });
  }

  async function handleGetPipeline(_req: Request, slug: string): Promise<Response> {
    const result = await pool.query<PipelineRow>(
      `SELECT slug, name, phases, is_active FROM pipeline_configs WHERE slug = $1`,
      [slug],
    );

    if (result.rows.length > 0) {
      const row = result.rows[0]!;
      return jsonResponse({
        slug: row.slug,
        name: row.name,
        phases: parseJsonb(row.phases),
        is_active: row.is_active,
      });
    }

    const fallback = V2_PIPELINES.find((pipeline) => pipeline.slug === slug);
    if (!fallback) {
      throw new NotFoundError("Pipeline", slug);
    }
    return jsonResponse(fallback);
  }

  async function handleUpdatePipeline(_req: Request, slug: string): Promise<Response> {
    return jsonResponse(
      {
        error: "FLOWS_READ_ONLY",
        message: "v2 uses a single agentic loop; pipeline DAGs are no longer editable runtime config.",
        slug,
      },
      405,
    );
  }

  return {
    handleListPipelines,
    handleGetPipeline,
    handleUpdatePipeline,
  };
}
