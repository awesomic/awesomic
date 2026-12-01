import { createHash } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import type { TransferMemoryProvenance } from "@/projects/project-transfer-service.ts";
import {
  TRANSFER_MAX_MEMORY_SAVES,
  TransferPublicError,
  transferMemorySourceKey,
} from "@/projects/project-transfer-service.ts";
import { canonicalizeMemoryContent, MAX_ITEM_BYTES, MEMORY_CATEGORIES, type MemoryCategory } from "./memory-parser.ts";
import { renderMemoryPrompt } from "./memory-prompt.ts";

export const MEMORY_LIMIT_TOKENS = 20_000;
export const MEMORY_LIMIT_BYTES = 40_000;
export const MEMORY_TOKEN_ESTIMATOR = "utf8_bytes_div_2_v1" as const;
export interface MemoryItem {
  id: string;
  category: MemoryCategory;
  content: string;
  created_at: string;
  updated_at: string;
  source_kind?: string;
  source_message_id?: string | null;
  revision?: number;
}
interface MemoryBudgetError extends Error {
  attempted_bytes: number;
  attempted_tokens: number;
}

export class MemoryRevisionError extends Error {
  readonly current_revision: number;

  constructor(code: "memory_revision_required" | "memory_revision_conflict", currentRevision: number) {
    super(code);
    this.name = "MemoryRevisionError";
    this.current_revision = currentRevision;
  }
}

/** A saved record cannot be omitted from a turn without changing user intent. */
export class MemoryContextError extends Error {
  readonly code: "memory_context_invalid" | "memory_budget_exceeded";

  constructor(code: "memory_context_invalid" | "memory_budget_exceeded") {
    super("Saved Memory cannot be used safely. Edit or delete it in Account Settings, then retry.");
    this.name = "MemoryContextError";
    this.code = code;
  }
}

function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}
export function memoryRenderedBytes(items: readonly MemoryItem[]): number {
  return new TextEncoder().encode(renderMemoryPrompt([...items]) ?? "").byteLength;
}
/** Conservative deterministic estimator for the serialized saved-Memory prompt. */
export function estimateSavedMemoryTokensFromBytes(renderedBytes: number): number {
  return Math.ceil(renderedBytes / 2);
}
export function memoryAdmission(items: readonly MemoryItem[]): { renderedBytes: number; estimatedTokens: number } {
  const renderedBytes = memoryRenderedBytes(items);
  return { renderedBytes, estimatedTokens: estimateSavedMemoryTokensFromBytes(renderedBytes) };
}
function budgetError(attemptedBytes: number): MemoryBudgetError {
  return Object.assign(new Error("memory_budget_exceeded"), {
    attempted_bytes: attemptedBytes,
    attempted_tokens: estimateSavedMemoryTokensFromBytes(attemptedBytes),
  });
}
function canonicalMemoryContent(content: string): string {
  const canonical = canonicalizeMemoryContent(content);
  if (!canonical) throw new Error("memory_content_empty");
  if (new TextEncoder().encode(canonical).byteLength > MAX_ITEM_BYTES) throw new Error("memory_item_too_large");
  return canonical;
}
/** Refuse corrupted rows rather than silently omitting context from a turn. */
export function assertMemoryItemsRenderable(items: readonly MemoryItem[]): void {
  for (const item of items) {
    if (!MEMORY_CATEGORIES.includes(item.category) || canonicalMemoryContent(item.content) !== item.content) {
      throw new MemoryContextError("memory_context_invalid");
    }
  }
  const admission = memoryAdmission(items);
  if (admission.renderedBytes > MEMORY_LIMIT_BYTES || admission.estimatedTokens > MEMORY_LIMIT_TOKENS) {
    throw new MemoryContextError("memory_budget_exceeded");
  }
}
async function lockUser(client: { query: PgPool["query"] }, userId: string): Promise<void> {
  const result = await client.query<{ id: string }>("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
  if (!result.rows[0]) throw new Error("memory_not_found");
}
async function lockMemoryState(client: { query: PgPool["query"] }, userId: string): Promise<number> {
  await client.query(
    "INSERT INTO personal_memory_state (user_id, revision) VALUES ($1, 0) ON CONFLICT (user_id) DO NOTHING",
    [userId],
  );
  const result = await client.query<{ revision: string | number }>(
    "SELECT revision FROM personal_memory_state WHERE user_id = $1 FOR UPDATE",
    [userId],
  );
  if (!result.rows[0]) throw new Error("memory_not_found");
  return Number(result.rows[0].revision);
}

async function rollbackSafely(client: { query: PgPool["query"] }): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the transaction setup/operation error and always release the client.
  }
}

