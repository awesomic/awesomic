import { createHash } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { WorkerError } from "@/shared/index.ts";

export const PROJECT_WORKSPACE_REPAIR_KINDS = [
  "path_normalization",
  "case_collision",
  "duplicate_destination",
  "folder_structure",
  "legacy_namespace",
  "tombstone_missing",
  "session_interruption",
  "mixed",
] as const;

export type ProjectWorkspaceRepairKind = (typeof PROJECT_WORKSPACE_REPAIR_KINDS)[number];

export const PROJECT_WORKSPACE_REPAIR_OPERATION_STATUSES = [
  "planned",
  "applying",
  "applied",
  "rolling_back",
  "rolled_back",
  "failed",
] as const;

export type ProjectWorkspaceRepairOperationStatus = (typeof PROJECT_WORKSPACE_REPAIR_OPERATION_STATUSES)[number];

export const PROJECT_WORKSPACE_REPAIR_ENTRY_STATUSES = ["planned", "applied", "rolled_back", "skipped"] as const;
export type ProjectWorkspaceRepairEntryStatus = (typeof PROJECT_WORKSPACE_REPAIR_ENTRY_STATUSES)[number];

export const PROJECT_WORKSPACE_REPAIR_ENTRY_ACTIONS = [
  "rename",
  "reparent",
  "restamp",
  "create_folder",
  "tombstone_folder",
  "tombstone_missing",
  "interrupt",
  "namespace_legacy_task",
] as const;

export type ProjectWorkspaceRepairEntryAction = (typeof PROJECT_WORKSPACE_REPAIR_ENTRY_ACTIONS)[number];
export type ProjectWorkspaceRepairEntityKind = "file" | "folder" | "session" | "legacy_task";
export type ProjectWorkspaceRepairRestoreCapability = "full" | "metadata_only" | "none" | "not_applicable";
export type ProjectWorkspaceRepairActor = { kind: "system" } | { kind: "user"; userId: string };
export type ProjectWorkspaceRepairDescriptor = Record<string, unknown>;
export type ProjectWorkspaceRepairQueryable = Pick<PgPool, "query">;

