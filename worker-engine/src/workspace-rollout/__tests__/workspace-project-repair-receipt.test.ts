import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import {
  type CreateProjectWorkspaceRepairJournalInput,
  createProjectWorkspaceRepairJournal,
  hashProjectWorkspaceRepairDescriptor,
  ProjectWorkspaceRepairConflictError,
  type ProjectWorkspaceRepairEntryRow,
  type ProjectWorkspaceRepairOperationRow,
  type ProjectWorkspaceRepairQueryable,
  updateProjectWorkspaceRepairEntry,
  updateProjectWorkspaceRepairOperation,
} from "../workspace-project-repair-receipt.ts";

const OPERATION_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const ENTITY_ID = "33333333-3333-4333-8333-333333333333";
const ACTOR_ID = "44444444-4444-4444-8444-444444444444";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const HASH_D = "d".repeat(64);

describe("project workspace repair receipts", () => {
  test("canonical descriptor hashes ignore object key order", () => {
    expect(hashProjectWorkspaceRepairDescriptor({ b: 2, a: { y: true, x: [1, null] } })).toBe(
      hashProjectWorkspaceRepairDescriptor({ a: { x: [1, null], y: true }, b: 2 }),
    );
  });

  test("creates one immutable operation plus one bounded entry insert", async () => {
    const before = { name: "before", metadata: { source_path: "before" } };
    const after = { name: "after", metadata: { source_path: "after" } };
    const input = createInput(before, after);
    const operation = operationRow({ planned_entry_count: 1 });
    const db = new QueuedDb([[operation], []]);

    const result = await createProjectWorkspaceRepairJournal(db.queryable(), input);

    expect(result.created).toBe(true);
    expect(result.journal.operation).toBe(operation);
    expect(result.journal.entries).toHaveLength(1);
    expect(
      db.calls.filter((call) => call.sql.includes("INSERT INTO project_workspace_repair_operations")),
    ).toHaveLength(1);
    const entryInsert = db.calls.find((call) => call.sql.includes("INSERT INTO project_workspace_repair_entries"));
    expect(entryInsert?.sql).toContain("UNNEST(");
    expect(entryInsert?.params?.[2]).toEqual(["file"]);
    expect(entryInsert?.params?.[4]).toEqual(["rename"]);
  });

  test("exact create replay returns the existing journal without another write", async () => {
    const before = { name: "before" };
    const after = { name: "after" };
    const input = createInput(before, after);
    const entry = entryRow({
      before_descriptor: before,
      after_descriptor: after,
      before_hash: input.entries[0]?.beforeHash ?? "",
      after_hash: input.entries[0]?.afterHash ?? "",
    });
    const db = new QueuedDb([[], [operationRow({ planned_entry_count: 1 })], [entry]]);

    const result = await createProjectWorkspaceRepairJournal(db.queryable(), input);

    expect(result.created).toBe(false);
    expect(result.journal.entries).toEqual([entry]);
    expect(db.calls.some((call) => call.sql.includes("INSERT INTO project_workspace_repair_entries"))).toBe(false);
  });

  test("create replay rejects a changed precondition before writing", async () => {
    const input = createInput({ name: "before" }, { name: "after" });
    const db = new QueuedDb([
      [],
      [operationRow({ planned_entry_count: 1, precondition_hash: HASH_D })],
      [
        entryRow({
          before_descriptor: input.entries[0]?.beforeDescriptor ?? {},
          after_descriptor: input.entries[0]?.afterDescriptor ?? {},
          before_hash: input.entries[0]?.beforeHash ?? "",
          after_hash: input.entries[0]?.afterHash ?? "",
        }),
      ],
    ]);

    await expect(createProjectWorkspaceRepairJournal(db.queryable(), input)).rejects.toBeInstanceOf(
      ProjectWorkspaceRepairConflictError,
    );
    expect(db.calls.some((call) => call.sql.includes("INSERT INTO project_workspace_repair_entries"))).toBe(false);
  });

  test("missing-object tombstones require explicit metadata-only rollback authority", async () => {
    const before = { storage_locator_hash: HASH_A, absence_probe_count: 2 };
    const after = { deleted_at: "planned" };
    const input = createInput(before, after);
    input.repairKind = "tombstone_missing";
    const first = input.entries[0];
    if (!first) throw new Error("missing fixture entry");
    first.action = "tombstone_missing";
    first.restoreCapability = "none";
    const db = new QueuedDb([]);

    await expect(createProjectWorkspaceRepairJournal(db.queryable(), input)).rejects.toThrow(
      "missing-object tombstones restore metadata only",
    );
    expect(db.calls).toEqual([]);
  });

  test("operation transition is preconditioned and idempotent", async () => {
    const applying = operationRow({ status: "applying", apply_started_at: new Date() });
    const first = new QueuedDb([[applying]]);
    const input = {
      operationId: OPERATION_ID,
      expectedStatus: "planned" as const,
      nextStatus: "applying" as const,
      expectedPlanFingerprint: HASH_B,
      expectedPreconditionHash: HASH_C,
      expectedAccessAuthorityBeforeHash: HASH_A,
    };

    expect(await updateProjectWorkspaceRepairOperation(first.queryable(), input)).toBe(applying);
    expect(first.calls[0]?.sql).toContain("status = $2");
    expect(first.calls[0]?.sql).toContain("plan_fingerprint = $3");
    expect(first.calls[0]?.sql).toContain("precondition_hash = $10");
    expect(first.calls[0]?.sql).toContain("access_authority_before_hash = $11");

    const replay = new QueuedDb([[], [applying]]);
    expect(await updateProjectWorkspaceRepairOperation(replay.queryable(), input)).toBe(applying);
  });

  test("operation completion rejects an access-authority delta", async () => {
    const db = new QueuedDb([]);
    await expect(
      updateProjectWorkspaceRepairOperation(db.queryable(), {
        operationId: OPERATION_ID,
        expectedStatus: "applying",
        nextStatus: "applied",
        expectedPlanFingerprint: HASH_B,
        expectedPreconditionHash: HASH_C,
        expectedAccessAuthorityBeforeHash: HASH_A,
        accessAuthorityAfterHash: HASH_D,
      }),
    ).rejects.toThrow("access authority changed");
    expect(db.calls).toEqual([]);
  });

  test("entry transition binds both descriptor hashes and rejects drift", async () => {
    const applied = entryRow({ status: "applied", applied_at: new Date() });
    const input = {
      operationId: OPERATION_ID,
      ordinal: 0,
      expectedStatus: "planned" as const,
      nextStatus: "applied" as const,
      expectedBeforeHash: HASH_A,
      expectedAfterHash: HASH_B,
    };
    const db = new QueuedDb([[applied]]);
    expect(await updateProjectWorkspaceRepairEntry(db.queryable(), input)).toEqual(applied);
    expect(db.calls[0]?.sql).toContain("before_hash = $5 AND after_hash = $6");

    const drift = new QueuedDb([[], [entryRow({ before_hash: HASH_D })]]);
    await expect(updateProjectWorkspaceRepairEntry(drift.queryable(), input)).rejects.toThrow(
      "descriptor authority changed",
    );
  });

  test("invalid terminal transitions fail before querying", async () => {
    const db = new QueuedDb([]);
    await expect(
      updateProjectWorkspaceRepairEntry(db.queryable(), {
        operationId: OPERATION_ID,
        ordinal: 0,
        expectedStatus: "rolled_back",
        nextStatus: "applied",
        expectedBeforeHash: HASH_A,
        expectedAfterHash: HASH_B,
      }),
    ).rejects.toThrow("invalid repair entry transition");
    expect(db.calls).toEqual([]);
  });
});

