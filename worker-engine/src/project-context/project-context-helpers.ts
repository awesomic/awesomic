/**
 * Per-run project context loader for the agent pipeline (FINAL-PLAN §3.4.1
 * and §3.5.2). Produces the data shape that `context-builder.ts` injects
 * into the flattened step input:
 *
 *   - `project` — tile summary (id, name, visibility, kind)
 *   - `design_md_chain` — reuse of `DesignMdResolution` from T1.A.6
 *   - `project_catalog` — compact per-file summary (~10 bytes/file so
 *     200 files fit under the 2 KB budget)
 *   - `pinned_file_ids` — IDs currently pinned on the project canvas
 *
 * The loader is cache-friendly (60 s TTL per project_id, same pattern as
 * `flow-config-loader.ts`) so a multi-step run within a minute sees one
 * DB round trip, not ten. Callers flush on file mutations via
 * `invalidateProject(projectId)`.
 *
 * Pure DB + storage reads — no LLM side effects. Safe to unit-test with a
 * mock pool.
 */

import { type ConsistencySnapshot, resolveConsistencyContext } from "@/consistency/consistency-helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/index.ts";
import { type DesignMdResolution, resolveDesignMdChain } from "./design-md-helpers.ts";

/** Top-level project summary passed to agents. */
export interface ProjectSummary {
  id: string;
  /**
   * Owning team — needed by the step executor to set PROJECT_FILES_TEAM_ID
   * when spawning the project_files MCP server. Exposing it here avoids
   * a second DB round-trip per step.
   */
  team_id: string;
  name: string;
  slug: string;
  visibility: "private" | "team";
  kind: "standard" | "inbox";
}

/** Single row in the catalog — minimal, agent-readable. */
export interface ProjectCatalogEntry {
  id: string;
  name: string;
  kind: "file" | "link" | "video" | "design_md" | "generated_artifact";
  purpose: string | null;
  /**
   * `metadata.source` for links — e.g. "figma", "github", "web". Surfaces the
   * provenance of a generic `kind="link"` so the agent can pick the right
   * MCP tool (figma_export_frame vs fetch_link vs read_import). NULL for
   * non-link kinds or links without a known source.
   */
  source: string | null;
}

export interface ProjectContext {
  project: ProjectSummary;
  design_md_chain: DesignMdResolution;
  project_catalog: ProjectCatalogEntry[];
  pinned_file_ids: string[];
  /**
   * Feature 09 consistency snapshot. Optional in v1: present once a run has
   * started and the orchestrator resolved selection. Off-line ProjectContext
   * loads (e.g. UI catalog rendering) leave it undefined.
   */
  consistency?: ConsistencySnapshot;
}

export interface ProjectContextLoader {
  getByProjectId(projectId: string): Promise<ProjectContext>;
  /**
   * Variant that resolves and attaches a {@link ConsistencySnapshot}. NOT
   * cached — consistency selection is per-run and depends on inputs the
   * cached `getByProjectId` does not see. Callers in the run-start path
   * should prefer this entrypoint; UI catalog reads stay on the cached form.
   */
  getByProjectIdWithConsistency(
    projectId: string,
    selection: {
      consistencyAssetId?: string | null;
      consistencyAssetVersionId?: string | null;
      selectedProjectFileIds?: string[];
      /** v1.1 folder-scope DESIGN.md override. Invalid UUIDs drop silently. */
      folderId?: string | null;
    },
  ): Promise<ProjectContext>;
  /** Flush a single project (on file mutation) or all projects (on a bulk rebuild). */
  invalidate(projectId?: string): void;
}

const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 256;

interface CacheEntry {
  value: ProjectContext;
  expiresAt: number;
}

