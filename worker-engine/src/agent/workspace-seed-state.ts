import type { PoolClient } from "pg";
import type { PgPool } from "@/db/pool.ts";

export const WORKSPACE_SEED_STATE_PROVIDER_OPTION = "workspace_seed_state_v1";
export const WORKSPACE_SEED_STATE_VERSION = 1;
export const WORKSPACE_SEED_PATHS = ["brief.md", "design.md"] as const;

export type WorkspaceSeedPath = (typeof WORKSPACE_SEED_PATHS)[number];

export type WorkspaceSeedOwnership = { ownership: "host_owned"; sha256: string } | { ownership: "relinquished" };

export interface WorkspaceSeedCreateIntent {
  path: WorkspaceSeedPath;
  sha256: string;
}

export interface WorkspaceSeedState {
  version: typeof WORKSPACE_SEED_STATE_VERSION;
  revision: number;
  files: Partial<Record<WorkspaceSeedPath, WorkspaceSeedOwnership>>;
  pending_create?: WorkspaceSeedCreateIntent;
}

export type WorkspaceSeedStateSelection =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "trusted"; state: WorkspaceSeedState };

interface ProviderOptionsRow {
  id?: string;
  provider_options: unknown;
}

interface WorkspaceSeedMutationInput {
  taskId: string;
  sessionId: string;
}

interface WorkspaceSeedPathMutationInput extends WorkspaceSeedMutationInput {
  path: WorkspaceSeedPath;
}

interface WorkspaceSeedHashMutationInput extends WorkspaceSeedPathMutationInput {
  sha256: string;
}

export function isWorkspaceSeedPath(value: unknown): value is WorkspaceSeedPath {
  return typeof value === "string" && (WORKSPACE_SEED_PATHS as readonly string[]).includes(value);
}

export function parseWorkspaceSeedState(raw: unknown): WorkspaceSeedState | null {
  const value = parseJsonObject(raw);
  if (!value) return null;
  if (value.version !== WORKSPACE_SEED_STATE_VERSION) return null;
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1) return null;
  if (
    Object.keys(value).some(
      (key) => key !== "version" && key !== "revision" && key !== "files" && key !== "pending_create",
    )
  ) {
    return null;
  }

  const rawFiles = parseJsonObject(value.files);
  if (!rawFiles) return null;
  const files: WorkspaceSeedState["files"] = {};
  for (const [path, rawOwnership] of Object.entries(rawFiles)) {
    if (!isWorkspaceSeedPath(path)) return null;
    const ownership = parseJsonObject(rawOwnership);
    if (!ownership) return null;
    if (ownership.ownership === "relinquished") {
      if (Object.keys(ownership).some((key) => key !== "ownership")) return null;
      files[path] = { ownership: "relinquished" };
      continue;
    }
    if (
      ownership.ownership !== "host_owned" ||
      !isSha256(ownership.sha256) ||
      Object.keys(ownership).some((key) => key !== "ownership" && key !== "sha256")
    ) {
      return null;
    }
    files[path] = { ownership: "host_owned", sha256: ownership.sha256.toLowerCase() };
  }

  const state: WorkspaceSeedState = {
    version: WORKSPACE_SEED_STATE_VERSION,
    revision: value.revision as number,
    files,
  };
  if (value.pending_create !== undefined) {
    const pending = parseJsonObject(value.pending_create);
    if (
      !pending ||
      !isWorkspaceSeedPath(pending.path) ||
      !isSha256(pending.sha256) ||
      Object.keys(pending).some((key) => key !== "path" && key !== "sha256")
    ) {
      return null;
    }
    state.pending_create = {
      path: pending.path,
      sha256: pending.sha256.toLowerCase(),
    };
  }
  return state;
}

export function selectWorkspaceSeedState(rawStates: readonly unknown[]): WorkspaceSeedStateSelection {
  const present = rawStates.filter((raw) => raw !== null && raw !== undefined);
  if (present.length === 0) return { kind: "missing" };

  const parsed: WorkspaceSeedState[] = [];
  for (const raw of present) {
    const state = parseWorkspaceSeedState(raw);
    if (!state) return { kind: "invalid" };
    parsed.push(state);
  }
  const highestRevision = Math.max(...parsed.map((state) => state.revision));
  const highest = parsed.filter((state) => state.revision === highestRevision);
  const trusted = highest[0];
  return highest.length === 1 && trusted ? { kind: "trusted", state: trusted } : { kind: "invalid" };
}

export async function loadWorkspaceSeedStateForSession(
  pool: PgPool,
  sessionId: string,
): Promise<WorkspaceSeedStateSelection> {
  const rows = await pool.query<ProviderOptionsRow>(
    `SELECT candidate.provider_options
       FROM agent_sessions AS anchor
       JOIN agent_sessions AS candidate ON candidate.task_id = anchor.task_id
      WHERE anchor.id = $1`,
    [sessionId],
  );
  if (rows.rows.length === 0) return { kind: "missing" };
  return selectWorkspaceSeedState(rows.rows.map((row) => workspaceSeedStateOption(row.provider_options)));
}

