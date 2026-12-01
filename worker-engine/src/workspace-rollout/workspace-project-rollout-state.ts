import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { resolveProjectWorkspacePath } from "@/agent/workspace.ts";
import type { PgPool } from "@/db/pool.ts";
import { parseWorkspaceModelEnabled } from "@/projects/workspace-model-flag.ts";
import { DatabaseError, NotFoundError, WorkerError } from "@/shared/index.ts";
import { sha256 } from "./workspace-project-files-projection.ts";
import {
  insertProjectWorkspaceRolloutManifest,
  WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE,
} from "./workspace-project-rollout-manifest.ts";
import type { WorkspaceRolloutPlan } from "./workspace-project-rollout-plan.ts";

export const PROJECT_WORKSPACE_ROLLOUT_STATES = [
  "quiescing",
  "quiesced",
  "applying",
  "applied",
  "enabled",
  "rolled_back",
  "failed",
] as const;

export type ProjectWorkspaceRolloutState = (typeof PROJECT_WORKSPACE_ROLLOUT_STATES)[number];

export const PROJECT_WORKSPACE_ROLLOUT_ORIGINS = ["migrated_project", "native_project"] as const;

export type ProjectWorkspaceRolloutOrigin = (typeof PROJECT_WORKSPACE_ROLLOUT_ORIGINS)[number];

export const PROJECT_WORKSPACE_ROLLOUT_IN_FLIGHT_SESSION_STATUSES = [
  "queued",
  "running",
  "awaiting_user",
  "compacting",
] as const;

const ADMISSION_BLOCKING_STATES = new Set<ProjectWorkspaceRolloutState>([
  "quiescing",
  "quiesced",
  "applying",
  "applied",
  "failed",
]);

/**
 * Claim-time exclusion fragment for a batch/poll claim writer that is NOT the
 * canonical workspace projector — it never sets the transaction-local
 * `somic.workspace_sync_projection` GUC, so from its point of view `enabled`
 * is unconditionally fenced. Consumers: fig-parse's `claimNext` and
 * `peekNextSize` (figma/fig-parse-worker.ts) — it picks the globally-oldest
 * queued row, so a single unexcluded
 * fenced row starves every younger row behind it once the fence trigger
 * aborts the claim UPDATE (issue #2203).
 *
 * CALLER CONTRACT — this is a SQL string, so none of it is type-checked:
 *
 *   1. The rollout table must be joined into the same statement as `s`; the
 *      fragment reads `s.state` and `s.origin` by that exact alias.
 *   2. The join must be a LEFT JOIN:
 *      `LEFT JOIN project_workspace_rollout_state s ON s.project_id = <files>.project_id`.
 *      A project with no rollout row at all (`s.state IS NULL`) is never
 *      fenced, and an INNER JOIN drops those rows instead — a regression that
 *      fails SILENTLY, by claiming less, with no error anywhere. The drift
 *      tests therefore assert a no-rollout-row project stays claimable, not
 *      only that fenced ones are skipped.
 *   3. It belongs in the claim statement's own WHERE, never in a separate
 *      query-then-retry step, which would reopen the TOCTOU race
 *      `FOR UPDATE SKIP LOCKED` exists to avoid. Because the join adds a
 *      second table, that lock clause must name the files table
 *      (`FOR UPDATE OF <files alias> SKIP LOCKED`) or Postgres also tries to
 *      lock the nullable rollout side.
 *
 * Mirrors `fence_project_workspace_rollout_mutation()` (migration 196)
 * exactly for a non-projector caller. Deliberately NOT built from
 * ADMISSION_BLOCKING_STATES above: that constant predates 195/196 and is
 * missing `enabled` and the origin-conditional `applied` carve-out, so
 * reusing it here would under-fence and let the starvation bug back in.
 */
export const WORKSPACE_ROLLOUT_FENCE_CLAIM_EXCLUSION_SQL = `(
    s.state IS NULL
    OR (
      s.state NOT IN ('quiescing', 'quiesced', 'applying', 'enabled', 'failed')
      AND (s.state <> 'applied' OR s.origin = 'native_project')
    )
  )`;

/**
 * Claim-time exclusion for a batch claim writer that DOES run as the canonical
 * projector: it calls `authorizeWorkspaceSyncProjection` in the same
 * transaction as the claim and every later write to the claimed rows, so
 * migration 196 admits it for an `enabled` project exactly as it admits the
 * Files API's lifecycle writes (`admitWorkspaceModelLifecycleWrite`). Only the
 * mid-rollout states, `failed`, and a migrated project's `applied` stay
 * excluded — the states the trigger refuses even to the projector.
 *
 * Consumer: the tombstone retention sweep (`claimExpiredTombstones`), the only
 * purge path for a deleted file. Under the non-projector fragment above, a
 * project that finished its rollout never had an expired tombstone purged.
 * Same caller contract as `WORKSPACE_ROLLOUT_FENCE_CLAIM_EXCLUSION_SQL`.
 */
export const WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL = `(
    s.state IS NULL
    OR (
      s.state NOT IN ('quiescing', 'quiesced', 'applying', 'failed')
      AND (s.state <> 'applied' OR s.origin = 'native_project')
    )
  )`;

const ALLOWED_TRANSITIONS: Record<ProjectWorkspaceRolloutState, ReadonlySet<ProjectWorkspaceRolloutState>> = {
  quiescing: new Set(["quiesced", "rolled_back", "failed"]),
  quiesced: new Set(["applying", "rolled_back", "failed"]),
  applying: new Set(["applied", "rolled_back", "failed"]),
  applied: new Set(["enabled", "rolled_back", "failed"]),
  enabled: new Set(["rolled_back", "failed"]),
  rolled_back: new Set(),
  failed: new Set(["rolled_back"]),
};

