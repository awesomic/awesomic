import { lstat, rm } from "node:fs/promises";
import type { PoolClient } from "pg";
import { USER_SUBJECT } from "@/admin-profiles/account-facts.ts";
import { USER_ACTIVITY_REFRESH_LOCK_KEY } from "@/admin-profiles/user-activity.ts";
import { revocableGrantsForDeletion, revokeCustomMcpGrant, stashCustomMcpGrants } from "@/agent/custom-mcp-oauth.ts";
import { resolveProjectWorkspacePath } from "@/agent/workspace.ts";
import { authorizeWorkspaceSyncProjection } from "@/agent/workspace-sync-admission.ts";
import { buildSessionClearingCookies, isSecureCookieRequest } from "@/api/auth-cookies.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { ALLOWED_ORIGINS } from "@/api/middleware/cors.ts";
import { jsonResponse, readSensitiveJsonBody } from "@/api/utils.ts";
import { verifyPassword } from "@/auth/helpers.ts";
import { OPEN_INCLUDED_SEAT_STATUSES } from "@/billing/included-seats.ts";
import { PLAN_GRANTING_TEAM_STATUSES } from "@/billing/member-plan-quota.ts";
import {
  type BrowserCleanupService,
  removeAccountBrowserData,
  removeDeletedProjectBrowserLogins,
} from "@/browser-store/member-cleanup.ts";
import type { PgPool } from "@/db/pool.ts";
import type { RuntimeTurnLockClient } from "@/queue/runtime-turn-lock.ts";
import { retireProjectVmIfFree } from "@/sandbox/project-vm-reaper.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  type TaskResourceCleanupAuthority,
  taskResourceCleanupAuthorityFromError,
} from "@/tasks/resource-cleanup-authority.ts";
import { hasVercelCredentials, vercelCredentials } from "../sandbox/backends/vercel-credentials.ts";
import { deleteProjectDriveForAccount, invalidateProjectDriveRecord } from "../sandbox/project-drive.ts";
import { assertDeletedProjectDomainsCleaned, customDomainCleanupEffect } from "./custom-domain-fence.ts";
import {
  computeAccountDeletionInventory,
  deletableAccountTaskSql,
  inventoryFingerprint,
  publicDeletionPreview,
  survivingTeamMemberSql,
} from "./inventory.ts";
import { collectAccountDeletionStoragePaths, deleteUnreferencedAccountStorage } from "./storage-cleanup.ts";

const RECEIPT_COOKIE = "somic_deletion_receipt";
const PREVIEW_TTL_MS = 15 * 60_000;
const RECEIPT_TTL_SECONDS = 30 * 24 * 60 * 60;
const DELETION_LEASE_SECONDS = 120;
const DELETION_LEASE_HEARTBEAT_MS = 30_000;
const log = createLogger("account-deletion");

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

function deletionResponse(data: unknown, status = 200): Response {
  return noStore(jsonResponse(data, status));
}

function rawReceipt(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function accountDeletionReceiptCookiePath(req: Request): string {
  const pathname = new URL(req.url).pathname.replace(/\/(?:preview|confirm|status)\/?$/, "");
  return pathname || "/auth/account-deletion";
}

function receiptCookie(req: Request, value: string): string {
  return `${RECEIPT_COOKIE}=${value}; HttpOnly${isSecureCookieRequest(req) ? "; Secure" : ""}; SameSite=Strict; Path=${accountDeletionReceiptCookiePath(req)}; Max-Age=${RECEIPT_TTL_SECONDS}`;
}

function readReceipt(req: Request): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === RECEIPT_COOKIE && value.length > 0) return value.join("=");
  }
  return null;
}

function requireSameOrigin(req: Request): Response | null {
  const origin = req.headers.get("origin");
  if (origin === new URL(req.url).origin || (origin !== null && ALLOWED_ORIGINS.has(origin))) return null;
  return deletionResponse({ error: "origin_not_allowed", message: "This request did not come from Studio." }, 403);
}

function rejectUrlCredential(req: Request): Response | null {
  return new URL(req.url).searchParams.has("access_token")
    ? deletionResponse(
        { error: "url_credentials_not_allowed", message: "Account deletion cannot use URL credentials." },
        400,
      )
    : null;
}

function rejectImpersonatedSession(ctx: AuthContext): Response | null {
  return ctx.impersonatedByUserId
    ? deletionResponse(
        {
          error: "impersonated_session_not_allowed",
          message: "Return to your own account before deleting an account.",
        },
        403,
      )
    : null;
}

/**
 * Reject deletion requests that must not reach authentication/session lookup.
 * The server applies this before withAuth; the service repeats it as defense in
 * depth for direct callers and focused tests.
 */
export function guardAccountDeletionRequest(req: Request): Response | null {
  return requireSameOrigin(req) ?? rejectUrlCredential(req);
}

function validUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}

export interface AccountDeletionService {
  preview(req: Request, ctx: AuthContext): Promise<Response>;
  confirm(req: Request, ctx: AuthContext): Promise<Response>;
  status(req: Request): Promise<Response>;
  processPending(): Promise<number>;
}

export interface AccountDeletionExternalCleanup {
  /** Revokes the user's personal GitHub grant before the local row is deleted. */
  revokeGithubGrant?: (userId: string) => Promise<void>;
  revokeProviderAccount?: (userId: string, accountId: string) => Promise<void>;
  /** Removes a personal app connection at Composio, then marks it revoked. */
  revokeAppConnection?: (userId: string, connectionId: string, externalAccountId: string) => Promise<void>;
  /** Removes every remaining account Composio holds for the user, recorded by us or not. */
  removeAppPartnerAccounts?: (userId: string) => Promise<void>;
  revokeMcpUserGrant?: typeof revokeCustomMcpGrant;
  teardownRuntimeServer?: (serverId: string) => Promise<void>;
  deleteBillingAccount?: (userId: string) => Promise<void>;
  /**
   * Books every seat this person still costs money for down to Free at the
   * renewal, across all their plan-per-member teams. Runs before the user row
   * goes, because afterwards there is no longer a person to find the seats by.
   */
  scheduleTeamMemberToFree?: (userId: string) => Promise<void>;
  storage?: Pick<StorageDriver, "delete" | "head">;
  deleteTask?: (task: {
    id: string;
    project_id: string | null;
    team_id: string | null;
    cleanup_authority?: TaskResourceCleanupAuthority;
  }) => Promise<void>;
  deleteGalleryContent?: (galleryItemId: string) => Promise<void>;
  /** Removes a deleted project's custom domain from Cloudflare, which keeps (and bills) it otherwise. */
  removeCustomHostname?: (
    domain: { id: string; hostname: string; status: string },
    /** The registration goes only while the row is still on one of these (a transfer may have moved it). */
    deletedProjectIds: readonly string[],
  ) => Promise<void>;
  removeProjectWorkspace?: (projectId: string) => Promise<void>;
  projectWorkspaceExists?: (projectId: string) => Promise<boolean>;
  deleteProjectDrive?: (projectId: string) => Promise<"skipped" | "deleted" | "absent" | "remaining">;
  /** Destroys a deleted project's VM through archive's path (last Files refresh, idle tail billed once). */
  retireProjectVm?: (projectId: string) => Promise<"destroyed" | "busy" | "failed">;
  disconnectUserStreams?: (userId: string) => void;
  /** Stops the person's in-app browsers and signs others out of logins they shared; absent → rows only. */
  browser?: BrowserCleanupService;
}

interface AccountDeletionIdentitySnapshot {
  id: string;
  email: string;
  name: string;
  avatar_url: string | null;
}

interface AccountDeletionEffectManifest {
  identity: AccountDeletionIdentitySnapshot;
  storage_paths?: string[];
  tasks?: Array<{
    id: string;
    project_id: string | null;
    team_id: string | null;
    cleanup_authority?: TaskResourceCleanupAuthority;
  }>;
  gallery_item_ids?: string[];
  completed_effects?: string[];
  mcp_user_oauth_grants?: Awaited<ReturnType<typeof revocableGrantsForDeletion>>;
}

/** Removes a deleted project's workspace and the host Drive record kept beside it. */
export async function removeProjectWorkspaceAndDriveRecord(projectId: string, artifactsRoot?: string): Promise<void> {
  const workspace = resolveProjectWorkspacePath(projectId, artifactsRoot);
  await rm(workspace, { recursive: true, force: true });
  // The record lists the project's file paths; it lives beside the workspace.
  if (!(await invalidateProjectDriveRecord(workspace))) {
    throw new Error("ACCOUNT_DELETION_PROJECT_DRIVE_RECORD_CLEANUP_FAILED");
  }
}