export async function recordWorkspaceSeedCreateIntent(
  pool: PgPool,
  input: WorkspaceSeedHashMutationInput,
): Promise<WorkspaceSeedState> {
  return mutateWorkspaceSeedState(pool, input, (state) => ({
    ...state,
    pending_create: { path: input.path, sha256: normalizeSha256(input.sha256) },
  }));
}

export async function clearWorkspaceSeedCreateIntent(
  pool: PgPool,
  input: WorkspaceSeedPathMutationInput,
): Promise<WorkspaceSeedState> {
  return mutateWorkspaceSeedState(pool, input, (state) => {
    if (state.pending_create?.path !== input.path) return state;
    const { pending_create: _pending, ...rest } = state;
    return rest;
  });
}

export async function promoteWorkspaceSeedHostOwnership(
  pool: PgPool,
  input: WorkspaceSeedHashMutationInput,
): Promise<WorkspaceSeedState> {
  const sha256 = normalizeSha256(input.sha256);
  return mutateWorkspaceSeedState(pool, input, (state) => {
    if (state.pending_create?.path !== input.path || state.pending_create.sha256 !== sha256) {
      throw new Error(`Workspace seed promotion requires the matching pending intent for ${input.path}`);
    }
    const { pending_create: _pending, ...rest } = state;
    return {
      ...rest,
      files: {
        ...state.files,
        [input.path]: { ownership: "host_owned", sha256 },
      },
    };
  });
}

export async function relinquishWorkspaceSeedPath(
  pool: PgPool,
  input: WorkspaceSeedPathMutationInput,
): Promise<WorkspaceSeedState> {
  return mutateWorkspaceSeedState(pool, input, (state) => {
    const next: Omit<WorkspaceSeedState, "revision"> = {
      version: WORKSPACE_SEED_STATE_VERSION,
      files: {
        ...state.files,
        [input.path]: { ownership: "relinquished" },
      },
    };
    if (state.pending_create && state.pending_create.path !== input.path) {
      next.pending_create = state.pending_create;
    }
    return next;
  });
}

async function mutateWorkspaceSeedState(
  pool: PgPool,
  input: WorkspaceSeedMutationInput,
  mutate: (state: WorkspaceSeedState) => Omit<WorkspaceSeedState, "revision"> | WorkspaceSeedState,
): Promise<WorkspaceSeedState> {
  const client = await pool.connect();
  let transactionClosed = false;
  try {
    await client.query("BEGIN");
    const task = await client.query<{ id: string }>(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [input.taskId]);
    if (!task.rows[0]) throw new Error(`Task ${input.taskId} missing while updating workspace seed state`);

    const sessionRows = await client.query<ProviderOptionsRow>(
      `SELECT id, provider_options
         FROM agent_sessions
        WHERE task_id = $1
        FOR UPDATE`,
      [input.taskId],
    );
    if (!sessionRows.rows.some((row) => row.id === input.sessionId)) {
      throw new Error(`Agent session ${input.sessionId} does not belong to task ${input.taskId}`);
    }
    const selected = selectWorkspaceSeedState(
      sessionRows.rows.map((row) => workspaceSeedStateOption(row.provider_options)),
    );
    if (selected.kind === "invalid") {
      throw new Error(`Workspace seed state for task ${input.taskId} is malformed or has duplicate highest revisions`);
    }
    const current: WorkspaceSeedState =
      selected.kind === "trusted"
        ? selected.state
        : {
            version: WORKSPACE_SEED_STATE_VERSION,
            revision: 0,
            files: {},
          };
    const mutated = mutate(structuredClone(current));
    const next = parseWorkspaceSeedState({
      ...mutated,
      version: WORKSPACE_SEED_STATE_VERSION,
      revision: current.revision + 1,
    });
    if (!next) throw new Error("Workspace seed state mutation produced an invalid envelope");

    const updated = await client.query<ProviderOptionsRow>(
      `UPDATE agent_sessions
          SET provider_options = jsonb_set(
                COALESCE(provider_options, '{}'::jsonb),
                ARRAY[$2]::text[],
                $3::jsonb,
                true
              ),
              updated_at = now()
        WHERE id = $1
          AND task_id = $4
      RETURNING provider_options`,
      [input.sessionId, WORKSPACE_SEED_STATE_PROVIDER_OPTION, JSON.stringify(next), input.taskId],
    );
    if (!updated.rows[0]) throw new Error(`Agent session ${input.sessionId} disappeared while updating seed state`);
    await client.query("COMMIT");
    transactionClosed = true;
    return next;
  } catch (err) {
    if (!transactionClosed) await rollback(client);
    throw err;
  } finally {
    client.release();
  }
}

async function rollback(client: PoolClient): Promise<void> {
  await client.query("ROLLBACK").catch(() => undefined);
}

function workspaceSeedStateOption(rawProviderOptions: unknown): unknown {
  const providerOptions = parseJsonObject(rawProviderOptions);
  return providerOptions?.[WORKSPACE_SEED_STATE_PROVIDER_OPTION];
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    try {
      return parseJsonObject(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

function normalizeSha256(value: string): string {
  if (!isSha256(value)) throw new Error("Workspace seed SHA-256 must contain 64 hexadecimal characters");
  return value.toLowerCase();
}