export type ProjectWorkspaceRolloutClient = PoolClient;
type RolloutClient = ProjectWorkspaceRolloutClient;

export interface ProjectWorkspaceRolloutRow {
  project_id: string;
  operation_id: string;
  cohort_key: string;
  origin: ProjectWorkspaceRolloutOrigin;
  state: ProjectWorkspaceRolloutState;
  created_at: Date;
  updated_at: Date;
  quiesce_started_at: Date;
  quiesced_at: Date | null;
  apply_started_at: Date | null;
  applied_at: Date | null;
  enabled_at: Date | null;
  rolled_back_at: Date | null;
  failed_at: Date | null;
  error_code: string | null;
  report_fingerprint: string | null;
  plan_fingerprint?: string | null;
  manifest_fingerprint?: string | null;
  target_existed?: boolean | null;
  planned_entry_count?: number;
  planned_total_bytes?: number | string;
  applied_file_count?: number;
  retained_copy_status?: "none" | "removed" | "retained_enabled_rollback" | "retained_target_drift";
  last_actor_kind?: "user" | "system";
  last_actor_user_id?: string | null;
  last_rollback_source?: ProjectWorkspaceRolloutSource;
}

/**
 * Which reconstruction rollback actually used to know what to undo:
 * `live_plan` re-derived the plan from live sources and it matched durable
 * authority; `durable_manifest` fell back to migration 197's persisted
 * manifest because live re-derivation threw or drifted; `not_applicable`
 * covers every rollback path that never runs the plan engine at all (the
 * `enabled` retained-copy short-circuit, and terminal/no-authority early
 * returns).
 */
export type ProjectWorkspaceRolloutSource = "not_applicable" | "live_plan" | "durable_manifest";

export type ProjectWorkspaceRolloutActor = { kind: "system" } | { kind: "user"; userId: string };

export interface ProjectWorkspaceRolloutPlanRow {
  plan_fingerprint: string;
  manifest_fingerprint: string;
  source_fingerprint: string;
  target_fingerprint: string;
  target_existed: boolean;
  entry_count: number;
  total_bytes: number | string;
}

export interface ProjectWorkspaceRolloutReceiptRow {
  ordinal: number;
  destination_path_hash: string;
  source_kind: "project_folder" | "project_file" | "legacy_task";
  source_id: string;
  source_path_hash: string;
  entry_kind: "directory" | "file";
  byte_sha256: string;
  size_bytes: number | string;
  mode_bits: number;
  status: "planned" | "published" | "rolling_back" | "rolled_back";
}

const SYSTEM_ROLLOUT_ACTOR: ProjectWorkspaceRolloutActor = { kind: "system" };

export class ProjectWorkspaceRolloutConflictError extends WorkerError {
  constructor(message: string, code = "PROJECT_WORKSPACE_ROLLOUT_CONFLICT") {
    super(message, code, 409);
    this.name = "ProjectWorkspaceRolloutConflictError";
  }
}

export class ProjectWorkspaceRolloutAdmissionError extends WorkerError {
  constructor(state: ProjectWorkspaceRolloutState | null, message?: string) {
    super(
      message ?? `Project workspace rollout is ${state}; retry after the project operation finishes`,
      "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
      409,
    );
    this.name = "ProjectWorkspaceRolloutAdmissionError";
  }
}

export function isProjectWorkspaceRolloutAdmissionBlocked(
  state: ProjectWorkspaceRolloutState | null,
): state is ProjectWorkspaceRolloutState {
  return state !== null && ADMISSION_BLOCKING_STATES.has(state);
}

export interface ProjectWorkspaceRolloutAuthoritySnapshot {
  origin: ProjectWorkspaceRolloutOrigin | null;
  state: ProjectWorkspaceRolloutState | null;
  workspaceModelEnabled: unknown;
}

/**
 * Reconciles the project flag with the rollout receipt that authorizes it.
 * Native projects start project-scoped at `applied`; migrated projects become
 * project-scoped only after the explicit `enabled` transition.
 */
export function resolveProjectWorkspaceRolloutAuthorityMode(
  authority: ProjectWorkspaceRolloutAuthoritySnapshot,
): "project" | "task" {
  const flagEnabled = parseWorkspaceModelEnabled(authority.workspaceModelEnabled);
  const rolloutEnablesProject =
    authority.state === "enabled" || (authority.origin === "native_project" && authority.state === "applied");
  const rolloutAllowsLegacy = authority.state === null || authority.state === "rolled_back";

  if ((rolloutEnablesProject && flagEnabled) || (rolloutAllowsLegacy && !flagEnabled)) {
    return rolloutEnablesProject ? "project" : "task";
  }
  if (
    !flagEnabled &&
    isProjectWorkspaceRolloutAdmissionBlocked(authority.state) &&
    !(authority.origin === "native_project" && authority.state === "applied")
  ) {
    return "task";
  }
  throw new ProjectWorkspaceRolloutAdmissionError(
    authority.state,
    "Project workspace authority is inconsistent; an operator must repair the rollout state before retrying",
  );
}

export async function loadProjectWorkspaceRolloutState(
  client: Pick<RolloutClient, "query">,
  projectId: string,
): Promise<ProjectWorkspaceRolloutRow | null> {
  const result = await client.query<ProjectWorkspaceRolloutRow>(
    `SELECT project_id, operation_id, cohort_key, origin, state, created_at, updated_at,
            quiesce_started_at, quiesced_at, apply_started_at, applied_at,
            enabled_at, rolled_back_at, failed_at, error_code, report_fingerprint,
            plan_fingerprint, manifest_fingerprint, applied_file_count, retained_copy_status,
            target_existed, planned_entry_count, planned_total_bytes, last_actor_kind, last_actor_user_id,
            last_rollback_source
       FROM project_workspace_rollout_state
      WHERE project_id = $1`,
    [projectId],
  );
  return result.rows[0] ?? null;
}