function createInput(
  beforeDescriptor: Record<string, unknown>,
  afterDescriptor: Record<string, unknown>,
): CreateProjectWorkspaceRepairJournalInput {
  return {
    operationId: OPERATION_ID,
    projectId: PROJECT_ID,
    repairKind: "path_normalization" as const,
    actor: { kind: "user" as const, userId: ACTOR_ID },
    approvedScopeHash: HASH_A,
    planFingerprint: HASH_B,
    preconditionHash: HASH_C,
    accessAuthorityBeforeHash: HASH_A,
    entries: [
      {
        ordinal: 0,
        entityKind: "file" as const,
        entityId: ENTITY_ID,
        action: "rename" as const,
        beforeDescriptor,
        afterDescriptor,
        beforeHash: hashProjectWorkspaceRepairDescriptor(beforeDescriptor),
        afterHash: hashProjectWorkspaceRepairDescriptor(afterDescriptor),
        restoreCapability: "full" as const,
      },
    ],
  };
}

function operationRow(override: Partial<ProjectWorkspaceRepairOperationRow> = {}): ProjectWorkspaceRepairOperationRow {
  const now = new Date();
  return {
    id: OPERATION_ID,
    project_id: PROJECT_ID,
    repair_kind: "path_normalization",
    actor_kind: "user",
    actor_user_id: ACTOR_ID,
    approved_scope_hash: HASH_A,
    plan_fingerprint: HASH_B,
    precondition_hash: HASH_C,
    access_authority_before_hash: HASH_A,
    access_authority_after_hash: null,
    status: "planned",
    planned_entry_count: 0,
    applied_entry_count: 0,
    skipped_entry_count: 0,
    rollout_operation_id: null,
    error_code: null,
    apply_started_at: null,
    applied_at: null,
    rollback_started_at: null,
    rolled_back_at: null,
    failed_at: null,
    created_at: now,
    updated_at: now,
    ...override,
  };
}

function entryRow(override: Partial<ProjectWorkspaceRepairEntryRow> = {}): ProjectWorkspaceRepairEntryRow {
  const now = new Date();
  return {
    operation_id: OPERATION_ID,
    ordinal: 0,
    entity_kind: "file",
    entity_id: ENTITY_ID,
    action: "rename",
    before_descriptor: { name: "before" },
    after_descriptor: { name: "after" },
    before_hash: HASH_A,
    after_hash: HASH_B,
    restore_capability: "full",
    status: "planned",
    error_code: null,
    applied_at: null,
    rolled_back_at: null,
    skipped_at: null,
    created_at: now,
    updated_at: now,
    ...override,
  };
}

class QueuedDb {
  readonly calls: Array<{ sql: string; params?: unknown[] }> = [];

  constructor(private readonly results: unknown[][]) {}

  queryable(): ProjectWorkspaceRepairQueryable {
    return {
      query: (async <T>(sql: string, params?: unknown[]) => {
        this.calls.push({ sql, params });
        return { rows: (this.results.shift() ?? []) as T[], rowCount: 0 };
      }) as unknown as Pick<PgPool, "query">["query"],
    };
  }
}