export function createAccountDeletionService(
  pool: PgPool,
  external: AccountDeletionExternalCleanup = {},
): AccountDeletionService {
  const revokeMcpUserGrant = external.revokeMcpUserGrant ?? revokeCustomMcpGrant;
  const removeProjectWorkspace =
    external.removeProjectWorkspace ?? ((projectId: string) => removeProjectWorkspaceAndDriveRecord(projectId));
  const projectWorkspaceExists =
    external.projectWorkspaceExists ??
    (async (projectId: string) => {
      try {
        await lstat(resolveProjectWorkspacePath(projectId));
        return true;
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
        throw error;
      }
    });
  const deleteProjectDrive =
    external.deleteProjectDrive ??
    ((projectId: string) => {
      const enabled = hasVercelCredentials();
      return deleteProjectDriveForAccount(projectId, {
        enabled,
        ...(enabled ? { credentials: vercelCredentials() } : {}),
      });
    });

  const retireProjectVm =
    external.retireProjectVm ??
    ((projectId: string) =>
      loadConfigSafe().useVercelSandbox === true
        ? retireProjectVmIfFree(
            { connect: async () => (await pool.connect()) as unknown as RuntimeTurnLockClient },
            projectId,
          )
        : Promise.resolve("destroyed" as const));

  async function rewriteIdentityRows(
    db: Pick<PgPool, "query">,
    userId: string,
    deletedProjectIds: readonly string[],
    identity: AccountDeletionIdentitySnapshot,
  ): Promise<void> {
    await db.query(
      `UPDATE element_comments ec
          SET author = 'Former teammate', author_detached_reason = 'account_deleted'
        FROM agent_task_comments c JOIN tasks t ON t.id = c.task_id
        WHERE c.source_comment_id = ec.id AND c.author_id = $1`,
      [userId],
    );
    await db.query(
      `UPDATE project_messages SET author_id = NULL, author_detached_reason = 'account_deleted'
       WHERE author_id = $1 AND NOT (project_id = ANY($2::uuid[]))`,
      [userId, deletedProjectIds],
    );
    await db.query(
      `UPDATE agent_messages am
          SET content = jsonb_set(am.content, '{author}', '{"detached":true}'::jsonb, TRUE)
         FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
        WHERE am.session_id = s.id
          AND (am.content->'author'->>'id' = $1 OR am.content->'author'->>'user_id' = $1
               OR am.content->'author'->>'userId' = $1
               OR am.content->'author'->>'email' = $2
               OR am.content->'author'->>'avatarUrl' = $3
               OR am.content->'author'->>'avatar_url' = $3
               OR am.content->'author'->>'profileUrl' LIKE '%' || $1 || '%'
               OR am.content->'author'->>'profile_url' LIKE '%' || $1 || '%')`,
      [userId, identity.email, identity.avatar_url],
    );
    await db.query(
      `UPDATE agent_task_comments c
          SET author_id = NULL, author = 'Former teammate', guest_id = NULL,
              author_detached_reason = 'account_deleted'
         FROM tasks t
        WHERE c.task_id = t.id AND c.author_id = $1`,
      [userId],
    );
    await db.query(
      `UPDATE video_comments comment
          SET author_id = NULL, author_name = 'Former teammate', author_detached_reason = 'account_deleted'
         FROM video_projects video
        WHERE comment.video_project_id = video.id AND comment.author_id = $1
          AND ${survivingTeamMemberSql("video.team_id", "$1")}`,
      [userId],
    );
    await db.query(
      `UPDATE provider_auth_selections
          SET actor_user_id_snapshot = NULL, account_id_snapshot = NULL, account_label_snapshot = NULL,
              auth_epoch_snapshot = NULL, identity_detached_at = NOW()
        WHERE actor_user_id_snapshot = $1`,
      [userId],
    );
    await db.query(
      `UPDATE project_workspace_rollout_state SET last_actor_user_id = NULL, last_actor_kind = 'detached'
       WHERE last_actor_user_id = $1`,
      [userId],
    );
    await db.query(
      `UPDATE project_workspace_rollout_events SET actor_user_id = NULL, actor_kind = 'detached'
       WHERE actor_user_id = $1`,
      [userId],
    );
    await db.query(
      `UPDATE project_workspace_rollout_plans SET actor_user_id = NULL, actor_kind = 'detached'
       WHERE actor_user_id = $1`,
      [userId],
    );
    await db.query(
      `UPDATE project_workspace_repair_operations SET actor_user_id = NULL, actor_kind = 'detached'
       WHERE actor_user_id = $1`,
      [userId],
    );
  }

  // Fence chunk writers while the account row is still locked. Non-ready
  // sessions (and ready sessions whose file is being removed) are fully
  // discarded; a ready session for a retained active file is detached.
  async function cleanupUploadSessions(
    db: Pick<PgPool, "query">,
    userId: string,
    deletedProjectIds: readonly string[],
  ): Promise<void> {
    await db.query(
      `LOCK TABLE project_file_upload_sessions, project_file_upload_chunks,
                  project_file_upload_assembly_attempts IN SHARE ROW EXCLUSIVE MODE`,
    );
    const doomed = await db.query<{ id: string }>(
      `SELECT s.id
         FROM project_file_upload_sessions s
         LEFT JOIN project_files f ON f.id = s.file_id
        WHERE (s.uploader_id = $1 OR s.project_id = ANY($2::uuid[]))
          AND (s.state <> 'ready'
               OR s.project_id = ANY($2::uuid[])
               OR f.id IS NULL OR f.deleted_at IS NOT NULL OR f.upload_status <> 'active')
        `,
      [userId, deletedProjectIds],
    );
    const doomedIds = doomed.rows.map((row) => row.id);
    if (doomedIds.length > 0) {
      // Lock only the session rows; PostgreSQL rejects FOR UPDATE on the
      // nullable side of the LEFT JOIN used to classify missing owners.
      await db.query(`SELECT id FROM project_file_upload_sessions WHERE id = ANY($1::uuid[]) FOR UPDATE`, [doomedIds]);
      // A retained project must not keep an invisible pending file after its
      // uploader is detached. Make it terminal while the session still
      // identifies it and clear the protocol marker. Keep the server-derived
      // storage address: project_files requires an address for file kinds, and
      // storage cleanup will fence the key while this surviving row references
      // it.
      await authorizeWorkspaceSyncProjection(db);
      await db.query(
        `UPDATE project_files f
            SET upload_status = 'failed',
                metadata = COALESCE(f.metadata, '{}'::jsonb) - '_upload_protocol'
           WHERE f.id IN (SELECT s.file_id FROM project_file_upload_sessions s WHERE s.id = ANY($1::uuid[]))
             AND f.upload_status = 'pending'`,
        [doomedIds],
      );
      await db.query(`DELETE FROM project_file_upload_assembly_attempts WHERE session_id = ANY($1::uuid[])`, [
        doomedIds,
      ]);
      await db.query(`DELETE FROM project_file_upload_chunks WHERE session_id = ANY($1::uuid[])`, [doomedIds]);
      await db.query(`DELETE FROM project_file_upload_sessions WHERE id = ANY($1::uuid[])`, [doomedIds]);
    }
    await db.query(
      `UPDATE project_file_upload_sessions
          SET uploader_id = NULL, updated_at = NOW()
        WHERE uploader_id = $1 AND state = 'ready'
          AND project_id <> ALL($2::uuid[])
          AND EXISTS (SELECT 1 FROM project_files f
                       WHERE f.id = project_file_upload_sessions.file_id
                         AND f.deleted_at IS NULL AND f.upload_status = 'active')`,
      [userId, deletedProjectIds],
    );
  }

  async function renewLease(operationId: string, leaseToken: string): Promise<void> {
    const renewed = await pool.query(
      `UPDATE account_deletion_operations
          SET lease_expires_at = NOW() + make_interval(secs => $3)
        WHERE id = $1 AND lease_token = $2 AND lease_expires_at > NOW()
        RETURNING id`,
      [operationId, leaseToken, DELETION_LEASE_SECONDS],
    );
    if (!renewed.rows[0]) throw new Error("ACCOUNT_DELETION_LEASE_LOST");
  }

  async function persistEffectManifest(
    operationId: string,
    leaseToken: string,
    manifest: AccountDeletionEffectManifest,
    checkpoint: string,
  ): Promise<void> {
    const persisted = await pool.query(
      `UPDATE account_deletion_operations
          SET effect_manifest = $3::jsonb, cleanup_checkpoint = $4, last_error_code = NULL
        WHERE id = $1 AND lease_token = $2 AND lease_expires_at > NOW()
        RETURNING id`,
      [operationId, leaseToken, JSON.stringify(manifest), checkpoint],
    );
    if (!persisted.rows[0]) throw new Error("ACCOUNT_DELETION_LEASE_LOST");
  }

  async function createPreview(req: Request, userId: string): Promise<Response> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const user = await client.query<AccountDeletionIdentitySnapshot & { disabled: boolean }>(
        "SELECT id, email, name, avatar_url, disabled FROM users WHERE id = $1 FOR UPDATE",
        [userId],
      );
      const identity = user.rows[0];
      if (!identity || identity.disabled) {
        await client.query("ROLLBACK");
        return deletionResponse(
          { error: "deletion_in_progress", message: "Account deletion is already in progress." },
          409,
        );
      }
      const inventory = await computeAccountDeletionInventory(client as unknown as PgPool, userId);
      const fingerprint = await inventoryFingerprint(inventory);
      const receipt = rawReceipt();
      const receiptHash = await sha256(receipt);
      const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS);
      const receiptExpiresAt = new Date(Date.now() + RECEIPT_TTL_SECONDS * 1000);
      const manifest: AccountDeletionEffectManifest = {
        identity: { id: identity.id, email: identity.email, name: identity.name, avatar_url: identity.avatar_url },
      };
      const result = await client.query<{ id: string }>(
        `INSERT INTO account_deletion_operations
           (user_id, state, preview_inventory, inventory_fingerprint, preview_expires_at,
            receipt_hash, receipt_expires_at, effect_manifest, cleanup_checkpoint)
         VALUES ($1, 'preview', $2::jsonb, $3, $4, $5, $6, $7::jsonb, 'preview')
         ON CONFLICT (user_id) WHERE user_id IS NOT NULL AND state <> 'complete'
         DO UPDATE SET preview_inventory = EXCLUDED.preview_inventory,
                       inventory_fingerprint = EXCLUDED.inventory_fingerprint,
                       preview_expires_at = EXCLUDED.preview_expires_at,
                       receipt_hash = EXCLUDED.receipt_hash,
                       receipt_expires_at = EXCLUDED.receipt_expires_at,
                       effect_manifest = EXCLUDED.effect_manifest,
                       cleanup_checkpoint = 'preview', last_error_code = NULL
         WHERE account_deletion_operations.state = 'preview'
         RETURNING id`,
        [
          userId,
          JSON.stringify(inventory),
          fingerprint,
          expiresAt,
          receiptHash,
          receiptExpiresAt,
          JSON.stringify(manifest),
        ],
      );
      if (!result.rows[0]) {
        await client.query("ROLLBACK");
        return deletionResponse(
          { error: "deletion_in_progress", message: "Account deletion is already in progress." },
          409,
        );
      }
      await client.query("COMMIT");
      const response = deletionResponse(publicDeletionPreview(inventory, result.rows[0].id, expiresAt));
      response.headers.append("Set-Cookie", receiptCookie(req, receipt));
      return response;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function preview(req: Request, ctx: AuthContext): Promise<Response> {
    const requestError = guardAccountDeletionRequest(req);
    if (requestError) return requestError;
    const authorityError = rejectImpersonatedSession(ctx);
    if (authorityError) return authorityError;
    return createPreview(req, ctx.userId);
  }

  /**
   * Whether this person is the one paying for a plan-per-member team, decided
   * **inside** the deletion transaction and with those subscription rows locked.
   *
   * The lock is what makes the answer usable. `team_agent_subscriptions`
   * assigns a payer through an ordinary UPDATE, and an UPDATE takes a row lock —
   * so holding `FOR SHARE` on every such row this person belongs to means a
   * concurrent confirmation that would name them as payer cannot proceed until
   * this transaction has committed or rolled back. Reading the same predicate
   * outside the transaction left a window in which the account went away, the FK
   * set `paying_owner_user_id` to NULL, and a team kept a live subscription with
   * nobody left who could move money on it.
   *
   * Locking *every* per-member team's row, not just the ones already naming
   * them, is deliberate: the row that would gain them may not exist yet, and a
   * row that does not exist cannot be locked by naming it.
   *
   * Belonging to a team is the same union the billing side uses — `users.team_id`
   * or a membership row — not `memberships` alone. An account with a team and no
   * membership row is the dominant shape, and `withAuth` builds `ctx.teamId` by
   * joining `memberships`, so `memberships` alone would miss exactly the payer
   * this check exists to catch.
   */
  async function paysForATeamPlan(client: PoolClient, userId: string): Promise<boolean> {
    const { rows } = await client.query<{ is_payer: boolean }>(
      `SELECT subscription.paying_owner_user_id = $1 AS is_payer
         FROM team_agent_subscriptions subscription
         JOIN teams team ON team.id = subscription.team_id
        WHERE team.plan_per_member IS TRUE
          AND subscription.status = ANY($2::text[])
          AND EXISTS (
            SELECT 1 FROM users holder WHERE holder.team_id = subscription.team_id AND holder.id = $1
            UNION ALL
            SELECT 1 FROM memberships member WHERE member.team_id = subscription.team_id AND member.user_id = $1)
        FOR SHARE OF subscription`,
      [userId, PLAN_GRANTING_TEAM_STATUSES],
    );
    return rows.some((row) => row.is_payer);
  }

  /**
   * Whether this person holds the last paid seat a talent plan keeps
   * (`billing/last-paid-seat.ts`): booking it to Free would be refused, so the
   * deletion is refused here, before access is revoked. Locked like {@link paysForATeamPlan}.
   */
  async function holdsLastPaidSeat(client: PoolClient, userId: string): Promise<boolean> {
    const { rows } = await client.query(
      `SELECT 1
         FROM team_agent_subscriptions subscription
         JOIN teams team ON team.id = subscription.team_id
         JOIN team_member_plans seat ON seat.team_id = subscription.team_id AND seat.user_id = $1
        WHERE team.plan_per_member IS TRUE
          AND subscription.status = ANY($2::text[])
          AND subscription.has_active_talent_plan
          AND COALESCE(seat.pending_tier, seat.tier) <> 'free'
          AND seat.included_seat_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM team_member_plans other
             WHERE other.team_id = subscription.team_id
               AND other.user_id <> $1
               AND COALESCE(other.pending_tier, other.tier) <> 'free'
               AND other.included_seat_id IS NULL)
          -- An open included seat is the team's seat too (decision 22a).
          AND NOT EXISTS (
            SELECT 1 FROM team_included_seats included
             WHERE included.team_id = subscription.team_id AND included.status = ANY($3::text[]))
        FOR SHARE OF subscription`,
      [userId, PLAN_GRANTING_TEAM_STATUSES, OPEN_INCLUDED_SEAT_STATUSES],
    );
    return rows.length > 0;
  }

  async function confirm(req: Request, ctx: AuthContext): Promise<Response> {
    const requestError = guardAccountDeletionRequest(req);
    if (requestError) return requestError;
    const authorityError = rejectImpersonatedSession(ctx);
    if (authorityError) return authorityError;
    const body = await readSensitiveJsonBody(req, { maxBytes: 4096 });
    const previewId = body.preview_id;
    const password = body.password;
    if (!validUuid(previewId) || typeof password !== "string" || password.length === 0) {
      return deletionResponse(
        { error: "invalid_confirmation", message: "Preview and current password are required." },
        400,
      );
    }

    // Password verification is deliberately outside the broad inventory-lock
    // transaction. A bad password must not serialize unrelated project/team
    // writes for the duration of the bcrypt check. The transaction re-reads
    // and compares the hash after locking so a concurrent password change
    // cannot authorize deletion with an old credential.
    const credential = await pool.query<{ password_hash: string | null; disabled: boolean }>(
      "SELECT password_hash, disabled FROM users WHERE id = $1",
      [ctx.userId],
    );
    const verifiedCredential = credential.rows[0];
    if (!verifiedCredential || verifiedCredential.disabled) {
      return deletionResponse(
        { error: "preview_expired", message: "Refresh the deletion preview and try again." },
        409,
      );
    }
    // Fail closed for a passwordless (OAuth-only) account: there is no password
    // to reauthenticate against, so password confirmation cannot authorize a
    // delete — and verifyPassword would throw on a NULL hash (a 500). Deletion
    // reauth for OAuth-only accounts ships with the OAuth flow (PR2); until then
    // this path stays closed rather than crashing.
    if (!verifiedCredential.password_hash) {
      return deletionResponse(
        {
          error: "password_unavailable",
          message: "This account has no password set, so password confirmation is unavailable.",
        },
        400,
      );
    }
    if (!(await verifyPassword(password, verifiedCredential.password_hash))) {
      const failedAttempt = await pool.query<{ id: string; confirm_failed_attempts: number }>(
        `UPDATE account_deletion_operations
            SET preview_inventory = jsonb_set(
              preview_inventory,
              '{_confirm_failed_attempts}',
              to_jsonb(COALESCE((preview_inventory->>'_confirm_failed_attempts')::integer, 0) + 1),
              TRUE
            )
          WHERE user_id = $1 AND state = 'preview'
          RETURNING id, (preview_inventory->>'_confirm_failed_attempts')::integer AS confirm_failed_attempts`,
        [ctx.userId],
      );
      if ((failedAttempt.rows[0]?.confirm_failed_attempts ?? 0) >= 5) {
        await pool.query(
          `DELETE FROM account_deletion_operations
            WHERE id = $1 AND user_id = $2 AND state = 'preview'`,
          [failedAttempt.rows[0]?.id, ctx.userId],
        );
      }
      return deletionResponse({ error: "wrong_password", message: "The current password is incorrect." }, 401);
    }

    const client = await pool.connect();
    let drift = false;
    let ownershipConflict = false;
    let identityConflict = false;
    let payingOwnerConflict = false;
    let lastPaidSeatConflict = false;
    try {
      await client.query("BEGIN");
      // First, before any row lock: wait out an activity refresh in flight, and hold off the next
      // one until this commits, so a refresh never writes back the cache row deleted below and the
      // next one sees the deletion confirmed (admin-profiles/user-activity.ts). The refresh takes
      // this lock before its own row locks too, so the two cannot deadlock.
      await client.query("SELECT pg_advisory_xact_lock($1)", [USER_ACTIVITY_REFRESH_LOCK_KEY]);
      await client.query(
        "LOCK TABLE users, memberships, projects, project_collaborators, tasks IN SHARE ROW EXCLUSIVE MODE",
      );
      const user = await client.query<{
        password_hash: string | null;
        disabled: boolean;
        name: string;
        email: string;
        avatar_url: string | null;
      }>("SELECT password_hash, disabled, name, email, avatar_url FROM users WHERE id = $1 FOR UPDATE", [ctx.userId]);
      const operation = await client.query<{
        inventory_fingerprint: string;
        preview_expires_at: Date;
      }>(
        `SELECT inventory_fingerprint, preview_expires_at
           FROM account_deletion_operations
          WHERE id = $1 AND user_id = $2 AND state = 'preview'
          FOR UPDATE`,
        [previewId, ctx.userId],
      );
      if (
        !user.rows[0] ||
        user.rows[0].disabled ||
        !operation.rows[0] ||
        operation.rows[0].preview_expires_at <= new Date()
      ) {
        await client.query("ROLLBACK");
        return deletionResponse(
          { error: "preview_expired", message: "Refresh the deletion preview and try again." },
          409,
        );
      }
      if (user.rows[0].password_hash !== verifiedCredential.password_hash) {
        await client.query("ROLLBACK");
        return deletionResponse(
          { error: "credentials_changed", message: "Your password changed. Enter the current password and try again." },
          409,
        );
      }
      const inventory = await computeAccountDeletionInventory(client as unknown as PgPool, ctx.userId);
      const fingerprint = await inventoryFingerprint(inventory);
      if (fingerprint !== operation.rows[0].inventory_fingerprint) {
        drift = true;
        await client.query("ROLLBACK");
      } else if (inventory.ownership_conflicts.length > 0) {
        ownershipConflict = true;
        await client.query("ROLLBACK");
      } else if (await paysForATeamPlan(client, ctx.userId)) {
        // Owning a team's plans is not the same as owning its team: a payer can
        // be a member the inventory would happily see deleted. Without this the
        // account goes, the team keeps its subscription, and nobody is left who
        // can move money on it.
        payingOwnerConflict = true;
        await client.query("ROLLBACK");
      } else if (await holdsLastPaidSeat(client, ctx.userId)) {
        lastPaidSeatConflict = true;
        await client.query("ROLLBACK");
      } else {
        const ambiguousIdentity = await client.query<{ conflict: boolean }>(
          `SELECT EXISTS (
             SELECT 1
               FROM agent_messages message
               JOIN agent_sessions session ON session.id = message.session_id
               JOIN tasks task ON task.id = session.task_id
              WHERE ((task.project_id IS NOT NULL AND NOT (task.project_id = ANY($1::uuid[])))
                 OR (task.project_id IS NULL AND EXISTS (
                   SELECT 1
                     FROM video_project_agent_tasks binding
                     JOIN video_projects video ON video.id = binding.video_project_id
                    WHERE binding.task_id = task.id
                      AND (video.created_by IS DISTINCT FROM $3
                           OR ${survivingTeamMemberSql("video.team_id", "$3")})
                 )))
                AND message.content->'author'->>'name' = $2
                AND message.content->'author'->>'id' IS NULL
                AND message.content->'author'->>'user_id' IS NULL
                AND message.content->'author'->>'userId' IS NULL
                AND message.content->'author'->>'email' IS NULL
           ) OR EXISTS (
             SELECT 1
               FROM agent_task_comments comment
               JOIN tasks task ON task.id = comment.task_id
              WHERE ((task.project_id IS NOT NULL AND NOT (task.project_id = ANY($1::uuid[])))
                 OR (task.project_id IS NULL AND EXISTS (
                   SELECT 1
                     FROM video_project_agent_tasks binding
                     JOIN video_projects video ON video.id = binding.video_project_id
                    WHERE binding.task_id = task.id
                      AND (video.created_by IS DISTINCT FROM $3
                           OR ${survivingTeamMemberSql("video.team_id", "$3")})
                 )))
                AND comment.author_id IS NULL AND comment.guest_id IS NULL
                AND comment.author = $2 AND comment.author_detached_reason IS NULL
           ) AS conflict`,
          [inventory.deleted_project_ids, user.rows[0].name, ctx.userId],
        );
        if (ambiguousIdentity.rows[0]?.conflict) {
          identityConflict = true;
          await client.query("ROLLBACK");
        } else {
          const now = new Date();
          await client.query(
            `UPDATE users
              SET disabled = TRUE, verification_token = NULL, verification_token_created_at = NULL
            WHERE id = $1`,
            [ctx.userId],
          );
          await client.query("DELETE FROM sessions WHERE user_id = $1", [ctx.userId]);
          await client.query("DELETE FROM push_subscriptions WHERE user_id = $1", [ctx.userId]);
          await client.query("DELETE FROM native_push_tokens WHERE user_id = $1", [ctx.userId]);
          // Admin-profile records go with access: what the person did, their cached first and
          // last action, and their mirrored Marketplace facts. The facts mirror writes only for an
          // enabled account under this row's lock (admin-profiles/account-facts.ts), so no read in
          // flight can put them back; the activity refresh waited for above skips a confirmed
          // deletion (admin-profiles/user-activity.ts), so none can either.
          await client.query("DELETE FROM user_actions WHERE user_id = $1", [ctx.userId]);
          await client.query("DELETE FROM admin_user_activity WHERE user_id = $1", [ctx.userId]);
          await client.query("DELETE FROM admin_account_facts WHERE subject_type = $1 AND subject_id = $2", [
            USER_SUBJECT,
            ctx.userId,
          ]);
          // Which marketing visits led to the account. The user row is only disabled here, so
          // its cascade does not fire until the final cleanup; the pairs go now.
          await client.query("DELETE FROM user_marketing_visitors WHERE user_id = $1", [ctx.userId]);
          // The ChatGPT ad click the account came from, with its sign-up IP and user agent; the
          // sender only claims leads of enabled accounts, so nothing in flight writes it back.
          await client.query("DELETE FROM openai_ads_leads WHERE user_id = $1", [ctx.userId]);
          // The ad conversions of the account, with the ad click ids they carry; likewise.
          await client.query("DELETE FROM ad_conversions WHERE user_id = $1", [ctx.userId]);
          await client.query(
            `UPDATE invitations
                SET status = 'revoked'
              WHERE invited_by = $1 AND status = 'pending'`,
            [ctx.userId],
          );
          await client.query("DELETE FROM figma_oauth_tokens WHERE user_id = $1", [ctx.userId]);
          // Personal keychain keys go with the account; shared keys they last edited stay, unattributed.
          await client.query("DELETE FROM keychain_entries WHERE scope_type = 'user' AND scope_id = $1", [ctx.userId]);
          await client.query("UPDATE keychain_entries SET updated_by = NULL WHERE updated_by = $1", [ctx.userId]);
          await client.query("DELETE FROM mcp_oauth_states WHERE user_id = $1", [ctx.userId]);
          await stashCustomMcpGrants(client, previewId, ctx.userId);
          await client.query(
            `DELETE FROM mcp_installations installation
              USING teams team
             WHERE installation.team_id = team.id AND team.slug = 'personal-' || $1::text`,
            [ctx.userId],
          );
          await client.query(
            `UPDATE mcp_bindings binding
                SET enabled = FALSE, updated_at = NOW()
              WHERE binding.installation_id IN (
                SELECT id FROM mcp_installations WHERE settings->>'connected_by_user_id' = $1::text
              )`,
            [ctx.userId],
          );
          await client.query(
            `DELETE FROM mcp_installation_secrets secret
              WHERE secret.installation_id IN (
                SELECT id FROM mcp_installations WHERE settings->>'connected_by_user_id' = $1::text
              )`,
            [ctx.userId],
          );
          await client.query(
            `UPDATE mcp_installations installation
                SET settings = installation.settings
                      - 'connected_by_user_id' - 'connected_by_label' - 'user_id'
                      - 'figma_user_id' - 'figma_user_handle',
                    status = 'needs_config', health_status = 'unknown', updated_at = NOW()
              WHERE installation.settings->>'connected_by_user_id' = $1::text`,
            [ctx.userId],
          );
          await client.query("UPDATE mcp_installations SET installed_by = NULL WHERE installed_by = $1", [ctx.userId]);
          await client.query("UPDATE mcp_installation_secrets SET created_by = NULL WHERE created_by = $1", [
            ctx.userId,
          ]);
          await client.query("UPDATE mcp_bindings SET created_by = NULL WHERE created_by = $1", [ctx.userId]);
          // Personal ("user"-scope) bindings stop resolving the moment access is
          // revoked. Content cleanup removes them before the terminal read-back;
          // migration 274's users trigger remains the database safety net.
          await client.query(
            "UPDATE mcp_bindings SET enabled = FALSE, updated_at = NOW() WHERE scope_type = 'user' AND scope_id = $1",
            [ctx.userId],
          );
          await client.query(
            "UPDATE scheduled_runs SET status = 'archived', next_run_at = NULL, updated_at = NOW() WHERE created_by = $1",
            [ctx.userId],
          );
          await client.query(
            `UPDATE account_deletion_operations
              SET state = 'admitted', admitted_at = $2, access_revoked_at = $2,
                  cleanup_checkpoint = 'access_revoked', next_attempt_at = $2
            WHERE id = $1`,
            [previewId, now],
          );
          await client.query("COMMIT");
          external.disconnectUserStreams?.(ctx.userId);
        }
      }
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    if (drift) {
      const fresh = await createPreview(req, ctx.userId);
      const freshBody = await fresh.json();
      const response = deletionResponse(
        {
          error: "inventory_changed",
          message: "Your project access changed. Review the refreshed list.",
          fresh_preview: freshBody,
        },
        409,
      );
      for (const cookie of fresh.headers.getSetCookie?.() ?? []) response.headers.append("Set-Cookie", cookie);
      return response;
    }
    if (ownershipConflict) {
      const fresh = await createPreview(req, ctx.userId);
      const freshBody = await fresh.json();
      const response = deletionResponse(
        {
          error: "ownership_conflict",
          message: "Transfer team ownership before deleting your account. Nothing was deleted.",
          fresh_preview: freshBody,
        },
        409,
      );
      for (const cookie of fresh.headers.getSetCookie?.() ?? []) response.headers.append("Set-Cookie", cookie);
      return response;
    }
    if (payingOwnerConflict) {
      const fresh = await createPreview(req, ctx.userId);
      const freshBody = await fresh.json();
      const response = deletionResponse(
        {
          error: "paying_owner_conflict",
          message:
            "You pay for a team plan, so your account cannot be deleted until another owner takes over billing. Nothing was deleted.",
          fresh_preview: freshBody,
        },
        409,
      );
      for (const cookie of fresh.headers.getSetCookie?.() ?? []) response.headers.append("Set-Cookie", cookie);
      return response;
    }
    if (lastPaidSeatConflict) {
      const fresh = await createPreview(req, ctx.userId);
      const freshBody = await fresh.json();
      const response = deletionResponse(
        {
          error: "last_paid_seat_conflict",
          message:
            "You hold your team's last paid agent plan, and your company has an active talent plan. Ask a team owner to give someone else a paid plan first. Nothing was deleted.",
          fresh_preview: freshBody,
        },
        409,
      );
      for (const cookie of fresh.headers.getSetCookie?.() ?? []) response.headers.append("Set-Cookie", cookie);
      return response;
    }
    if (identityConflict) {
      const fresh = await createPreview(req, ctx.userId);
      const freshBody = await fresh.json();
      const response = deletionResponse(
        {
          error: "identity_conflict",
          message: "Some older shared messages cannot be anonymized safely. Nothing was deleted.",
          fresh_preview: freshBody,
        },
        409,
      );
      for (const cookie of fresh.headers.getSetCookie?.() ?? []) response.headers.append("Set-Cookie", cookie);
      return response;
    }

    const response = deletionResponse({ status: "in_progress" }, 202);
    for (const cookie of buildSessionClearingCookies(req)) response.headers.append("Set-Cookie", cookie);
    void processPending().catch((error) => {
      log.error("account deletion cleanup launch failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return response;
  }

  async function status(req: Request): Promise<Response> {
    const originError = requireSameOrigin(req);
    if (originError) return originError;
    const receipt = readReceipt(req);
    if (!receipt) return deletionResponse({ status: "not_started" });
    const result = await pool.query<{ state: string; last_error_code: string | null }>(
      `SELECT state, last_error_code
         FROM account_deletion_operations
        WHERE receipt_hash = $1 AND receipt_expires_at > NOW()`,
      [await sha256(receipt)],
    );
    const state = result.rows[0]?.state;
    return deletionResponse({
      status: state === "complete" ? "complete" : state && state !== "preview" ? "in_progress" : "not_started",
      ...(result.rows[0]?.last_error_code ? { retrying: true } : {}),
    });
  }

  async function scheduleRetry(operationId: string, leaseToken: string, errorCode: string): Promise<void> {
    await pool.query(
      `UPDATE account_deletion_operations
          SET state = 'running', last_error_code = $3, next_attempt_at = NOW() + INTERVAL '1 minute',
              lease_token = NULL, lease_expires_at = NULL
        WHERE id = $1 AND lease_token = $2 AND lease_expires_at > NOW()`,
      [operationId, leaseToken, errorCode],
    );
  }

  async function processPending(): Promise<number> {
    const claimed = await pool.query<{
      id: string;
      user_id: string;
      preview_inventory: import("./inventory.ts").AccountDeletionInventory;
      effect_manifest: AccountDeletionEffectManifest;
      lease_token: string;
    }>(
      `UPDATE account_deletion_operations
          SET state = 'running', lease_token = gen_random_uuid(), lease_expires_at = NOW() + INTERVAL '2 minutes',
              cleanup_attempts = cleanup_attempts + 1, next_attempt_at = NOW() + INTERVAL '1 minute'
        WHERE id = (
          SELECT id FROM account_deletion_operations
           WHERE state IN ('admitted', 'running', 'verifying')
             AND next_attempt_at <= NOW()
             AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
           ORDER BY next_attempt_at, created_at
           FOR UPDATE SKIP LOCKED LIMIT 1
        )
       RETURNING id, user_id, preview_inventory, effect_manifest, lease_token`,
    );
    const operation = claimed.rows[0];
    if (!operation) return 0;
    const { id: operationId, user_id: userId, preview_inventory: inventory, lease_token: leaseToken } = operation;
    const deletedProjectIds = inventory.deleted_project_ids;
    const retainedProjectIds = inventory.retained_project_ids;
    let manifest = operation.effect_manifest;
    let heartbeatFailure: unknown = null;
    let heartbeatRenewal: Promise<void> = Promise.resolve();
    const heartbeat = setInterval(() => {
      heartbeatRenewal = heartbeatRenewal
        .then(() => renewLease(operationId, leaseToken))
        .catch((error) => {
          heartbeatFailure ??= error;
        });
    }, DELETION_LEASE_HEARTBEAT_MS);
    heartbeat.unref?.();

    async function assertLease(): Promise<void> {
      await heartbeatRenewal;
      if (heartbeatFailure) throw heartbeatFailure;
      await renewLease(operationId, leaseToken);
    }

    try {
      await assertLease();
      if (!manifest.storage_paths || !manifest.tasks || !manifest.gallery_item_ids) {
        const prepareClient = await pool.connect();
        try {
          await prepareClient.query("BEGIN");
          const lease = await prepareClient.query(
            `SELECT 1 FROM account_deletion_operations
              WHERE id = $1 AND lease_token = $2 AND lease_expires_at > NOW()
              FOR UPDATE`,
            [operationId, leaseToken],
          );
          if (!lease.rows[0]) throw new Error("ACCOUNT_DELETION_LEASE_LOST");
          const tasks = await prepareClient.query<{ id: string; project_id: string | null; team_id: string | null }>(
            `SELECT DISTINCT task.id, task.project_id, task.team_id
               FROM tasks task
               LEFT JOIN projects project ON project.id = task.project_id
              WHERE ${deletableAccountTaskSql("task", "project")}
              ORDER BY task.id`,
            [userId, deletedProjectIds],
          );
          const storagePaths = await collectAccountDeletionStoragePaths(
            prepareClient as unknown as PgPool,
            userId,
            deletedProjectIds,
            tasks.rows.map((task) => task.id),
          );
          const galleryItems = await prepareClient.query<{ id: string }>(
            `SELECT id
               FROM gallery_items
              WHERE submitted_by = $1 OR added_by = $1
              ORDER BY id`,
            [userId],
          );
          manifest = {
            ...manifest,
            storage_paths: storagePaths,
            tasks: tasks.rows,
            gallery_item_ids: galleryItems.rows.map((item) => item.id),
          };
          const persisted = await prepareClient.query(
            `UPDATE account_deletion_operations
                SET effect_manifest = $3::jsonb, cleanup_checkpoint = 'effects_prepared'
              WHERE id = $1 AND lease_token = $2 AND lease_expires_at > NOW()
              RETURNING id`,
            [operationId, leaseToken, JSON.stringify(manifest)],
          );
          if (!persisted.rows[0]) throw new Error("ACCOUNT_DELETION_LEASE_LOST");
          await prepareClient.query("COMMIT");
        } catch (error) {
          await prepareClient.query("ROLLBACK").catch(() => {});
          throw error;
        } finally {
          prepareClient.release();
        }
      }

      const completedEffects = new Set(manifest.completed_effects ?? []);
      async function completeEffect(effect: string, action: () => Promise<void>): Promise<void> {
        if (completedEffects.has(effect)) return;
        await assertLease();
        await action();
        await assertLease();
        completedEffects.add(effect);
        manifest = { ...manifest, completed_effects: [...completedEffects].sort() };
        await persistEffectManifest(operationId, leaseToken, manifest, "effect_completed");
      }

      async function refreshStorageManifest(): Promise<void> {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const lease = await client.query(
            `SELECT 1 FROM account_deletion_operations
              WHERE id = $1 AND lease_token = $2 AND lease_expires_at > NOW()
              FOR UPDATE`,
            [operationId, leaseToken],
          );
          if (!lease.rows[0]) throw new Error("ACCOUNT_DELETION_LEASE_LOST");
          // Lock the project-file tables while rescanning so an upload already
          // in flight cannot commit between the final task drain and this
          // manifest read. Other identity tables are fenced by the users row
          // lock and their writers' disabled-user checks below.
          await client.query(`LOCK TABLE project_files, project_file_versions IN SHARE ROW EXCLUSIVE MODE`);
          const storagePaths = await collectAccountDeletionStoragePaths(
            client as unknown as PgPool,
            userId,
            deletedProjectIds,
            (manifest.tasks ?? []).map((task) => task.id),
          );
          manifest = { ...manifest, storage_paths: storagePaths };
          const persisted = await client.query(
            `UPDATE account_deletion_operations
                SET effect_manifest = $3::jsonb, cleanup_checkpoint = 'storage_manifest_refreshed'
              WHERE id = $1 AND lease_token = $2 AND lease_expires_at > NOW()
              RETURNING id`,
            [operationId, leaseToken, JSON.stringify(manifest)],
          );
          if (!persisted.rows[0]) throw new Error("ACCOUNT_DELETION_LEASE_LOST");
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        } finally {
          client.release();
        }
      }

      const providerAccounts = await pool.query<{ id: string }>(
        "SELECT id FROM provider_subscription_accounts WHERE user_id = $1 AND status <> 'revoked' ORDER BY id",
        [userId],
      );
      for (const account of providerAccounts.rows) {
        const revokeProviderAccount = external.revokeProviderAccount;
        if (!revokeProviderAccount) throw new Error("ACCOUNT_DELETION_PROVIDER_CLEANUP_UNAVAILABLE");
        await completeEffect(`provider:${account.id}`, () => revokeProviderAccount(userId, account.id));
      }

      const githubConnection = await pool.query<{ exists: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM user_github_connections WHERE user_id = $1) AS exists",
        [userId],
      );
      if (githubConnection.rows[0]?.exists) {
        const revoke = external.revokeGithubGrant;
        if (!revoke) throw new Error("ACCOUNT_DELETION_GITHUB_CLEANUP_UNAVAILABLE");
        // The effect is idempotent and treats a missing local row as already clean.
        await completeEffect("github-grant", () => revoke(userId));
      }

      // Connected apps hold live grants at Composio (Gmail, Slack, ...); the rows
      // cascade with the user, the grants would not.
      const appConnections = await pool.query<{ id: string; external_account_id: string }>(
        `SELECT id, external_account_id FROM user_app_connections
          WHERE user_id = $1 AND status <> 'revoked' AND external_account_id IS NOT NULL
          ORDER BY id`,
        [userId],
      );
      for (const connection of appConnections.rows) {
        const revokeAppConnection = external.revokeAppConnection;
        if (!revokeAppConnection) throw new Error("ACCOUNT_DELETION_APP_CONNECTION_CLEANUP_UNAVAILABLE");
        await completeEffect(`app-connection:${connection.id}`, () =>
          revokeAppConnection(userId, connection.id, connection.external_account_id),
        );
      }
      // A sign-in abandoned after Composio created the account leaves no row
      // here, so sweep what Composio itself lists under the user's id too.
      const removeAppPartnerAccounts = external.removeAppPartnerAccounts;
      if (removeAppPartnerAccounts) {
        await completeEffect("app-partner-accounts", () => removeAppPartnerAccounts(userId));
      }
      for (const grant of await revocableGrantsForDeletion(pool, userId, manifest.mcp_user_oauth_grants)) {
        await completeEffect(`mcp-user-oauth:${grant.id}`, () => revokeMcpUserGrant(grant));
      }

      // In-app browsers: logins this person shared keep signing teammates in until forgotten.
      await completeEffect("browsers", () => removeAccountBrowserData(pool, external.browser ?? null, userId));

      const runtimeServers = await pool.query<{ id: string }>(
        "SELECT id FROM runtime_servers WHERE purchased_by = $1 AND status <> 'deleted' ORDER BY id",
        [userId],
      );
      for (const server of runtimeServers.rows) {
        const teardownRuntimeServer = external.teardownRuntimeServer;
        if (!teardownRuntimeServer) throw new Error("ACCOUNT_DELETION_RUNTIME_CLEANUP_UNAVAILABLE");
        await completeEffect(`runtime:${server.id}`, () => teardownRuntimeServer(server.id));
      }

      // An awake project VM outlives its Drive's deletion otherwise. Destroy it
      // while the billing account and tasks still exist, so its idle tail bills.
      for (const projectId of deletedProjectIds) {
        await completeEffect(`project-vm:${projectId}`, async () => {
          if ((await retireProjectVm(projectId)) !== "destroyed") {
            throw new Error("ACCOUNT_DELETION_PROJECT_VM_CLEANUP_PENDING");
          }
        });
      }

      const billing = await pool.query<{ required: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM subscriptions WHERE user_id = $1)
                OR EXISTS (SELECT 1 FROM users WHERE id = $1 AND stripe_customer_id IS NOT NULL) AS required`,
        [userId],
      );
      if (billing.rows[0]?.required) {
        const deleteBillingAccount = external.deleteBillingAccount;
        if (!deleteBillingAccount) throw new Error("ACCOUNT_DELETION_BILLING_CLEANUP_UNAVAILABLE");
        await completeEffect("billing", () => deleteBillingAccount(userId));
      }

      // A team seat is paid for by the team, not by this person's own
      // subscription, so the effect above leaves it untouched and the team would
      // keep paying for someone who no longer exists anywhere. This runs before
      // the final delete transaction and throws rather than skipping: the only
      // alternative is deleting the user with a billed seat left behind.
      const scheduleTeamMemberToFree = external.scheduleTeamMemberToFree;
      if (scheduleTeamMemberToFree) {
        await completeEffect("team-plan-seats", () => scheduleTeamMemberToFree(userId));
      }

      const deleteTask = external.deleteTask;
      if ((manifest.tasks?.length ?? 0) > 0 && !deleteTask) {
        throw new Error("ACCOUNT_DELETION_TASK_CLEANUP_UNAVAILABLE");
      }
      if (deleteTask) {
        for (const task of manifest.tasks ?? []) {
          try {
            await completeEffect(`task:${task.id}`, () => deleteTask(task));
          } catch (error) {
            const cleanupAuthority = taskResourceCleanupAuthorityFromError(error);
            if (cleanupAuthority) {
              task.cleanup_authority = cleanupAuthority;
              manifest = { ...manifest, tasks: [...(manifest.tasks ?? [])] };
              await persistEffectManifest(operationId, leaseToken, manifest, "task_cleanup_pending");
            }
            throw error;
          }
        }
      }

      for (const projectId of deletedProjectIds) {
        await completeEffect(`project-drive:${projectId}`, async () => {
          const result = await deleteProjectDrive(projectId);
          if (result === "skipped") {
            throw new Error("ACCOUNT_DELETION_PROJECT_DRIVE_CLEANUP_UNAVAILABLE");
          }
          if (result === "remaining") {
            throw new Error("ACCOUNT_DELETION_PROJECT_DRIVE_READBACK_FAILED");
          }
        });
        await completeEffect(`project-workspace:${projectId}`, async () => {
          await removeProjectWorkspace(projectId);
          if (await projectWorkspaceExists(projectId)) {
            throw new Error("ACCOUNT_DELETION_PROJECT_WORKSPACE_READBACK_FAILED");
          }
        });
      }

      // The site_domains rows cascade away with the projects below; their
      // Cloudflare registrations have to be removed while the rows still exist.
      // An admin transfer can move a listed domain away (cleanup re-checks under
      // the hostname lock) or a new one in (the final step refuses and retries):
      // custom-domain-fence.ts.
      const customDomains = await pool.query<{ id: string; hostname: string; status: string }>(
        `SELECT domain.id, domain.hostname, domain.status
           FROM site_domains domain
           JOIN sites site ON site.id = domain.site_id
          WHERE site.project_id = ANY($1::uuid[]) AND domain.kind = 'custom'
          ORDER BY domain.id`,
        [deletedProjectIds],
      );
      for (const domain of customDomains.rows) {
        const removeCustomHostname = external.removeCustomHostname;
        if (!removeCustomHostname) throw new Error("ACCOUNT_DELETION_CUSTOM_DOMAIN_CLEANUP_UNAVAILABLE");
        await completeEffect(customDomainCleanupEffect(domain.id), () =>
          removeCustomHostname(domain, deletedProjectIds),
        );
      }

      if (!completedEffects.has("content")) await refreshStorageManifest();

      const galleryItemIds = manifest.gallery_item_ids ?? [];
      const deleteGalleryContent = external.deleteGalleryContent;
      if (galleryItemIds.length > 0 && !deleteGalleryContent) {
        throw new Error("ACCOUNT_DELETION_GALLERY_CLEANUP_UNAVAILABLE");
      }
      if (deleteGalleryContent) {
        for (const galleryItemId of galleryItemIds) {
          await completeEffect(`gallery:${galleryItemId}`, () => deleteGalleryContent(galleryItemId));
        }
      }

      if (!completedEffects.has("content")) {
        const contentClient = await pool.connect();
        try {
          await contentClient.query("BEGIN");
          const lease = await contentClient.query(
            `SELECT 1 FROM account_deletion_operations
            WHERE id = $1 AND lease_token = $2 AND lease_expires_at > NOW()
            FOR UPDATE`,
            [operationId, leaseToken],
          );
          if (!lease.rows[0]) throw new Error("ACCOUNT_DELETION_LEASE_LOST");
          await contentClient.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
          await cleanupUploadSessions(contentClient, userId, deletedProjectIds);
          // Direct-message files carry no foreign key to their chat: a DM deleted with the
          // account takes its files here, before storage cleanup sees their keys unreferenced.
          const deletedChatIds = (manifest.tasks ?? []).map((task) => task.id);
          if (deletedChatIds.length > 0) {
            await authorizeWorkspaceSyncProjection(contentClient);
            await contentClient.query("DELETE FROM project_files WHERE private_chat_id = ANY($1::uuid[])", [
              deletedChatIds,
            ]);
          }
          await rewriteIdentityRows(contentClient, userId, deletedProjectIds, manifest.identity);
          const taskResidual = await contentClient.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count
             FROM tasks task
             LEFT JOIN projects project ON project.id = task.project_id
            WHERE ${deletableAccountTaskSql("task", "project")}`,
            [userId, deletedProjectIds],
          );
          if (Number(taskResidual.rows[0]?.count) !== 0) throw new Error("ACCOUNT_DELETION_TASK_READBACK_FAILED");
          await assertDeletedProjectDomainsCleaned(contentClient, deletedProjectIds, completedEffects);
          await contentClient.query("DELETE FROM projects WHERE id = ANY($1::uuid[]) AND created_by = $2", [
            deletedProjectIds,
            userId,
          ]);
          // `scope_id` has no foreign key, so a deleted project's keys are removed here.
          await contentClient.query(
            `DELETE FROM keychain_entries
              WHERE scope_type = 'project' AND scope_id = ANY($1::uuid[])
                AND NOT EXISTS (SELECT 1 FROM projects WHERE projects.id = keychain_entries.scope_id)`,
            [deletedProjectIds],
          );
          await removeDeletedProjectBrowserLogins(contentClient, deletedProjectIds);
          await contentClient.query(
            `DELETE FROM skills
              WHERE created_by = $1 AND source_kind = 'manual' AND visibility = 'private'`,
            [userId],
          );
          // A personal custom app can live in a shared team, so deleting only
          // the user's personal team leaves its server and live installation
          // behind. Remove the live dependency tree explicitly before the
          // catalog rows so restrictive version foreign keys cannot strand it.
          await contentClient.query(
            `DELETE FROM mcp_bindings
              WHERE server_id IN (
                SELECT id FROM mcp_servers
                 WHERE created_by = $1 AND source_kind = 'team_private' AND visibility = 'private'
              )`,
            [userId],
          );
          await contentClient.query(
            `DELETE FROM mcp_installation_secrets
              WHERE installation_id IN (
                SELECT installation.id
                  FROM mcp_installations installation
                  JOIN mcp_servers server ON server.id = installation.server_id
                 WHERE server.created_by = $1
                   AND server.source_kind = 'team_private'
                   AND server.visibility = 'private'
              )`,
            [userId],
          );
          await contentClient.query(
            `DELETE FROM mcp_installations
              WHERE server_id IN (
                SELECT id FROM mcp_servers
                 WHERE created_by = $1 AND source_kind = 'team_private' AND visibility = 'private'
              )`,
            [userId],
          );
          await contentClient.query(
            `UPDATE mcp_servers
                SET latest_version_id = NULL
              WHERE created_by = $1 AND source_kind = 'team_private' AND visibility = 'private'`,
            [userId],
          );
          await contentClient.query(
            `DELETE FROM mcp_server_versions
              WHERE server_id IN (
                SELECT id FROM mcp_servers
                 WHERE created_by = $1 AND source_kind = 'team_private' AND visibility = 'private'
              )`,
            [userId],
          );
          await contentClient.query(
            `DELETE FROM mcp_servers
              WHERE created_by = $1 AND source_kind = 'team_private' AND visibility = 'private'`,
            [userId],
          );
          await contentClient.query("DELETE FROM mcp_bindings WHERE scope_type = 'user' AND scope_id = $1", [userId]);
          await contentClient.query("DELETE FROM forum_attachments WHERE uploaded_by = $1", [userId]);
          await contentClient.query("DELETE FROM forum_comments WHERE created_by = $1", [userId]);
          await contentClient.query("DELETE FROM forum_posts WHERE created_by = $1", [userId]);
          await contentClient.query("DELETE FROM gallery_items WHERE submitted_by = $1 OR added_by = $1", [userId]);
          await contentClient.query(
            `UPDATE video_generation_jobs job
                SET status = 'cancelled', updated_at = NOW()
               FROM video_projects video
              WHERE job.video_project_id = video.id
                AND video.created_by = $1
                AND NOT ${survivingTeamMemberSql("video.team_id", "$1")}
                AND job.status IN ('queued', 'running', 'polling')`,
            [userId],
          );
          await contentClient.query(
            `DELETE FROM video_projects video
            WHERE video.created_by = $1
              AND NOT ${survivingTeamMemberSql("video.team_id", "$1")}`,
            [userId],
          );
          completedEffects.add("content");
          manifest = { ...manifest, completed_effects: [...completedEffects].sort() };
          const contentPersisted = await contentClient.query(
            `UPDATE account_deletion_operations
              SET effect_manifest = $3::jsonb, cleanup_checkpoint = 'content_removed', last_error_code = NULL
            WHERE id = $1 AND lease_token = $2 AND lease_expires_at > NOW()
            RETURNING id`,
            [operationId, leaseToken, JSON.stringify(manifest)],
          );
          if (!contentPersisted.rows[0]) throw new Error("ACCOUNT_DELETION_LEASE_LOST");
          await contentClient.query("COMMIT");
        } catch (error) {
          await contentClient.query("ROLLBACK").catch(() => {});
          throw error;
        } finally {
          contentClient.release();
        }
      }

      const storage = external.storage;
      if (!storage) throw new Error("ACCOUNT_DELETION_STORAGE_CLEANUP_UNAVAILABLE");
      await completeEffect("storage", () =>
        deleteUnreferencedAccountStorage(pool, storage, operationId, manifest.storage_paths ?? []),
      );

      const unresolved = await pool.query<{ count: string }>(
        `SELECT (
           (SELECT COUNT(*) FROM runtime_servers WHERE purchased_by = $1 AND status <> 'deleted') +
           (SELECT COUNT(*) FROM provider_subscription_accounts WHERE user_id = $1 AND status <> 'revoked') +
           (SELECT COUNT(*) FROM user_app_connections
             WHERE user_id = $1 AND status <> 'revoked' AND external_account_id IS NOT NULL) +
           (SELECT COUNT(*) FROM subscriptions WHERE user_id = $1) +
           (SELECT COUNT(*) FROM users WHERE id = $1 AND stripe_customer_id IS NOT NULL)
         )::text AS count`,
        [userId],
      );
      if (Number(unresolved.rows[0]?.count) !== 0) throw new Error("ACCOUNT_DELETION_EXTERNAL_READBACK_FAILED");

      const finalClient = await pool.connect();
      try {
        await finalClient.query("BEGIN");
        await finalClient.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
        // The GitHub grant was revoked by the completed external effect above;
        // remove the local credential only after that effect has been recorded.
        await finalClient.query("DELETE FROM user_github_connections WHERE user_id = $1", [userId]);
        await cleanupUploadSessions(finalClient, userId, deletedProjectIds);
        await rewriteIdentityRows(finalClient, userId, deletedProjectIds, manifest.identity);
        const personalTeams = await finalClient.query<{ id: string }>(
          "SELECT id FROM teams WHERE slug = $1 FOR UPDATE",
          [`personal-${userId}`],
        );
        const personalTeamIds = personalTeams.rows.map((row) => row.id);
        if (personalTeamIds.length > 0) {
          await finalClient.query(
            `DELETE FROM teams team
              WHERE team.id = ANY($1::uuid[])
                AND NOT EXISTS (
                  SELECT 1 FROM memberships member
                   WHERE member.team_id = team.id AND member.user_id <> $2
                )
                AND NOT EXISTS (
                  SELECT 1 FROM projects project
                   WHERE project.team_id = team.id AND project.kind <> 'inbox'
                )
                AND NOT EXISTS (SELECT 1 FROM skills skill WHERE skill.owner_team_id = team.id)`,
            [personalTeamIds, userId],
          );
          await finalClient.query(
            `UPDATE teams
                SET name = 'Former teammate workspace', slug = 'former-teammate-' || id::text,
                    domain_allowlist = '{}'::text[], logo_url = NULL
              WHERE id = ANY($1::uuid[])`,
            [personalTeamIds],
          );
          // A personal team that survives (another member holds it) keeps its
          // brand, but not the logo: its bytes were collected for deletion
          // above, like the team logo's.
          await finalClient.query(
            `UPDATE brand_configs SET logo_urls = '{}'::jsonb, updated_at = NOW() WHERE team_id = ANY($1::uuid[])`,
            [personalTeamIds],
          );
        }
        const identityResidual = await finalClient.query<{ count: string }>(
          `SELECT (
             (SELECT COUNT(*) FROM project_messages WHERE author_id = $1) +
             (SELECT COUNT(*) FROM agent_task_comments WHERE author_id = $1) +
             (SELECT COUNT(*) FROM video_comments WHERE author_id = $1) +
             (SELECT COUNT(*) FROM project_file_upload_sessions WHERE uploader_id = $1) +
             (SELECT COUNT(*) FROM provider_auth_selections WHERE actor_user_id_snapshot = $1) +
             (SELECT COUNT(*) FROM agent_messages
               WHERE content->'author'->>'id' = $1::text
                  OR content->'author'->>'user_id' = $1::text
                  OR content->'author'->>'userId' = $1::text
                  OR content->'author'->>'email' = $2
                  OR content->'author'->>'avatarUrl' = $3
                  OR content->'author'->>'avatar_url' = $3
                  OR content->'author'->>'profileUrl' LIKE '%' || $1::text || '%'
                  OR content->'author'->>'profile_url' LIKE '%' || $1::text || '%')
           )::text AS count`,
          [userId, manifest.identity.email, manifest.identity.avatar_url],
        );
        if (Number(identityResidual.rows[0]?.count) !== 0) {
          await finalClient.query(
            `UPDATE account_deletion_operations
                SET cleanup_checkpoint = 'identity_rewrite'
              WHERE id = $1 AND lease_token = $2 AND lease_expires_at > NOW()`,
            [operationId, leaseToken],
          );
          await rewriteIdentityRows(finalClient, userId, deletedProjectIds, manifest.identity);
        }
        const mcpResidual = await finalClient.query<{ count: string }>(
          `SELECT (
             (SELECT COUNT(*) FROM mcp_servers
               WHERE created_by = $1
                 AND source_kind = 'team_private'
                 AND visibility = 'private') +
             (SELECT COUNT(*)
                FROM mcp_installations installation
                JOIN mcp_servers server ON server.id = installation.server_id
               WHERE server.created_by = $1
                 AND server.source_kind = 'team_private'
                 AND server.visibility = 'private') +
             (SELECT COUNT(*)
                FROM mcp_installation_secrets secret
                JOIN mcp_installations installation ON installation.id = secret.installation_id
                JOIN mcp_servers server ON server.id = installation.server_id
               WHERE server.created_by = $1
                 AND server.source_kind = 'team_private'
                 AND server.visibility = 'private') +
             (SELECT COUNT(*)
                FROM mcp_server_versions version
                JOIN mcp_servers server ON server.id = version.server_id
               WHERE server.created_by = $1
                 AND server.source_kind = 'team_private'
                 AND server.visibility = 'private') +
             (SELECT COUNT(*) FROM mcp_bindings
               WHERE scope_type = 'user' AND scope_id = $1) +
             (SELECT COUNT(*) FROM mcp_custom_oauth_clients oauth_client JOIN mcp_installations installation
                ON installation.id = oauth_client.installation_id JOIN mcp_servers server ON server.id = installation.server_id
               WHERE server.created_by = $1 AND server.source_kind = 'team_private' AND server.visibility = 'private')
           )::text AS count`,
          [userId],
        );
        if (Number(mcpResidual.rows[0]?.count) !== 0) {
          throw new Error("ACCOUNT_DELETION_MCP_READBACK_FAILED");
        }
        const completed = await finalClient.query(
          `UPDATE account_deletion_operations
              SET state = 'complete', user_id = NULL, preview_inventory = NULL, inventory_fingerprint = NULL,
                  preview_expires_at = NULL, effect_manifest = NULL, cleanup_checkpoint = 'complete',
                  completed_at = NOW(), next_attempt_at = NULL, lease_token = NULL, lease_expires_at = NULL,
                  last_error_code = NULL
            WHERE id = $1 AND lease_token = $2 AND lease_expires_at > NOW()
            RETURNING id`,
          [operationId, leaseToken],
        );
        if (!completed.rows[0]) throw new Error("ACCOUNT_DELETION_LEASE_LOST");
        // The user who connected a team to the Marketplace is the connection's `connected_by`, an
        // ON DELETE RESTRICT reference that the Marketplace service identity resolves through. Hand
        // it to another member with an identity on that connection; with nobody left, the
        // connection goes with them.
        await finalClient.query(
          `UPDATE marketplace_connections connection
              SET connected_by = (
                SELECT identity.user_id FROM marketplace_identities identity
                 WHERE identity.connection_id = connection.id AND identity.user_id <> $1
                 ORDER BY identity.created_at, identity.user_id LIMIT 1)
            WHERE connection.connected_by = $1
              AND EXISTS (
                SELECT 1 FROM marketplace_identities identity
                 WHERE identity.connection_id = connection.id AND identity.user_id <> $1)`,
          [userId],
        );
        await finalClient.query("DELETE FROM marketplace_connections WHERE connected_by = $1", [userId]);
        await finalClient.query("DELETE FROM users WHERE id = $1", [userId]);
        const residual = await finalClient.query<{ count: string }>(
          `SELECT (
             (SELECT COUNT(*) FROM users WHERE id = $1) +
             (SELECT COUNT(*) FROM sessions WHERE user_id = $1) +
             (SELECT COUNT(*) FROM memberships WHERE user_id = $1) +
             (SELECT COUNT(*) FROM project_collaborators WHERE user_id = $1) +
             (SELECT COUNT(*) FROM figma_oauth_tokens WHERE user_id = $1) +
             (SELECT COUNT(*) FROM user_github_connections WHERE user_id = $1) +
             (SELECT COUNT(*) FROM keychain_entries WHERE scope_type = 'user' AND scope_id = $1) +
             (SELECT COUNT(*) FROM push_subscriptions WHERE user_id = $1) +
             (SELECT COUNT(*) FROM native_push_tokens WHERE user_id = $1) +
             (SELECT COUNT(*) FROM mcp_user_oauth_tokens WHERE user_id = $1) +
             (SELECT COUNT(*) FROM mcp_bindings WHERE scope_type = 'user' AND scope_id = $1) +
             (SELECT COUNT(*) FROM teams
               WHERE slug = 'personal-' || $1::text
                  OR slug LIKE '%' || $1::text || '%') +
             (SELECT COUNT(*) FROM projects WHERE id = ANY($2::uuid[])) +
             (SELECT COUNT(*) FROM video_projects video
               WHERE video.created_by = $1
                 AND NOT ${survivingTeamMemberSql("video.team_id", "$1")}) +
             (SELECT COUNT(*) FROM skills
               WHERE created_by = $1 AND source_kind = 'manual' AND visibility = 'private') +
             (SELECT COUNT(*) FROM tasks task
               LEFT JOIN projects project ON project.id = task.project_id
              WHERE ${deletableAccountTaskSql("task", "project")}) +
             (SELECT COUNT(*) FROM gallery_items WHERE submitted_by = $1 OR added_by = $1) +
             (SELECT COUNT(*) FROM forum_posts WHERE created_by = $1) +
             (SELECT COUNT(*) FROM forum_comments WHERE created_by = $1) +
             (SELECT COUNT(*) FROM forum_attachments WHERE uploaded_by = $1) +
             (SELECT COUNT(*) FROM provider_auth_selections WHERE actor_user_id_snapshot = $1) +
             (SELECT COUNT(*) FROM project_messages WHERE author_id = $1) +
             (SELECT COUNT(*) FROM agent_task_comments WHERE author_id = $1) +
             (SELECT COUNT(*) FROM video_comments WHERE author_id = $1) +
             (SELECT COUNT(*) FROM element_comments element
                JOIN agent_task_comments comment ON comment.source_comment_id = element.id
               WHERE comment.author_detached_reason = 'account_deleted'
                 AND (element.author <> 'Former teammate'
                      OR element.author_detached_reason IS DISTINCT FROM 'account_deleted')) +
             (SELECT COUNT(*) FROM agent_messages WHERE content->'author'->>'id' = $1::text
                OR content->'author'->>'user_id' = $1::text OR content->'author'->>'userId' = $1::text
                OR content->'author'->>'email' = $3
                OR content->'author'->>'avatarUrl' = $4 OR content->'author'->>'avatar_url' = $4
                OR content->'author'->>'profileUrl' LIKE '%' || $1::text || '%'
                OR content->'author'->>'profile_url' LIKE '%' || $1::text || '%')
           )::text AS count`,
          [userId, deletedProjectIds, manifest.identity.email, manifest.identity.avatar_url],
        );
        if (Number(residual.rows[0]?.count) !== 0) throw new Error("ACCOUNT_DELETION_READBACK_FAILED");
        if (personalTeamIds.length > 0) {
          const unsafePersonalTeams = await finalClient.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count
               FROM teams
              WHERE id = ANY($1::uuid[])
                AND (name <> 'Former teammate workspace'
                     OR slug <> 'former-teammate-' || id::text
                     OR cardinality(domain_allowlist) <> 0)`,
            [personalTeamIds],
          );
          if (Number(unsafePersonalTeams.rows[0]?.count) !== 0) {
            throw new Error("ACCOUNT_DELETION_PERSONAL_TEAM_READBACK_FAILED");
          }
        }
        const retained = await finalClient.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM projects WHERE id = ANY($1::uuid[])",
          [retainedProjectIds],
        );
        if (Number(retained.rows[0]?.count) !== retainedProjectIds.length) {
          throw new Error("ACCOUNT_DELETION_RETAINED_PROJECT_READBACK_FAILED");
        }
        await finalClient.query("COMMIT");
      } catch (error) {
        await finalClient.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        finalClient.release();
      }
    } catch (error) {
      await scheduleRetry(operationId, leaseToken, "CLEANUP_RETRY").catch((retryError) => {
        log.error("account deletion retry scheduling failed", {
          error: retryError instanceof Error ? retryError.message : String(retryError),
        });
      });
      throw error;
    } finally {
      clearInterval(heartbeat);
      await heartbeatRenewal.catch(() => {});
    }
    return 1;
  }

  return { preview, confirm, status, processPending };
}