/**
 * Creates a project and its initial workspace authority as one transaction.
 * Native projects have no legacy tree to quiesce or apply, so their durable
 * authority starts directly at `applied` with no synthetic phase timestamps;
 * the same transaction writes its content-free audit event.
 */
export async function createNativeProjectWithWorkspaceRollout<T>(
  pool: PgPool,
  insertProject: (
    client: ProjectWorkspaceRolloutClient,
  ) => Promise<{ projectId: string; value: T; created?: true } | { value: T; created: false }>,
): Promise<T> {
  return withRolloutTransaction(pool, async (client) => {
    const inserted = await insertProject(client);
    if (inserted.created === false) return inserted.value;
    const operationId = randomUUID();
    const result = await client.query<ProjectWorkspaceRolloutRow>(
      `INSERT INTO project_workspace_rollout_state (
         project_id, operation_id, cohort_key, origin, state, applied_at
       ) VALUES ($1, $2, 'native', 'native_project', 'applied', NOW())
       RETURNING *`,
      [inserted.projectId, operationId],
    );
    const row = result.rows[0];
    if (!row) throw new DatabaseError("Native project workspace rollout seed returned no row");
    await appendAuditEvent(client, row, null, SYSTEM_ROLLOUT_ACTOR);
    return inserted.value;
  });
}

/** Reusable by turn claims now and Files-side mutation fencing in packet 4.1b. */
export async function assertProjectWorkspaceRolloutAdmissionAllowed(
  client: Pick<RolloutClient, "query">,
  projectId: string,
): Promise<ProjectWorkspaceRolloutState | null> {
  const current = await loadProjectWorkspaceRolloutState(client, projectId);
  const state = current?.state ?? null;
  const project = await client.query<{ workspace_model_enabled: unknown }>(
    `SELECT workspace_model_enabled FROM projects WHERE id = $1`,
    [projectId],
  );
  if (!project.rows[0]) throw new NotFoundError("project", projectId);
  resolveProjectWorkspaceRolloutAuthorityMode({
    origin: current?.origin ?? null,
    state,
    workspaceModelEnabled: project.rows[0].workspace_model_enabled,
  });
  const isNativeProjectReady = current?.origin === "native_project" && state === "applied";
  if (!isNativeProjectReady && isProjectWorkspaceRolloutAdmissionBlocked(state)) {
    throw new ProjectWorkspaceRolloutAdmissionError(state);
  }
  return state;
}

export const PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE_CODE = "PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE";
export const PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE_MESSAGE =
  "Files and folders are read-only while shared workspace mode is enabled";

/**
 * Files/folders that write a path remain read-only in enabled shared mode until
 * DB/FS dual-write convergence lands.
 *
 * `allowUnderWorkspaceModel` lifts that one refusal for a mutation that writes
 * no path — deleting a file, and undoing that delete. The admission check it
 * wraps still runs first, so a project mid-migration refuses either way.
 */
export async function assertProjectWorkspaceFilesMutationAllowed(
  client: Pick<RolloutClient, "query">,
  projectId: string,
  options: { allowUnderWorkspaceModel?: boolean } = {},
): Promise<ProjectWorkspaceRolloutState | null> {
  const state = await assertProjectWorkspaceRolloutAdmissionAllowed(client, projectId);
  if (state === "enabled" && options.allowUnderWorkspaceModel !== true) {
    throw new WorkerError(
      PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE_MESSAGE,
      PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE_CODE,
      409,
    );
  }
  return state;
}

/**
 * The rollout fence is a database trigger, so a writer that never took the
 * projection marker fails with a raw Postgres error whose whole message is the
 * fence name. Left untranslated it reaches the agent as an opaque string with
 * no error status, which reads as an unexplained tool result rather than a
 * refusal. Returns null for anything that is not that fence.
 */
export function projectWorkspaceFilesMutationFenceError(error: unknown): WorkerError | null {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes("PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED")) return null;
  return new WorkerError(
    PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE_MESSAGE,
    PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE_CODE,
    409,
  );
}