interface LoaderDeps {
  pool: PgPool;
  storage: StorageDriver;
  /** Override for tests — defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Replace `<` with its fullwidth look-alike (`＜`) so user-controlled text
 * can't break out of an XML-style fence like `</project_catalog>`. Same
 * transform `build-system-prompt.ts` applies to DESIGN.md content — kept
 * in sync here because catalog `name` / `purpose` are equally user-
 * controlled. (Codex /review — 2026-04-22.)
 */
export function escapeCatalogFence(text: string): string {
  return text.replace(/</g, "\uFF1C");
}

/**
 * Render a compact catalog block for the agent system prompt. Tight format
 * keeps us under the 2 KB budget at 200 files (§4.3.1). Long names are
 * truncated; purpose is shown only when present. User-controlled fields
 * (`name`, `purpose`) go through `escapeCatalogFence` to neutralise fence
 * breakout.
 *
 * `pinnedIds` annotates entries explicitly pinned by the user for this run
 * (canvas pins). Annotation is inline (`(pinned)`) instead of a trailing
 * "Pinned by user: …" line so the agent doesn't have to mentally re-join
 * IDs to catalog rows. Entries with `source` set surface it next to `kind`
 * (`link[figma]`) so the agent picks the right MCP tool without having to
 * read_project_file to find out.
 */
export function renderProjectCatalogBlock(
  catalog: ProjectCatalogEntry[],
  pinnedIds: ReadonlySet<string> = new Set(),
): string {
  if (catalog.length === 0) return "(no files in this project yet)";
  const NAME_BUDGET = 40;
  const lines = catalog.map((entry) => {
    const id = entry.id.slice(0, 8);
    const rawName = entry.name.length > NAME_BUDGET ? `${entry.name.slice(0, NAME_BUDGET - 1)}…` : entry.name;
    const name = escapeCatalogFence(rawName);
    const kindLabel = entry.source ? `${entry.kind}[${escapeCatalogFence(entry.source)}]` : entry.kind;
    const purposeSuffix = entry.purpose ? ` [${escapeCatalogFence(entry.purpose)}]` : "";
    const pinnedSuffix = pinnedIds.has(entry.id) ? " (pinned)" : "";
    return `- ${id} ${kindLabel}: ${name}${purposeSuffix}${pinnedSuffix}`;
  });
  return lines.join("\n");
}

export function createProjectContextLoader({ pool, storage, now = Date.now }: LoaderDeps): ProjectContextLoader {
  const cache = new Map<string, CacheEntry>();

  function isFresh(entry: CacheEntry | undefined): entry is CacheEntry {
    return entry !== undefined && now() < entry.expiresAt;
  }

  async function load(projectId: string): Promise<ProjectContext> {
    const projectRow = await pool.query<{
      id: string;
      name: string;
      slug: string;
      visibility: "private" | "team";
      kind: "standard" | "inbox";
      team_id: string;
    }>(
      `SELECT id, name, slug, visibility, kind, team_id
       FROM projects WHERE id = $1 AND status = 'active' LIMIT 1`,
      [projectId],
    );
    const project = projectRow.rows[0];
    if (!project) throw new Error(`project ${projectId} not found or archived`);

    const catalogRes = await pool.query<{
      id: string;
      name: string;
      kind: ProjectCatalogEntry["kind"];
      purpose: string | null;
      source: string | null;
    }>(
      `SELECT pf.id, pf.name, pf.kind, pf.purpose, pf.metadata->>'source' AS source
       FROM project_files pf
       JOIN projects p ON pf.project_id = p.id
       WHERE pf.project_id = $1 AND p.team_id = $2
         AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
       ORDER BY pf.created_at ASC
       LIMIT 200`,
      [projectId, project.team_id],
    );

    // Pinned = pinned onto the project canvas (migration 056's
    // project_canvas_items polymorphic layout table, filtered to files).
    // Exclude files whose `parent_folder_id IS NOT NULL` — those have
    // been dragged off the root canvas into a folder and the UI no
    // longer renders them as pinned tiles. `PATCH /files/:id` clears
    // the canvas_items row on that transition, but keep this guard as
    // defense-in-depth so a stale row can't resurface files as
    // "Pinned by user" in the agent prompt (Codex /review round-4 —
    // 2026-04-22).
    const pinnedRes = await pool.query<{ item_id: string }>(
      `SELECT pci.item_id
       FROM project_canvas_items pci
       JOIN project_files pf ON pf.id = pci.item_id
       WHERE pci.project_id = $1 AND pci.item_kind = 'file'
         AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
         AND pf.parent_folder_id IS NULL`,
      [projectId],
    );

    const designMdChain = await resolveDesignMdChain({
      pool,
      storage,
      teamId: project.team_id,
      projectId,
    });

    return {
      project: {
        id: project.id,
        team_id: project.team_id,
        name: project.name,
        slug: project.slug,
        visibility: project.visibility,
        kind: project.kind,
      },
      design_md_chain: designMdChain,
      project_catalog: catalogRes.rows,
      pinned_file_ids: pinnedRes.rows.map((r) => r.item_id),
    };
  }

  const loader: ProjectContextLoader = {
    async getByProjectId(projectId) {
      const cached = cache.get(projectId);
      if (isFresh(cached)) {
        // Touch for LRU — Map preserves insertion order, so re-insert.
        cache.delete(projectId);
        cache.set(projectId, cached);
        return cached.value;
      }
      const fresh = await load(projectId);
      cache.set(projectId, { value: fresh, expiresAt: now() + CACHE_TTL_MS });
      // Evict the oldest entry while the cache is over budget.
      while (cache.size > CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return fresh;
    },
    async getByProjectIdWithConsistency(projectId, selection) {
      const base = await loader.getByProjectId(projectId);
      const consistency = await resolveConsistencyContext({
        pool,
        storage,
        teamId: base.project.team_id,
        projectId,
        consistencyAssetId: selection.consistencyAssetId ?? null,
        consistencyAssetVersionId: selection.consistencyAssetVersionId ?? null,
        selectedProjectFileIds: selection.selectedProjectFileIds ?? [],
        folderId: selection.folderId ?? null,
      });
      return { ...base, consistency };
    },
    invalidate(projectId) {
      if (projectId) cache.delete(projectId);
      else cache.clear();
    },
  };
  registerProjectContextInvalidator(loader.invalidate);
  return loader;
}

// ────────────────────────────────────────────────────────────────────
// Module-level invalidator — registered by createProjectContextLoader,
// called from API mutation routes (file upload/delete/rename/restore,
// folder rename/reparent, DESIGN.md put, canvas pin/unpin). We don't
// thread a cache reference through every route factory because the
// mutation sites are scattered across five files; a single shared
// side-door matches how `flow-config-loader.ts` handles the same
// problem elsewhere in the repo. (Codex /review — 2026-04-22.)
// ────────────────────────────────────────────────────────────────────

type InvalidatorFn = (projectId?: string) => void;
let registeredInvalidator: InvalidatorFn | null = null;

function registerProjectContextInvalidator(fn: InvalidatorFn): void {
  registeredInvalidator = fn;
}

/**
 * Flush the cached project context. With a `projectId`, flushes just
 * that project. With `undefined` (explicit call with no args), flushes
 * the whole cache — useful for team-level writes that affect every
 * project in the team (e.g. `PUT /teams/:id/design-md`). `null` is
 * treated as a no-op so routes can forward a possibly-absent id
 * without guarding on the caller side. Safe when no loader is
 * registered (tests that never touch orchestrator).
 */
export function invalidateProjectContext(projectId?: string | null): void {
  if (projectId === null) return;
  registeredInvalidator?.(projectId ?? undefined);
}

/** Test hook — reset the module-level registration between suites. */
export function resetProjectContextInvalidatorForTesting(): void {
  registeredInvalidator = null;
}