export interface ProjectWorkspaceRepairOperationRow {
  id: string;
  project_id: string;
  repair_kind: ProjectWorkspaceRepairKind;
  actor_kind: "user" | "system";
  actor_user_id: string | null;
  approved_scope_hash: string;
  plan_fingerprint: string;
  precondition_hash: string;
  access_authority_before_hash: string;
  access_authority_after_hash: string | null;
  status: ProjectWorkspaceRepairOperationStatus;
  planned_entry_count: number;
  applied_entry_count: number;
  skipped_entry_count: number;
  rollout_operation_id: string | null;
  error_code: string | null;
  apply_started_at: Date | string | null;
  applied_at: Date | string | null;
  rollback_started_at: Date | string | null;
  rolled_back_at: Date | string | null;
  failed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ProjectWorkspaceRepairEntryRow {
  operation_id: string;
  ordinal: number;
  entity_kind: ProjectWorkspaceRepairEntityKind;
  entity_id: string;
  action: ProjectWorkspaceRepairEntryAction;
  before_descriptor: ProjectWorkspaceRepairDescriptor;
  after_descriptor: ProjectWorkspaceRepairDescriptor;
  before_hash: string;
  after_hash: string;
  restore_capability: ProjectWorkspaceRepairRestoreCapability;
  status: ProjectWorkspaceRepairEntryStatus;
  error_code: string | null;
  applied_at: Date | string | null;
  rolled_back_at: Date | string | null;
  skipped_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ProjectWorkspaceRepairJournal {
  operation: ProjectWorkspaceRepairOperationRow;
  entries: ProjectWorkspaceRepairEntryRow[];
}

export interface PlannedProjectWorkspaceRepairEntry {
  ordinal: number;
  entityKind: ProjectWorkspaceRepairEntityKind;
  entityId: string;
  action: ProjectWorkspaceRepairEntryAction;
  beforeDescriptor: ProjectWorkspaceRepairDescriptor;
  afterDescriptor: ProjectWorkspaceRepairDescriptor;
  beforeHash: string;
  afterHash: string;
  restoreCapability: ProjectWorkspaceRepairRestoreCapability;
}

export interface CreateProjectWorkspaceRepairJournalInput {
  operationId: string;
  projectId: string;
  repairKind: ProjectWorkspaceRepairKind;
  actor: ProjectWorkspaceRepairActor;
  approvedScopeHash: string;
  planFingerprint: string;
  preconditionHash: string;
  accessAuthorityBeforeHash: string;
  rolloutOperationId?: string | null;
  entries: PlannedProjectWorkspaceRepairEntry[];
}

export class ProjectWorkspaceRepairConflictError extends WorkerError {
  constructor(message: string) {
    super(message, "PROJECT_WORKSPACE_REPAIR_CONFLICT", 409);
    this.name = "ProjectWorkspaceRepairConflictError";
  }
}

/** Hashes canonical JSON, so object key order cannot change receipt authority. */
export function hashProjectWorkspaceRepairDescriptor(descriptor: ProjectWorkspaceRepairDescriptor): string {
  return createHash("sha256").update(canonicalJson(descriptor)).digest("hex");
}

/**
 * Create the immutable plan journal, or return the exact existing journal on
 * replay. The caller must pass a transaction client: header + entries are one
 * authority boundary and must commit or roll back together.
 */
export async function createProjectWorkspaceRepairJournal(
  client: ProjectWorkspaceRepairQueryable,
  input: CreateProjectWorkspaceRepairJournalInput,
): Promise<{ created: boolean; journal: ProjectWorkspaceRepairJournal }> {
  validateCreateInput(input);
  const actorUserId = input.actor.kind === "user" ? input.actor.userId : null;
  const inserted = await client.query<ProjectWorkspaceRepairOperationRow>(
    `INSERT INTO project_workspace_repair_operations (
       id, project_id, repair_kind, actor_kind, actor_user_id,
       approved_scope_hash, plan_fingerprint, precondition_hash,
       access_authority_before_hash, planned_entry_count, rollout_operation_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (id) DO NOTHING
     RETURNING *`,
    [
      input.operationId,
      input.projectId,
      input.repairKind,
      input.actor.kind,
      actorUserId,
      input.approvedScopeHash,
      input.planFingerprint,
      input.preconditionHash,
      input.accessAuthorityBeforeHash,
      input.entries.length,
      input.rolloutOperationId ?? null,
    ],
  );
  const operation = inserted.rows[0];
  if (!operation) {
    const existing = await loadProjectWorkspaceRepairJournal(client, input.operationId);
    if (!existing) throw new ProjectWorkspaceRepairConflictError("repair operation conflict returned no journal");
    assertJournalMatchesInput(existing, input);
    return { created: false, journal: existing };
  }

  if (input.entries.length > 0) {
    await client.query(
      `INSERT INTO project_workspace_repair_entries (
         operation_id, ordinal, entity_kind, entity_id, action,
         before_descriptor, after_descriptor, before_hash, after_hash, restore_capability
       )
       SELECT $1, entry.*
         FROM UNNEST(
           $2::integer[], $3::text[], $4::uuid[], $5::text[],
           $6::jsonb[], $7::jsonb[], $8::text[], $9::text[], $10::text[]
         ) AS entry(
           ordinal, entity_kind, entity_id, action,
           before_descriptor, after_descriptor, before_hash, after_hash, restore_capability
         )`,
      [
        input.operationId,
        input.entries.map((entry) => entry.ordinal),
        input.entries.map((entry) => entry.entityKind),
        input.entries.map((entry) => entry.entityId),
        input.entries.map((entry) => entry.action),
        input.entries.map((entry) => JSON.stringify(entry.beforeDescriptor)),
        input.entries.map((entry) => JSON.stringify(entry.afterDescriptor)),
        input.entries.map((entry) => entry.beforeHash),
        input.entries.map((entry) => entry.afterHash),
        input.entries.map((entry) => entry.restoreCapability),
      ],
    );
  }
  return {
    created: true,
    journal: {
      operation,
      entries: input.entries.map((entry) => plannedEntryRow(input.operationId, entry)),
    },
  };
}

export async function loadProjectWorkspaceRepairJournal(
  client: ProjectWorkspaceRepairQueryable,
  operationId: string,
  options: { forUpdate?: boolean } = {},
): Promise<ProjectWorkspaceRepairJournal | null> {
  assertUuid(operationId, "operationId");
  const operationResult = await client.query<ProjectWorkspaceRepairOperationRow>(
    `SELECT * FROM project_workspace_repair_operations WHERE id = $1${options.forUpdate ? " FOR UPDATE" : ""}`,
    [operationId],
  );
  const operation = operationResult.rows[0];
  if (!operation) return null;
  const entriesResult = await client.query<ProjectWorkspaceRepairEntryRow>(
    `SELECT * FROM project_workspace_repair_entries WHERE operation_id = $1 ORDER BY ordinal ASC${
      options.forUpdate ? " FOR UPDATE" : ""
    }`,
    [operationId],
  );
  return {
    operation,
    entries: entriesResult.rows.map((row) => ({
      ...row,
      before_descriptor: normalizeDescriptor(row.before_descriptor),
      after_descriptor: normalizeDescriptor(row.after_descriptor),
    })),
  };
}

const OPERATION_TRANSITIONS: Record<
  ProjectWorkspaceRepairOperationStatus,
  ReadonlySet<ProjectWorkspaceRepairOperationStatus>
> = {
  planned: new Set(["applying", "failed"]),
  applying: new Set(["applied", "rolling_back", "failed"]),
  applied: new Set(["rolling_back"]),
  rolling_back: new Set(["rolled_back", "failed"]),
  rolled_back: new Set(),
  failed: new Set(["rolling_back"]),
};

export interface UpdateProjectWorkspaceRepairOperationInput {
  operationId: string;
  expectedStatus: ProjectWorkspaceRepairOperationStatus;
  nextStatus: ProjectWorkspaceRepairOperationStatus;
  expectedPlanFingerprint: string;
  expectedPreconditionHash: string;
  expectedAccessAuthorityBeforeHash: string;
  accessAuthorityAfterHash?: string;
  appliedEntryCount?: number;
  skippedEntryCount?: number;
  errorCode?: string | null;
}

export async function updateProjectWorkspaceRepairOperation(
  client: ProjectWorkspaceRepairQueryable,
  input: UpdateProjectWorkspaceRepairOperationInput,
): Promise<ProjectWorkspaceRepairOperationRow> {
  validateOperationUpdate(input);
  const hasErrorCode = Object.hasOwn(input, "errorCode");
  const result = await client.query<ProjectWorkspaceRepairOperationRow>(
    `UPDATE project_workspace_repair_operations
        SET status = $4,
            access_authority_after_hash = COALESCE($5, access_authority_after_hash),
            applied_entry_count = COALESCE($6, applied_entry_count),
            skipped_entry_count = COALESCE($7, skipped_entry_count),
            error_code = CASE WHEN $8::boolean THEN $9 ELSE error_code END,
            apply_started_at = CASE WHEN $4 = 'applying' THEN COALESCE(apply_started_at, NOW()) ELSE apply_started_at END,
            applied_at = CASE WHEN $4 = 'applied' THEN COALESCE(applied_at, NOW()) ELSE applied_at END,
            rollback_started_at = CASE WHEN $4 = 'rolling_back' THEN COALESCE(rollback_started_at, NOW()) ELSE rollback_started_at END,
            rolled_back_at = CASE WHEN $4 = 'rolled_back' THEN COALESCE(rolled_back_at, NOW()) ELSE rolled_back_at END,
            failed_at = CASE WHEN $4 = 'failed' THEN COALESCE(failed_at, NOW()) ELSE failed_at END,
            updated_at = NOW()
      WHERE id = $1 AND status = $2
        AND plan_fingerprint = $3
        AND precondition_hash = $10
        AND access_authority_before_hash = $11
      RETURNING *`,
    [
      input.operationId,
      input.expectedStatus,
      input.expectedPlanFingerprint,
      input.nextStatus,
      input.accessAuthorityAfterHash ?? null,
      input.appliedEntryCount ?? null,
      input.skippedEntryCount ?? null,
      hasErrorCode,
      input.errorCode ?? null,
      input.expectedPreconditionHash,
      input.expectedAccessAuthorityBeforeHash,
    ],
  );
  const updated = result.rows[0];
  if (updated) return updated;

  const current = await loadOperation(client, input.operationId);
  if (current && operationUpdateAlreadyApplied(current, input, hasErrorCode)) return current;
  throw new ProjectWorkspaceRepairConflictError("repair operation status or authority changed");
}

const ENTRY_TRANSITIONS: Record<ProjectWorkspaceRepairEntryStatus, ReadonlySet<ProjectWorkspaceRepairEntryStatus>> = {
  planned: new Set(["applied", "skipped"]),
  applied: new Set(["rolled_back"]),
  rolled_back: new Set(),
  skipped: new Set(),
};

export interface UpdateProjectWorkspaceRepairEntryInput {
  operationId: string;
  ordinal: number;
  expectedStatus: ProjectWorkspaceRepairEntryStatus;
  nextStatus: ProjectWorkspaceRepairEntryStatus;
  expectedBeforeHash: string;
  expectedAfterHash: string;
  errorCode?: string | null;
}

export async function updateProjectWorkspaceRepairEntry(
  client: ProjectWorkspaceRepairQueryable,
  input: UpdateProjectWorkspaceRepairEntryInput,
): Promise<ProjectWorkspaceRepairEntryRow> {
  validateEntryUpdate(input);
  const hasErrorCode = Object.hasOwn(input, "errorCode");
  const result = await client.query<ProjectWorkspaceRepairEntryRow>(
    `UPDATE project_workspace_repair_entries
        SET status = $4,
            error_code = CASE WHEN $7::boolean THEN $8 ELSE error_code END,
            applied_at = CASE WHEN $4 = 'applied' THEN COALESCE(applied_at, NOW()) ELSE applied_at END,
            rolled_back_at = CASE WHEN $4 = 'rolled_back' THEN COALESCE(rolled_back_at, NOW()) ELSE rolled_back_at END,
            skipped_at = CASE WHEN $4 = 'skipped' THEN COALESCE(skipped_at, NOW()) ELSE skipped_at END,
            updated_at = NOW()
      WHERE operation_id = $1 AND ordinal = $2 AND status = $3
        AND before_hash = $5 AND after_hash = $6
      RETURNING *`,
    [
      input.operationId,
      input.ordinal,
      input.expectedStatus,
      input.nextStatus,
      input.expectedBeforeHash,
      input.expectedAfterHash,
      hasErrorCode,
      input.errorCode ?? null,
    ],
  );
  const updated = result.rows[0];
  if (updated) return normalizeEntryRow(updated);

  const current = await loadEntry(client, input.operationId, input.ordinal);
  if (
    current &&
    current.status === input.nextStatus &&
    current.before_hash === input.expectedBeforeHash &&
    current.after_hash === input.expectedAfterHash &&
    (!hasErrorCode || current.error_code === (input.errorCode ?? null))
  ) {
    return current;
  }
  throw new ProjectWorkspaceRepairConflictError("repair entry status or descriptor authority changed");
}

function validateCreateInput(input: CreateProjectWorkspaceRepairJournalInput): void {
  assertUuid(input.operationId, "operationId");
  assertUuid(input.projectId, "projectId");
  if (input.rolloutOperationId) assertUuid(input.rolloutOperationId, "rolloutOperationId");
  if (input.actor.kind === "user") assertUuid(input.actor.userId, "actor.userId");
  for (const hash of [
    input.approvedScopeHash,
    input.planFingerprint,
    input.preconditionHash,
    input.accessAuthorityBeforeHash,
  ]) {
    assertSha256(hash);
  }
  for (const [index, entry] of input.entries.entries()) {
    if (entry.ordinal !== index) throw new ProjectWorkspaceRepairConflictError("repair ordinals must be contiguous");
    assertUuid(entry.entityId, `entries[${index}].entityId`);
    assertSha256(entry.beforeHash);
    assertSha256(entry.afterHash);
    if (hashProjectWorkspaceRepairDescriptor(entry.beforeDescriptor) !== entry.beforeHash) {
      throw new ProjectWorkspaceRepairConflictError("repair before descriptor hash mismatch");
    }
    if (hashProjectWorkspaceRepairDescriptor(entry.afterDescriptor) !== entry.afterHash) {
      throw new ProjectWorkspaceRepairConflictError("repair after descriptor hash mismatch");
    }
    if (entry.action === "tombstone_missing" && entry.restoreCapability !== "metadata_only") {
      throw new ProjectWorkspaceRepairConflictError("missing-object tombstones restore metadata only");
    }
  }
}

function validateOperationUpdate(input: UpdateProjectWorkspaceRepairOperationInput): void {
  assertUuid(input.operationId, "operationId");
  assertSha256(input.expectedPlanFingerprint);
  assertSha256(input.expectedPreconditionHash);
  assertSha256(input.expectedAccessAuthorityBeforeHash);
  if (!OPERATION_TRANSITIONS[input.expectedStatus].has(input.nextStatus)) {
    throw new ProjectWorkspaceRepairConflictError(
      `invalid repair operation transition ${input.expectedStatus} -> ${input.nextStatus}`,
    );
  }
  if (input.accessAuthorityAfterHash) assertSha256(input.accessAuthorityAfterHash);
  if (input.nextStatus === "applied" && input.accessAuthorityAfterHash !== input.expectedAccessAuthorityBeforeHash) {
    throw new ProjectWorkspaceRepairConflictError("repair access authority changed");
  }
  for (const count of [input.appliedEntryCount, input.skippedEntryCount]) {
    if (count !== undefined && (!Number.isSafeInteger(count) || count < 0)) {
      throw new ProjectWorkspaceRepairConflictError("repair entry counts must be non-negative integers");
    }
  }
}

function validateEntryUpdate(input: UpdateProjectWorkspaceRepairEntryInput): void {
  assertUuid(input.operationId, "operationId");
  if (!Number.isSafeInteger(input.ordinal) || input.ordinal < 0) {
    throw new ProjectWorkspaceRepairConflictError("repair ordinal must be a non-negative integer");
  }
  assertSha256(input.expectedBeforeHash);
  assertSha256(input.expectedAfterHash);
  if (!ENTRY_TRANSITIONS[input.expectedStatus].has(input.nextStatus)) {
    throw new ProjectWorkspaceRepairConflictError(
      `invalid repair entry transition ${input.expectedStatus} -> ${input.nextStatus}`,
    );
  }
}

async function loadOperation(
  client: ProjectWorkspaceRepairQueryable,
  operationId: string,
): Promise<ProjectWorkspaceRepairOperationRow | null> {
  const result = await client.query<ProjectWorkspaceRepairOperationRow>(
    `SELECT * FROM project_workspace_repair_operations WHERE id = $1`,
    [operationId],
  );
  return result.rows[0] ?? null;
}

async function loadEntry(
  client: ProjectWorkspaceRepairQueryable,
  operationId: string,
  ordinal: number,
): Promise<ProjectWorkspaceRepairEntryRow | null> {
  const result = await client.query<ProjectWorkspaceRepairEntryRow>(
    `SELECT * FROM project_workspace_repair_entries WHERE operation_id = $1 AND ordinal = $2`,
    [operationId, ordinal],
  );
  return result.rows[0] ? normalizeEntryRow(result.rows[0]) : null;
}

function operationUpdateAlreadyApplied(
  row: ProjectWorkspaceRepairOperationRow,
  input: UpdateProjectWorkspaceRepairOperationInput,
  hasErrorCode: boolean,
): boolean {
  return (
    row.status === input.nextStatus &&
    row.plan_fingerprint === input.expectedPlanFingerprint &&
    row.precondition_hash === input.expectedPreconditionHash &&
    row.access_authority_before_hash === input.expectedAccessAuthorityBeforeHash &&
    (input.accessAuthorityAfterHash === undefined ||
      row.access_authority_after_hash === input.accessAuthorityAfterHash) &&
    (input.appliedEntryCount === undefined || row.applied_entry_count === input.appliedEntryCount) &&
    (input.skippedEntryCount === undefined || row.skipped_entry_count === input.skippedEntryCount) &&
    (!hasErrorCode || row.error_code === (input.errorCode ?? null))
  );
}

function assertJournalMatchesInput(
  journal: ProjectWorkspaceRepairJournal,
  input: CreateProjectWorkspaceRepairJournalInput,
): void {
  const operation = journal.operation;
  const actorUserId = input.actor.kind === "user" ? input.actor.userId : null;
  if (
    operation.project_id !== input.projectId ||
    operation.repair_kind !== input.repairKind ||
    operation.actor_kind !== input.actor.kind ||
    operation.actor_user_id !== actorUserId ||
    operation.approved_scope_hash !== input.approvedScopeHash ||
    operation.plan_fingerprint !== input.planFingerprint ||
    operation.precondition_hash !== input.preconditionHash ||
    operation.access_authority_before_hash !== input.accessAuthorityBeforeHash ||
    operation.rollout_operation_id !== (input.rolloutOperationId ?? null) ||
    operation.planned_entry_count !== input.entries.length ||
    journal.entries.length !== input.entries.length
  ) {
    throw new ProjectWorkspaceRepairConflictError("existing repair operation does not match the requested plan");
  }
  for (const [index, expected] of input.entries.entries()) {
    const actual = journal.entries[index];
    if (
      !actual ||
      actual.ordinal !== expected.ordinal ||
      actual.entity_kind !== expected.entityKind ||
      actual.entity_id !== expected.entityId ||
      actual.action !== expected.action ||
      actual.before_hash !== expected.beforeHash ||
      actual.after_hash !== expected.afterHash ||
      actual.restore_capability !== expected.restoreCapability ||
      canonicalJson(actual.before_descriptor) !== canonicalJson(expected.beforeDescriptor) ||
      canonicalJson(actual.after_descriptor) !== canonicalJson(expected.afterDescriptor)
    ) {
      throw new ProjectWorkspaceRepairConflictError("existing repair entries do not match the requested plan");
    }
  }
}

function plannedEntryRow(
  operationId: string,
  entry: PlannedProjectWorkspaceRepairEntry,
): ProjectWorkspaceRepairEntryRow {
  const now = new Date();
  return {
    operation_id: operationId,
    ordinal: entry.ordinal,
    entity_kind: entry.entityKind,
    entity_id: entry.entityId,
    action: entry.action,
    before_descriptor: entry.beforeDescriptor,
    after_descriptor: entry.afterDescriptor,
    before_hash: entry.beforeHash,
    after_hash: entry.afterHash,
    restore_capability: entry.restoreCapability,
    status: "planned",
    error_code: null,
    applied_at: null,
    rolled_back_at: null,
    skipped_at: null,
    created_at: now,
    updated_at: now,
  };
}

function normalizeEntryRow(row: ProjectWorkspaceRepairEntryRow): ProjectWorkspaceRepairEntryRow {
  return {
    ...row,
    before_descriptor: normalizeDescriptor(row.before_descriptor),
    after_descriptor: normalizeDescriptor(row.after_descriptor),
  };
}

function normalizeDescriptor(value: unknown): ProjectWorkspaceRepairDescriptor {
  const normalized = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
    throw new ProjectWorkspaceRepairConflictError("repair descriptor must be a JSON object");
  }
  return normalized as ProjectWorkspaceRepairDescriptor;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new ProjectWorkspaceRepairConflictError("repair descriptor numbers must be finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  throw new ProjectWorkspaceRepairConflictError("repair descriptor must contain only JSON values");
}

function assertSha256(value: string): void {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new ProjectWorkspaceRepairConflictError("invalid sha256 authority");
}

function assertUuid(value: string, field: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new ProjectWorkspaceRepairConflictError(`${field} must be a UUID`);
  }
}