export async function beginProjectWorkspaceQuiesce(
  pool: PgPool,
  input: { projectId: string; resumeOperationId?: string; cohortKey?: string; actor?: ProjectWorkspaceRolloutActor },
): Promise<ProjectWorkspaceRolloutRow> {
  const cohortKey = input.cohortKey ?? "manual";
  const actor = input.actor ?? SYSTEM_ROLLOUT_ACTOR;
  validateCohortKey(cohortKey);
  return withRolloutTransaction(pool, async (client) => {
    await lockProject(client, input.projectId);
    const current = await loadStateForUpdate(client, input.projectId);
    if (current && !isTerminalForNewOperation(current.state)) {
      if (input.resumeOperationId === current.operation_id) {
        if (input.cohortKey && input.cohortKey !== current.cohort_key) {
          throw new ProjectWorkspaceRolloutConflictError(
            "The requested cohort does not match the active project workspace rollout",
            "PROJECT_WORKSPACE_ROLLOUT_COHORT_MISMATCH",
          );
        }
        return current;
      }
      throw new ProjectWorkspaceRolloutConflictError(
        "A different project workspace rollout operation is already active",
        "PROJECT_WORKSPACE_ROLLOUT_OPERATION_ACTIVE",
      );
    }
    if (input.resumeOperationId) {
      throw new ProjectWorkspaceRolloutConflictError(
        "The requested project workspace rollout operation is not active",
        "PROJECT_WORKSPACE_ROLLOUT_RESUME_MISMATCH",
      );
    }

    const operationId = randomUUID();
    const previousState = current?.state ?? null;
    const result = await client.query<ProjectWorkspaceRolloutRow>(
      `INSERT INTO project_workspace_rollout_state (
         project_id, operation_id, cohort_key, state, created_at, updated_at, quiesce_started_at,
         quiesced_at, apply_started_at, applied_at, enabled_at, rolled_back_at,
         failed_at, error_code, report_fingerprint, plan_fingerprint, manifest_fingerprint,
         target_existed, applied_file_count, retained_copy_status, last_actor_kind, last_actor_user_id
       ) VALUES ($1, $2, $3, 'quiescing', NOW(), NOW(), NOW(), NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
                 NULL, NULL, NULL, 0, 'none', $4, $5)
       ON CONFLICT (project_id) DO UPDATE
         SET operation_id = EXCLUDED.operation_id,
             state = 'quiescing',
             cohort_key = EXCLUDED.cohort_key,
             created_at = NOW(),
             updated_at = NOW(),
             quiesce_started_at = NOW(),
             quiesced_at = NULL,
             apply_started_at = NULL,
             applied_at = NULL,
             enabled_at = NULL,
             rolled_back_at = NULL,
             failed_at = NULL,
             error_code = NULL,
             report_fingerprint = NULL,
             plan_fingerprint = NULL,
             manifest_fingerprint = NULL,
             target_existed = NULL,
             planned_entry_count = 0,
             planned_total_bytes = 0,
             applied_file_count = 0,
             retained_copy_status = 'none',
             last_actor_kind = EXCLUDED.last_actor_kind,
             last_actor_user_id = EXCLUDED.last_actor_user_id
       RETURNING *`,
      [input.projectId, operationId, cohortKey, actor.kind, actor.kind === "user" ? actor.userId : null],
    );
    const row = result.rows[0];
    if (!row) throw new DatabaseError("Project workspace rollout start returned no row");
    await appendAuditEvent(client, row, previousState, actor);
    return row;
  });
}

export async function completeProjectWorkspaceQuiesce(
  pool: PgPool,
  input: { projectId: string; operationId: string; actor?: ProjectWorkspaceRolloutActor },
): Promise<ProjectWorkspaceRolloutRow> {
  return withRolloutTransaction(pool, async (client) => {
    await lockProject(client, input.projectId);
    const current = await requireOperation(client, input.projectId, input.operationId);
    if (current.state === "quiesced") return current;
    requireTransition(current.state, "quiesced");
    const inFlight = await client.query<{ status: string; count: string }>(
      `SELECT s.status, COUNT(*)::text AS count
         FROM agent_sessions s
         JOIN tasks t ON t.id = s.task_id
        WHERE t.project_id = $1
          AND s.status = ANY($2::text[])
        GROUP BY s.status
        ORDER BY s.status`,
      [input.projectId, [...PROJECT_WORKSPACE_ROLLOUT_IN_FLIGHT_SESSION_STATUSES]],
    );
    if (inFlight.rows.length > 0) {
      throw new ProjectWorkspaceRolloutConflictError(
        "Project still has in-flight agent sessions",
        "PROJECT_WORKSPACE_ROLLOUT_NOT_DRAINED",
      );
    }
    return updateState(client, current, "quiesced", {}, input.actor ?? SYSTEM_ROLLOUT_ACTOR);
  });
}

export async function transitionProjectWorkspaceRollout(
  pool: PgPool,
  input: {
    projectId: string;
    operationId: string;
    toState: "failed" | "rolled_back";
    errorCode?: string | null;
    reportFingerprint?: string | null;
    actor?: ProjectWorkspaceRolloutActor;
  },
): Promise<ProjectWorkspaceRolloutRow> {
  if (input.toState !== "failed" && input.toState !== "rolled_back") {
    throw new ProjectWorkspaceRolloutConflictError(
      "Production rollout transitions require their dedicated transactional operation",
      "PROJECT_WORKSPACE_ROLLOUT_DEDICATED_TRANSITION_REQUIRED",
    );
  }
  validateDiagnostics(input.errorCode ?? null, input.reportFingerprint ?? null);
  if (input.toState === "failed" && !input.errorCode) {
    throw new ProjectWorkspaceRolloutConflictError(
      "A failed project workspace rollout requires a bounded error code",
      "PROJECT_WORKSPACE_ROLLOUT_INVALID_DIAGNOSTIC",
    );
  }
  if (input.toState !== "failed" && input.errorCode) {
    throw new ProjectWorkspaceRolloutConflictError(
      "Only a failed project workspace rollout may record an error code",
      "PROJECT_WORKSPACE_ROLLOUT_INVALID_DIAGNOSTIC",
    );
  }
  return withRolloutTransaction(pool, async (client) => {
    await lockProject(client, input.projectId);
    const current = await requireOperation(client, input.projectId, input.operationId);
    if (current.state === input.toState) {
      const errorCodeMatches = input.errorCode == null || input.errorCode === current.error_code;
      const reportFingerprintMatches =
        input.reportFingerprint == null || input.reportFingerprint === current.report_fingerprint;
      if (!errorCodeMatches || !reportFingerprintMatches) {
        throw new ProjectWorkspaceRolloutConflictError(
          "Project workspace rollout retry diagnostics do not match durable authority",
          "PROJECT_WORKSPACE_ROLLOUT_RETRY_MISMATCH",
        );
      }
      return current;
    }
    if (
      input.toState === "rolled_back" &&
      (await hasDurableApplyAuthority(client, input.projectId, input.operationId))
    ) {
      throw new ProjectWorkspaceRolloutConflictError(
        "A rollout with durable apply authority must use exact receipt-aware rollback",
        "PROJECT_WORKSPACE_ROLLOUT_ROLLBACK_ENGINE_REQUIRED",
      );
    }
    requireTransition(current.state, input.toState);
    return updateState(
      client,
      current,
      input.toState,
      {
        errorCode: input.errorCode ?? null,
        reportFingerprint: input.reportFingerprint ?? null,
      },
      input.actor ?? SYSTEM_ROLLOUT_ACTOR,
    );
  });
}