export function createMemoryService(pool: PgPool) {
  async function revision(client: { query: PgPool["query"] }, userId: string): Promise<number> {
    const result = await client.query<{ revision: string | number }>(
      "SELECT revision FROM personal_memory_state WHERE user_id = $1",
      [userId],
    );
    return Number(result.rows[0]?.revision ?? 0);
  }
  async function bumpRevision(client: { query: PgPool["query"] }, userId: string): Promise<number> {
    const result = await client.query<{ revision: string | number }>(
      "WITH next_revision AS (SELECT 1) INSERT INTO personal_memory_state (user_id, revision) VALUES ($1, 1) ON CONFLICT (user_id) DO UPDATE SET revision = personal_memory_state.revision + 1, updated_at = NOW() RETURNING revision",
      [userId],
    );
    return Number(result.rows[0]?.revision ?? 1);
  }
  function assertRevision(actual: number, expected: number | undefined) {
    if (expected === undefined) throw new MemoryRevisionError("memory_revision_required", actual);
    if (actual !== expected) throw new MemoryRevisionError("memory_revision_conflict", actual);
  }
  async function list(userId: string) {
    const result = await pool.query<MemoryItem>(
      "SELECT id, category, content, source_kind, source_message_id, created_at, updated_at, revision FROM personal_memory WHERE user_id = $1 AND retired_at IS NULL ORDER BY category, created_at, id",
      [userId],
    );
    let currentRevision = 0;
    try {
      currentRevision = await revision(pool, userId);
    } catch {
      /* pre-migration compatibility */
    }
    const admission = memoryAdmission(result.rows);
    return {
      items: result.rows,
      revision: currentRevision,
      rendered_bytes: admission.renderedBytes,
      rendered_limit_bytes: MEMORY_LIMIT_BYTES,
      admission_tokens: admission.estimatedTokens,
      admission_limit_tokens: MEMORY_LIMIT_TOKENS,
      admission_token_limit: MEMORY_LIMIT_TOKENS,
      token_estimator: MEMORY_TOKEN_ESTIMATOR,
    };
  }
  async function saveExplicit(
    userId: string,
    category: MemoryCategory,
    content: string,
    sourceMessageId: string | null,
    transfer?: TransferMemoryProvenance,
  ) {
    if (!MEMORY_CATEGORIES.includes(category)) throw new Error("memory_category_invalid");
    const canonicalContent = canonicalMemoryContent(content);
    const transferSourceKey = transfer ? transferMemorySourceKey(transfer.actionId, canonicalContent) : null;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await lockUser(client, userId);
      const currentAggregateRevision = await lockMemoryState(client, userId);
      if (transfer && transferSourceKey) {
        const authority = await client.query(
          `SELECT 1
             FROM memory_transfer_actions
            WHERE id = $1 AND user_id = $2 AND team_id = $3
              AND source_message_id = $4 AND source_message_key = $5
            FOR UPDATE`,
          [transfer.actionId, userId, transfer.teamId, transfer.sourceMessageId, transfer.sourceMessageKey],
        );
        if (!authority.rows[0]) throw new Error("transfer_action_authority_invalid");
        const repeated = await client.query<MemoryItem>(
          `SELECT pm.id, pm.category, pm.content, pm.source_kind, pm.source_message_id,
                  pm.created_at, pm.updated_at, pm.revision
             FROM memory_transfer_saves transfer_save
             JOIN personal_memory pm ON pm.id = transfer_save.memory_id
            WHERE transfer_save.transfer_action_id = $1 AND transfer_save.source_key = $2
            FOR UPDATE OF transfer_save, pm`,
          [transfer.actionId, transferSourceKey],
        );
        if (repeated.rows[0]) {
          await client.query("COMMIT");
          return { item: repeated.rows[0], duplicate: true, revision: currentAggregateRevision };
        }
        const count = await client.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM memory_transfer_saves WHERE transfer_action_id = $1",
          [transfer.actionId],
        );
        if (Number.parseInt(count.rows[0]?.count ?? "0", 10) >= TRANSFER_MAX_MEMORY_SAVES) {
          throw new TransferPublicError("transfer_memory_limit_exceeded");
        }
      }
      const existing = await client.query<MemoryItem>(
        "SELECT id, category, content, source_kind, source_message_id, created_at, updated_at, revision FROM personal_memory WHERE user_id=$1 AND retired_at IS NULL AND category=$2 AND content_digest=$3 FOR UPDATE",
        [userId, category, digest(canonicalContent)],
      );
      const duplicate = existing.rows[0];
      if (duplicate) {
        if (transfer) {
          await client.query(
            `INSERT INTO memory_transfer_saves (
               memory_id, transfer_action_id, user_id, team_id,
               source_message_id, source_message_key, source_key
             ) VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (transfer_action_id, source_key) DO NOTHING`,
            [
              duplicate.id,
              transfer.actionId,
              userId,
              transfer.teamId,
              transfer.sourceMessageId,
              transfer.sourceMessageKey,
              transferSourceKey,
            ],
          );
        }
        await client.query("COMMIT");
        return { item: duplicate, duplicate: true, revision: currentAggregateRevision };
      }
      const current = await client.query<MemoryItem>(
        "SELECT id, category, content, source_kind, source_message_id, created_at, updated_at, revision FROM personal_memory WHERE user_id=$1 AND retired_at IS NULL ORDER BY category, created_at, id",
        [userId],
      );
      const attempted = memoryAdmission([
        ...current.rows,
        { id: "pending", category, content: canonicalContent, created_at: "", updated_at: "" },
      ]);
      if (attempted.renderedBytes > MEMORY_LIMIT_BYTES || attempted.estimatedTokens > MEMORY_LIMIT_TOKENS)
        throw budgetError(attempted.renderedBytes);
      const sourceKind = transfer ? "agent_transfer" : sourceMessageId ? "agent_explicit" : "manual_edit";
      const inserted = await client.query<MemoryItem>(
        "INSERT INTO personal_memory (user_id, category, content, content_digest, source_kind, source_message_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, category, content, source_kind, source_message_id, created_at, updated_at, revision",
        [userId, category, canonicalContent, digest(canonicalContent), sourceKind, sourceMessageId],
      );
      const item = inserted.rows[0];
      if (!item) throw new Error("memory_insert_failed");
      await client.query(
        "INSERT INTO personal_memory_versions (memory_id, revision, category, content, source_kind, source_message_id) VALUES ($1,$2,$3,$4,$5,$6)",
        [item.id, item.revision, category, canonicalContent, sourceKind, sourceMessageId],
      );
      if (transfer) {
        await client.query(
          `INSERT INTO memory_transfer_saves (
             memory_id, transfer_action_id, user_id, team_id,
             source_message_id, source_message_key, source_key
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            item.id,
            transfer.actionId,
            userId,
            transfer.teamId,
            transfer.sourceMessageId,
            transfer.sourceMessageKey,
            transferSourceKey,
          ],
        );
      }
      const nextRevision = await bumpRevision(client, userId);
      await client.query("COMMIT");
      return {
        item,
        duplicate: false,
        revision: nextRevision,
        rendered_bytes: attempted.renderedBytes,
        rendered_limit_bytes: MEMORY_LIMIT_BYTES,
        admission_tokens: attempted.estimatedTokens,
        admission_limit_tokens: MEMORY_LIMIT_TOKENS,
        admission_token_limit: MEMORY_LIMIT_TOKENS,
        token_estimator: MEMORY_TOKEN_ESTIMATOR,
      };
    } catch (error) {
      await rollbackSafely(client);
      throw error;
    } finally {
      client.release();
    }
  }
  async function update(
    userId: string,
    id: string,
    category?: MemoryCategory,
    content?: string,
    expectedRevision?: number,
    provenance?: { sourceKind: "agent_explicit"; sourceMessageId: string },
  ) {
    if (category === undefined && content === undefined) throw new Error("memory_patch_empty");
    const nextContent = content === undefined ? undefined : canonicalMemoryContent(content);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await lockUser(client, userId);
      const currentAggregateRevision = await lockMemoryState(client, userId);
      assertRevision(currentAggregateRevision, expectedRevision);
      const existing = await client.query<MemoryItem>(
        "SELECT id, category, content, source_kind, source_message_id, created_at, updated_at, revision FROM personal_memory WHERE id = $1 AND user_id = $2 AND retired_at IS NULL FOR UPDATE",
        [id, userId],
      );
      const current = existing.rows[0];
      if (!current) throw new Error("memory_not_found");
      const nextCategory = category ?? current.category;
      const canonicalContent = nextContent ?? canonicalMemoryContent(current.content);
      const all = await client.query<MemoryItem>(
        "SELECT id, category, content, source_kind, source_message_id, created_at, updated_at, revision FROM personal_memory WHERE user_id = $1 AND retired_at IS NULL ORDER BY category, created_at, id",
        [userId],
      );
      if (
        all.rows.some((item) => item.id !== id && item.category === nextCategory && item.content === canonicalContent)
      ) {
        throw new Error("memory_duplicate");
      }
      const proposed = all.rows.map((item) =>
        item.id === id ? { ...item, category: nextCategory, content: canonicalContent } : item,
      );
      const attempted = memoryAdmission(proposed);
      if (attempted.renderedBytes > MEMORY_LIMIT_BYTES || attempted.estimatedTokens > MEMORY_LIMIT_TOKENS)
        throw budgetError(attempted.renderedBytes);
      const result = await client.query<MemoryItem>(
        "UPDATE personal_memory SET category = $1, content = $2, content_digest = $3, revision = COALESCE(revision, 1) + 1, source_kind = $6, source_message_id = $7, updated_at = NOW() WHERE id = $4 AND user_id = $5 RETURNING id, category, content, created_at, updated_at, source_kind, source_message_id, revision",
        [
          nextCategory,
          canonicalContent,
          digest(canonicalContent),
          id,
          userId,
          provenance?.sourceKind ?? "manual_edit",
          provenance?.sourceMessageId ?? null,
        ],
      );
      const item = result.rows[0];
      if (!item) throw new Error("memory_not_found");
      await client.query(
        "INSERT INTO personal_memory_versions (memory_id, revision, category, content, source_kind, source_message_id) VALUES ($1, $2, $3, $4, $5, $6)",
        [
          item.id,
          item.revision,
          item.category,
          item.content,
          provenance?.sourceKind ?? "manual_edit",
          provenance?.sourceMessageId ?? null,
        ],
      );
      const nextRevision = await bumpRevision(client, userId);
      await client.query("COMMIT");
      return {
        item,
        rendered_bytes: attempted.renderedBytes,
        rendered_limit_bytes: MEMORY_LIMIT_BYTES,
        admission_tokens: attempted.estimatedTokens,
        admission_limit_tokens: MEMORY_LIMIT_TOKENS,
        admission_token_limit: MEMORY_LIMIT_TOKENS,
        token_estimator: MEMORY_TOKEN_ESTIMATOR,
        revision: nextRevision,
      };
    } catch (error) {
      await rollbackSafely(client);
      throw error;
    } finally {
      client.release();
    }
  }
  async function remove(userId: string, id: string, expectedRevision?: number) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await lockUser(client, userId);
      const currentAggregateRevision = await lockMemoryState(client, userId);
      assertRevision(currentAggregateRevision, expectedRevision);
      const result = await client.query("DELETE FROM personal_memory WHERE id = $1 AND user_id = $2", [id, userId]);
      if (!result.rowCount) throw new Error("memory_not_found");
      const nextRevision = await bumpRevision(client, userId);
      await client.query("COMMIT");
      return { revision: nextRevision };
    } catch (error) {
      await rollbackSafely(client);
      throw error;
    } finally {
      client.release();
    }
  }
  const updateExplicit = (
    userId: string,
    id: string,
    category: MemoryCategory | undefined,
    content: string | undefined,
    expectedRevision: number | undefined,
    sourceMessageId: string,
  ) => update(userId, id, category, content, expectedRevision, { sourceKind: "agent_explicit", sourceMessageId });
  const removeExplicit = (userId: string, id: string, expectedRevision: number | undefined, _sourceMessageId: string) =>
    remove(userId, id, expectedRevision);
  /** A person adding an item themselves on the Memory page; no chat message is its source. */
  const saveManual = (userId: string, category: MemoryCategory, content: string) =>
    saveExplicit(userId, category, content, null);
  return { list, saveExplicit, saveManual, update, remove, updateExplicit, removeExplicit };
}

export type MemoryService = ReturnType<typeof createMemoryService>;