/** Atomically persists the immutable hashed plan/receipts and enters applying. */
export async function beginProjectWorkspaceRolloutApply(
  pool: PgPool,
  input: {
    projectId: string;
    operationId: string;
    plan: WorkspaceRolloutPlan;
    actor?: ProjectWorkspaceRolloutActor;
  },
): Promise<ProjectWorkspaceRolloutRow> {
  if (input.plan.status !== "ready") {
    throw new ProjectWorkspaceRolloutConflictError(
      "A blocked project workspace rollout plan cannot be applied",
      "PROJECT_WORKSPACE_ROLLOUT_PLAN_BLOCKED",
    );
  }
  const actor = input.actor ?? SYSTEM_ROLLOUT_ACTOR;
  return withRolloutTransaction(pool, async (client) => {
    await lockProject(client, input.projectId);
    const current = await requireOperation(client, input.projectId, input.operationId);
    if (current.state === "applying") {
      if (current.plan_fingerprint !== input.plan.planFingerprint) {
        throw new ProjectWorkspaceRolloutConflictError(
          "Project workspace rollout resume plan does not match durable authority",
          "PROJECT_WORKSPACE_ROLLOUT_PLAN_DRIFT",
        );
      }
      return current;
    }
    requireTransition(current.state, "applying");
    if (
      current.plan_fingerprint !== input.plan.planFingerprint ||
      current.report_fingerprint !== input.plan.planFingerprint
    ) {
      throw new ProjectWorkspaceRolloutConflictError(
        "Project workspace rollout apply requires the latest durable dry-run",
        "PROJECT_WORKSPACE_ROLLOUT_DRY_RUN_REQUIRED",
      );
    }
    await client.query(
      `INSERT INTO project_workspace_rollout_plans (
         project_id, operation_id, plan_fingerprint, manifest_fingerprint,
         source_fingerprint, target_fingerprint, target_existed, entry_count, total_bytes,
         actor_kind, actor_user_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        input.projectId,
        input.operationId,
        input.plan.planFingerprint,
        input.plan.manifestFingerprint,
        input.plan.sourceFingerprint,
        input.plan.targetFingerprint,
        input.plan.targetExisted,
        input.plan.entries.length,
        input.plan.summary.totalBytes,
        actor.kind,
        actor.kind === "user" ? actor.userId : null,
      ],
    );
    if (input.plan.entries.length > 0) {
      for (let offset = 0; offset < input.plan.entries.length; offset += WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE) {
        const entries = input.plan.entries.slice(offset, offset + WORKSPACE_PROJECT_ROLLOUT_INSERT_BATCH_SIZE);
        await client.query(
          `INSERT INTO project_workspace_rollout_receipts (
           project_id, operation_id, ordinal, destination_path_hash, source_kind,
           source_id, source_path_hash, entry_kind, byte_sha256, size_bytes, mode_bits
         )
         SELECT $1, $2, receipt.*
           FROM UNNEST(
             $3::integer[], $4::text[], $5::text[], $6::uuid[], $7::text[],
             $8::text[], $9::text[], $10::bigint[], $11::integer[]
           ) AS receipt(
             ordinal, destination_path_hash, source_kind, source_id, source_path_hash,
             entry_kind, byte_sha256, size_bytes, mode_bits
           )`,
          [
            input.projectId,
            input.operationId,
            entries.map((entry) => entry.ordinal),
            entries.map((entry) => sha256(entry.destinationRelativePath)),
            entries.map((entry) => entry.sourceKind),
            entries.map((entry) => entry.sourceId),
            entries.map((entry) => sha256(entry.sourceRelativePath)),
            entries.map((entry) => entry.entryKind),
            entries.map((entry) => entry.sha256),
            entries.map((entry) => entry.sizeBytes),
            entries.map((entry) => entry.mode),
          ],
        );
      }
      // Same transaction as the plan/receipts insert above, so a plan row and
      // its durable manifest can never disagree (migration 197).
      await insertProjectWorkspaceRolloutManifest(client, {
        projectId: input.projectId,
        operationId: input.operationId,
        entries: input.plan.entries,
      });
    }
    const result = await client.query<ProjectWorkspaceRolloutRow>(
      `UPDATE project_workspace_rollout_state
          SET state = 'applying', updated_at = NOW(), apply_started_at = NOW(),
              plan_fingerprint = $3, manifest_fingerprint = $4,
              target_existed = $5, last_actor_kind = $6, last_actor_user_id = $7
        WHERE project_id = $1 AND operation_id = $2 AND state = 'quiesced'
        RETURNING *`,
      [
        input.projectId,
        input.operationId,
        input.plan.planFingerprint,
        input.plan.manifestFingerprint,
        input.plan.targetExisted,
        actor.kind,
        actor.kind === "user" ? actor.userId : null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new DatabaseError("Project workspace rollout apply lost durable authority");
    await appendAuditEvent(client, row, current.state, actor);
    return row;
  });
}

export async function recordProjectWorkspaceRolloutDryRun(
  pool: PgPool,
  input: {
    projectId: string;
    operationId: string;
    plan: WorkspaceRolloutPlan;
    actor?: ProjectWorkspaceRolloutActor;
  },
): Promise<ProjectWorkspaceRolloutRow> {
  const actor = input.actor ?? SYSTEM_ROLLOUT_ACTOR;
  return withRolloutTransaction(pool, async (client) => {
    await lockProject(client, input.projectId);
    const current = await requireOperation(client, input.projectId, input.operationId);
    if (current.state !== "quiesced") {
      throw new ProjectWorkspaceRolloutConflictError(
        "Project workspace rollout dry-run requires quiesced authority",
        "PROJECT_WORKSPACE_ROLLOUT_NOT_QUIESCED",
      );
    }
    const result = await client.query<ProjectWorkspaceRolloutRow>(
      `UPDATE project_workspace_rollout_state
          SET updated_at = NOW(), report_fingerprint = $3, plan_fingerprint = $3,
              manifest_fingerprint = $4, target_existed = $5,
              planned_entry_count = $6, planned_total_bytes = $7,
              last_actor_kind = $8, last_actor_user_id = $9
        WHERE project_id = $1 AND operation_id = $2 AND state = 'quiesced'
        RETURNING *`,
      [
        input.projectId,
        input.operationId,
        input.plan.planFingerprint,
        input.plan.manifestFingerprint,
        input.plan.targetExisted,
        input.plan.entries.length,
        input.plan.summary.totalBytes,
        actor.kind,
        actor.kind === "user" ? actor.userId : null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new DatabaseError("Project workspace rollout dry-run lost durable authority");
    await appendAuditEvent(client, row, current.state, actor);
    return row;
  });
}

/** Verifies durable receipt completion, archives drained sessions, and enters applied atomically. */
export async function completeProjectWorkspaceRolloutApply(
  pool: PgPool,
  input: {
    projectId: string;
    operationId: string;
    artifactsRoot?: string;
    actor?: ProjectWorkspaceRolloutActor;
  },
): Promise<ProjectWorkspaceRolloutRow> {
  const actor = input.actor ?? SYSTEM_ROLLOUT_ACTOR;
  return withRolloutTransaction(pool, async (client) => {
    await lockProject(client, input.projectId);
    const current = await requireOperation(client, input.projectId, input.operationId);
    if (current.state === "applied") return current;
    requireTransition(current.state, "applied");
    const receipt = await client.query<{ planned: string; published: string; files: string }>(
      `SELECT COUNT(*)::text AS planned,
              COUNT(*) FILTER (WHERE status = 'published')::text AS published,
              COUNT(*) FILTER (WHERE status = 'published' AND entry_kind = 'file')::text AS files
         FROM project_workspace_rollout_receipts
        WHERE project_id = $1 AND operation_id = $2`,
      [input.projectId, input.operationId],
    );
    const counts = receipt.rows[0];
    if (!counts || counts.planned !== counts.published) {
      throw new ProjectWorkspaceRolloutConflictError(
        "Project workspace rollout receipts are incomplete",
        "PROJECT_WORKSPACE_ROLLOUT_RECEIPTS_INCOMPLETE",
      );
    }
    const canonicalCwdPath = resolveProjectWorkspacePath(input.projectId, input.artifactsRoot);
    await client.query(
      `UPDATE agent_sessions s
          SET status = 'archived', cwd_path = $2, updated_at = NOW()
         FROM tasks t
        WHERE s.task_id = t.id
          AND t.project_id = $1
          AND (s.status <> 'archived' OR s.cwd_path <> $2)`,
      [input.projectId, canonicalCwdPath],
    );
    const result = await client.query<ProjectWorkspaceRolloutRow>(
      `UPDATE project_workspace_rollout_state
          SET state = 'applied', updated_at = NOW(), applied_at = NOW(),
              applied_file_count = $3, last_actor_kind = $4, last_actor_user_id = $5
        WHERE project_id = $1 AND operation_id = $2 AND state = 'applying'
        RETURNING *`,
      [
        input.projectId,
        input.operationId,
        Number(counts.files),
        actor.kind,
        actor.kind === "user" ? actor.userId : null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new DatabaseError("Project workspace rollout completion lost durable authority");
    await appendAuditEvent(client, row, current.state, actor);
    return row;
  });
}

export async function loadProjectWorkspaceRolloutReceipts(
  client: Pick<RolloutClient, "query">,
  projectId: string,
  operationId: string,
): Promise<ProjectWorkspaceRolloutReceiptRow[]> {
  const result = await client.query<ProjectWorkspaceRolloutReceiptRow>(
    `SELECT ordinal, destination_path_hash, source_kind, source_id, source_path_hash,
            entry_kind, byte_sha256, size_bytes, mode_bits, status
       FROM project_workspace_rollout_receipts
      WHERE project_id = $1 AND operation_id = $2
      ORDER BY ordinal`,
    [projectId, operationId],
  );
  return result.rows;
}

/**
 * The plan header row backing durable-manifest rollback recovery: the
 * fingerprints and `target_fingerprint` a plan committed at apply time,
 * independent of the live sources `reconstructPlan` re-derives.
 */
export async function loadProjectWorkspaceRolloutPlanRow(
  client: Pick<RolloutClient, "query">,
  projectId: string,
  operationId: string,
): Promise<ProjectWorkspaceRolloutPlanRow | null> {
  const result = await client.query<ProjectWorkspaceRolloutPlanRow>(
    `SELECT plan_fingerprint, manifest_fingerprint, source_fingerprint, target_fingerprint,
            target_existed, entry_count, total_bytes
       FROM project_workspace_rollout_plans
      WHERE project_id = $1 AND operation_id = $2`,
    [projectId, operationId],
  );
  return result.rows[0] ?? null;
}

/** A durable apply plan means rollback must inspect and retire exact receipts, even after failure. */
export async function hasProjectWorkspaceRolloutApplyAuthority(
  client: Pick<RolloutClient, "query">,
  projectId: string,
  operationId: string,
): Promise<boolean> {
  return hasDurableApplyAuthority(client, projectId, operationId);
}

export async function markProjectWorkspaceRolloutReceipt(
  client: Pick<RolloutClient, "query">,
  input: {
    projectId: string;
    operationId: string;
    ordinal: number;
    fromStatus: "planned" | "published" | "rolling_back";
    toStatus: "published" | "rolling_back" | "rolled_back";
  },
): Promise<void> {
  const timestamp =
    input.toStatus === "published"
      ? "published_at"
      : input.toStatus === "rolled_back"
        ? "rolled_back_at"
        : "rollback_started_at";
  const result = await client.query(
    `UPDATE project_workspace_rollout_receipts
        SET status = $5, ${timestamp} = NOW()
      WHERE project_id = $1 AND operation_id = $2 AND ordinal = $3 AND status = $4
      RETURNING ordinal`,
    [input.projectId, input.operationId, input.ordinal, input.fromStatus, input.toStatus],
  );
  if (result.rowCount !== 1) {
    throw new ProjectWorkspaceRolloutConflictError(
      "Project workspace rollout receipt state changed",
      "PROJECT_WORKSPACE_ROLLOUT_RECEIPT_DRIFT",
    );
  }
}

export async function completeProjectWorkspaceRolloutRollback(
  pool: PgPool,
  input: {
    projectId: string;
    operationId: string;
    retainedCopyStatus: "removed" | "retained_enabled_rollback";
    /** Defaults to `not_applicable`: most rollback exits never run the plan engine at all. */
    rollbackSource?: ProjectWorkspaceRolloutSource;
    actor?: ProjectWorkspaceRolloutActor;
  },
): Promise<ProjectWorkspaceRolloutRow> {
  const actor = input.actor ?? SYSTEM_ROLLOUT_ACTOR;
  const rollbackSource = input.rollbackSource ?? "not_applicable";
  return withRolloutTransaction(pool, async (client) => {
    await lockProject(client, input.projectId);
    const current = await requireOperation(client, input.projectId, input.operationId);
    if (current.state === "rolled_back") return current;
    requireTransition(current.state, "rolled_back");
    await client.query(`UPDATE projects SET workspace_model_enabled = FALSE WHERE id = $1`, [input.projectId]);
    const result = await client.query<ProjectWorkspaceRolloutRow>(
      `UPDATE project_workspace_rollout_state
          SET state = 'rolled_back', updated_at = NOW(), rolled_back_at = NOW(),
              error_code = NULL, retained_copy_status = $3,
              last_actor_kind = $4, last_actor_user_id = $5, last_rollback_source = $7
        WHERE project_id = $1 AND operation_id = $2 AND state = $6
        RETURNING *`,
      [
        input.projectId,
        input.operationId,
        input.retainedCopyStatus,
        actor.kind,
        actor.kind === "user" ? actor.userId : null,
        current.state,
        rollbackSource,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new DatabaseError("Project workspace rollout rollback lost durable authority");
    await appendAuditEvent(client, row, current.state, actor, rollbackSource);
    return row;
  });
}

/**
 * Atomically couples a complete project PATCH with the rollout lifecycle.
 * The callback runs only after project/state locks and is rolled back with the
 * state/event writes on any failure, so mixed PATCH requests cannot partially
 * mutate unrelated project fields.
 */
export async function withProjectWorkspaceModelFlagTransition<T>(
  pool: PgPool,
  input: {
    projectId: string;
    enabled: boolean;
    actor?: ProjectWorkspaceRolloutActor;
    beforeProjectLock?: (client: ProjectWorkspaceRolloutClient) => Promise<void>;
  },
  updateProject: (client: ProjectWorkspaceRolloutClient) => Promise<T>,
): Promise<T> {
  return withRolloutTransaction(pool, async (client) => {
    await input.beforeProjectLock?.(client);
    await lockProject(client, input.projectId);
    const current = await loadStateForUpdate(client, input.projectId);
    if (input.enabled && current?.state !== "applied" && current?.state !== "enabled") {
      throw new ProjectWorkspaceRolloutConflictError(
        "Project workspace rollout must be applied before enabling shared workspace mode",
        "PROJECT_WORKSPACE_ROLLOUT_NOT_APPLIED",
      );
    }
    const updated = await updateProject(client);
    if (input.enabled && current?.state === "applied") {
      await updateState(client, current, "enabled", {}, input.actor ?? SYSTEM_ROLLOUT_ACTOR);
    } else if (!input.enabled && (current?.state === "applied" || current?.state === "enabled")) {
      await updateState(
        client,
        current,
        "rolled_back",
        { retainedCopyStatus: "retained_enabled_rollback" },
        input.actor ?? SYSTEM_ROLLOUT_ACTOR,
      );
    }
    return updated;
  });
}

function isTerminalForNewOperation(state: ProjectWorkspaceRolloutState): boolean {
  return state === "rolled_back";
}

async function hasDurableApplyAuthority(
  client: Pick<RolloutClient, "query">,
  projectId: string,
  operationId: string,
): Promise<boolean> {
  const result = await client.query<{ has_plan: boolean; has_receipts: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM project_workspace_rollout_plans
        WHERE project_id = $1 AND operation_id = $2
     ) AS has_plan,
     EXISTS (
       SELECT 1 FROM project_workspace_rollout_receipts
        WHERE project_id = $1 AND operation_id = $2
     ) AS has_receipts`,
    [projectId, operationId],
  );
  return Boolean(result.rows[0]?.has_plan || result.rows[0]?.has_receipts);
}

function requireTransition(from: ProjectWorkspaceRolloutState, to: ProjectWorkspaceRolloutState): void {
  if (!ALLOWED_TRANSITIONS[from].has(to)) {
    throw new ProjectWorkspaceRolloutConflictError(
      `Invalid project workspace rollout transition from ${from} to ${to}`,
      "PROJECT_WORKSPACE_ROLLOUT_INVALID_TRANSITION",
    );
  }
}

function validateDiagnostics(errorCode: string | null, reportFingerprint: string | null): void {
  if (errorCode !== null && !/^[A-Z][A-Z0-9_]{0,63}$/.test(errorCode)) {
    throw new ProjectWorkspaceRolloutConflictError(
      "Project workspace rollout error code is invalid",
      "PROJECT_WORKSPACE_ROLLOUT_INVALID_DIAGNOSTIC",
    );
  }
  if (reportFingerprint !== null && !/^[a-f0-9]{64}$/.test(reportFingerprint)) {
    throw new ProjectWorkspaceRolloutConflictError(
      "Project workspace rollout report fingerprint is invalid",
      "PROJECT_WORKSPACE_ROLLOUT_INVALID_DIAGNOSTIC",
    );
  }
}

function validateCohortKey(cohortKey: string): void {
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(cohortKey)) {
    throw new ProjectWorkspaceRolloutConflictError(
      "Project workspace rollout cohort key is invalid",
      "PROJECT_WORKSPACE_ROLLOUT_INVALID_COHORT",
    );
  }
}

async function lockProject(client: RolloutClient, projectId: string): Promise<void> {
  const project = await client.query<{ id: string }>(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [projectId]);
  if (!project.rows[0]) throw new NotFoundError("project", projectId);
}

async function loadStateForUpdate(
  client: RolloutClient,
  projectId: string,
): Promise<ProjectWorkspaceRolloutRow | null> {
  const result = await client.query<ProjectWorkspaceRolloutRow>(
    `SELECT * FROM project_workspace_rollout_state WHERE project_id = $1 FOR UPDATE`,
    [projectId],
  );
  return result.rows[0] ?? null;
}

async function requireOperation(
  client: RolloutClient,
  projectId: string,
  operationId: string,
): Promise<ProjectWorkspaceRolloutRow> {
  const current = await loadStateForUpdate(client, projectId);
  if (!current || current.operation_id !== operationId) {
    throw new ProjectWorkspaceRolloutConflictError(
      "Project workspace rollout operation does not match current authority",
      "PROJECT_WORKSPACE_ROLLOUT_OPERATION_MISMATCH",
    );
  }
  return current;
}

async function updateState(
  client: RolloutClient,
  current: ProjectWorkspaceRolloutRow,
  toState: ProjectWorkspaceRolloutState,
  diagnostics: {
    errorCode?: string | null;
    reportFingerprint?: string | null;
    retainedCopyStatus?: ProjectWorkspaceRolloutRow["retained_copy_status"];
  },
  actor: ProjectWorkspaceRolloutActor,
): Promise<ProjectWorkspaceRolloutRow> {
  const timestampColumn: Partial<Record<ProjectWorkspaceRolloutState, string>> = {
    quiesced: "quiesced_at",
    applying: "apply_started_at",
    applied: "applied_at",
    enabled: "enabled_at",
    rolled_back: "rolled_back_at",
    failed: "failed_at",
  };
  const stateTimestamp = timestampColumn[toState];
  if (toState === "enabled") {
    await client.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [current.project_id]);
  } else if (toState === "rolled_back" || toState === "failed") {
    await client.query(`UPDATE projects SET workspace_model_enabled = FALSE WHERE id = $1`, [current.project_id]);
  }
  const result = await client.query<ProjectWorkspaceRolloutRow>(
    `UPDATE project_workspace_rollout_state
        SET state = $3,
            updated_at = NOW(),
            ${stateTimestamp ? `${stateTimestamp} = NOW(),` : ""}
            error_code = $4,
            report_fingerprint = COALESCE($5, report_fingerprint),
            last_actor_kind = $7,
            last_actor_user_id = $8,
            retained_copy_status = COALESCE($9, retained_copy_status)
      WHERE project_id = $1
        AND operation_id = $2
        AND state = $6
      RETURNING *`,
    [
      current.project_id,
      current.operation_id,
      toState,
      diagnostics.errorCode ?? null,
      diagnostics.reportFingerprint ?? null,
      current.state,
      actor.kind,
      actor.kind === "user" ? actor.userId : null,
      diagnostics.retainedCopyStatus ?? null,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new DatabaseError("Project workspace rollout transition lost durable authority");
  await appendAuditEvent(client, row, current.state, actor);
  return row;
}

async function appendAuditEvent(
  client: RolloutClient,
  row: ProjectWorkspaceRolloutRow,
  fromState: ProjectWorkspaceRolloutState | null,
  actor: ProjectWorkspaceRolloutActor,
  rollbackSource: ProjectWorkspaceRolloutSource = "not_applicable",
): Promise<void> {
  await client.query(
    `INSERT INTO project_workspace_rollout_events (
       project_id, operation_id, cohort_key, from_state, to_state, error_code, report_fingerprint,
       actor_kind, actor_user_id, retained_copy_status, planned_entry_count, planned_total_bytes,
       rollback_source
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      row.project_id,
      row.operation_id,
      row.cohort_key,
      fromState,
      row.state,
      row.error_code,
      row.report_fingerprint,
      actor.kind,
      actor.kind === "user" ? actor.userId : null,
      row.retained_copy_status ?? "none",
      row.planned_entry_count ?? 0,
      row.planned_total_bytes ?? 0,
      rollbackSource,
    ],
  );
}

async function withRolloutTransaction<T>(pool: PgPool, run: (client: RolloutClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let closed = false;
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    closed = true;
    return result;
  } catch (error) {
    if (!closed) await client.query("ROLLBACK").catch(() => undefined);
    if (error instanceof WorkerError) throw error;
    throw new DatabaseError("Project workspace rollout transaction failed", error instanceof Error ? error : undefined);
  } finally {
    client.release();
  }
}
