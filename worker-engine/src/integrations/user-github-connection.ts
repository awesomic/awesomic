import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { loadPersistedRootAuthor } from "@/agent/provider-auth/selection.ts";
import type { GitCredential } from "@/agent/providers/git-credential-env.ts";
import { accountWriteEligibleUserSql } from "@/db/account-write-eligibility.ts";
import type { PgPool } from "@/db/pool.ts";
import { deriveSomicSecretSubkey, SOMIC_SECRET_ENC_KEY_ENV } from "@/secrets/key-material.ts";
import { createLogger, type Logger } from "@/shared/logger.ts";

/**
 * A Studio user's own GitHub user token (migration 290), issued when they
 * approve Awesomic's GitHub App (routes/user-github-connection.ts). It is the
 * only GitHub credential an agent turn gets: a turn that user sends runs git and
 * GitHub REST calls (curl) with it, so their commits, pushes and pull requests
 * carry their own GitHub identity.
 */

const ENVELOPE_PREFIX = "v1:";
const SUBKEY_INFO = "somic-user-github-token-v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const GITHUB_USER_API_URL = "https://api.github.com/user";
const GITHUB_API_HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "awesomic-studio",
  "X-GitHub-Api-Version": "2022-11-28",
} as const;
const GITHUB_API_TIMEOUT_MS = 10_000;

export interface GithubOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** The page that lets a person choose which repositories the App may reach. */
  installUrl: string;
}

/** The same GitHub OAuth App configuration used by connect and disconnect. */
export function loadGithubOAuthConfig(env: Record<string, string | undefined> = process.env): GithubOAuthConfig | null {
  const clientId = env.GITHUB_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_OAUTH_CLIENT_SECRET?.trim();
  const redirectUri = env.GITHUB_OAUTH_REDIRECT_URI?.trim();
  const appSlug = env.GITHUB_APP_SLUG?.trim();
  if (!clientId || !clientSecret || !redirectUri || !appSlug) return null;
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(appSlug)) return null;
  try {
    new URL(redirectUri);
  } catch {
    return null;
  }
  return { clientId, clientSecret, redirectUri, installUrl: `https://github.com/apps/${appSlug}/installations/new` };
}

/** The GitHub account a token belongs to, as `GET /user` reports it. */
export interface GithubAccount {
  id: number;
  login: string;
  name: string | null;
}

/**
 * `needs_reconnect`: a row exists but its token can no longer be decrypted (for
 * example after the encryption key rotated), so turns run without GitHub until
 * the person connects again.
 */
export const USER_GITHUB_CONNECTION_STATUSES = ["connected", "needs_reconnect"] as const;
export type UserGithubConnectionStatus = (typeof USER_GITHUB_CONNECTION_STATUSES)[number];

/** What the API may show about a connection. The token itself never leaves. */
export interface UserGithubConnectionView {
  status: UserGithubConnectionStatus;
  githubLogin: string;
  tokenLast4: string;
  connectedAt: string;
  updatedAt: string;
}

export class GithubTokenRejectedError extends Error {
  constructor(readonly status: number) {
    super(`GitHub did not accept the token (HTTP ${status})`);
    this.name = "GithubTokenRejectedError";
  }
}

/**
 * Ask GitHub who the token belongs to. This is both the validity check before
 * the token is stored and the source of the login and commit identity.
 */
export async function fetchGithubAccount(token: string, fetchImpl: typeof fetch = fetch): Promise<GithubAccount> {
  const response = await fetchImpl(GITHUB_USER_API_URL, {
    headers: {
      ...GITHUB_API_HEADERS,
      Authorization: `Bearer ${token}`,
    },
    signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
  });
  if (!response.ok) throw new GithubTokenRejectedError(response.status);
  const body = (await response.json()) as Record<string, unknown> | null;
  const id = body?.id;
  const login = body?.login;
  const name = body?.name;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || typeof login !== "string" || !login) {
    throw new GithubTokenRejectedError(response.status);
  }
  return { id, login, name: typeof name === "string" && name.trim() ? name.trim() : null };
}

export const GITHUB_USER_INSTALLATIONS_API_URL = "https://api.github.com/user/installations?per_page=1";

/**
 * Whether the person can reach any installation of the App. A user token opens
 * private repositories only where the App is installed, so a person with none
 * is sent on to the repository picker right after approving.
 */
export async function hasGithubAppInstallation(token: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const response = await fetchImpl(GITHUB_USER_INSTALLATIONS_API_URL, {
    headers: { ...GITHUB_API_HEADERS, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`GitHub installations check failed (HTTP ${response.status})`);
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const total = body?.total_count;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) {
    throw new Error("GitHub installations response unreadable");
  }
  return total > 0;
}

/**
 * Commits are attributed to the GitHub account itself: its display name (or
 * login) and the private noreply address GitHub links to that account, so a
 * commit never publishes an email the person did not choose to share.
 */
export function githubCommitIdentity(account: GithubAccount): { name: string; email: string } {
  return { name: account.name ?? account.login, email: `${account.id}+${account.login}@users.noreply.github.com` };
}

export function encryptUserGithubToken(userId: string, token: string): string {
  if (!token) throw new Error("encryptUserGithubToken: token must be non-empty");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", subkey(), iv);
  cipher.setAAD(associatedData(userId));
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return `${ENVELOPE_PREFIX}${iv.toString("base64")}:${Buffer.concat([encrypted, cipher.getAuthTag()]).toString("base64")}`;
}

/** Throws when the envelope is malformed or belongs to a different user. */
export function decryptUserGithubToken(userId: string, envelope: string): string {
  if (!envelope.startsWith(ENVELOPE_PREFIX)) throw new Error("decryptUserGithubToken: unknown version prefix");
  const [ivB64, payloadB64] = envelope.slice(ENVELOPE_PREFIX.length).split(":");
  if (!ivB64 || !payloadB64) throw new Error("decryptUserGithubToken: malformed envelope");
  const iv = Buffer.from(ivB64, "base64");
  const payload = Buffer.from(payloadB64, "base64");
  if (iv.byteLength !== IV_BYTES || payload.byteLength <= TAG_BYTES) {
    throw new Error("decryptUserGithubToken: malformed envelope");
  }
  const decipher = createDecipheriv("aes-256-gcm", subkey(), iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(associatedData(userId));
  decipher.setAuthTag(payload.subarray(payload.byteLength - TAG_BYTES));
  const plain = Buffer.concat([decipher.update(payload.subarray(0, payload.byteLength - TAG_BYTES)), decipher.final()]);
  return plain.toString("utf8");
}

function subkey(): Buffer {
  return deriveSomicSecretSubkey(process.env[SOMIC_SECRET_ENC_KEY_ENV]?.trim(), SUBKEY_INFO);
}

function associatedData(userId: string): Buffer {
  return Buffer.from(`user-github-token:v1:${userId}`, "utf8");
}

interface ConnectionRow {
  encrypted_token: string;
  token_last4: string;
  github_login: string;
  commit_name: string;
  commit_email: string;
  created_at: Date | string;
  updated_at: Date | string;
}

const CONNECTION_COLUMNS =
  "encrypted_token, token_last4, github_login, commit_name, commit_email, created_at, updated_at";

function toView(row: ConnectionRow, status: UserGithubConnectionStatus): UserGithubConnectionView {
  return {
    status,
    githubLogin: row.github_login,
    tokenLast4: row.token_last4,
    connectedAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

async function readConnectionRow(pool: PgPool, userId: string): Promise<ConnectionRow | null> {
  const result = await pool.query<ConnectionRow>(
    `SELECT ${CONNECTION_COLUMNS} FROM user_github_connections WHERE user_id = $1`,
    [userId],
  );
  return result.rows[0] ?? null;
}

export async function getUserGithubConnection(pool: PgPool, userId: string): Promise<UserGithubConnectionView | null> {
  const row = await readConnectionRow(pool, userId);
  if (!row) return null;
  try {
    decryptUserGithubToken(userId, row.encrypted_token);
  } catch {
    return toView(row, "needs_reconnect");
  }
  return toView(row, "connected");
}

/** Replaces any earlier token: one connection per user. */
export async function saveUserGithubConnection(
  pool: PgPool,
  userId: string,
  token: string,
  account: GithubAccount,
): Promise<UserGithubConnectionView | null> {
  const identity = githubCommitIdentity(account);
  const result = await pool.query<ConnectionRow>(
    `INSERT INTO user_github_connections
       (user_id, encrypted_token, token_last4, github_user_id, github_login, commit_name, commit_email)
     SELECT eligible.id, $2, $3, $4, $5, $6, $7
       FROM (${accountWriteEligibleUserSql("$1", "update")}) eligible
     ON CONFLICT (user_id) DO UPDATE SET
       encrypted_token = EXCLUDED.encrypted_token,
       token_last4 = EXCLUDED.token_last4,
       github_user_id = EXCLUDED.github_user_id,
       github_login = EXCLUDED.github_login,
       commit_name = EXCLUDED.commit_name,
       commit_email = EXCLUDED.commit_email,
       updated_at = NOW()
     RETURNING ${CONNECTION_COLUMNS}`,
    [
      userId,
      encryptUserGithubToken(userId, token),
      token.slice(-4),
      account.id,
      account.login,
      identity.name,
      identity.email,
    ],
  );
  const row = result.rows[0];
  return row ? toView(row, "connected") : null;
}

interface DeleteUserGithubConnectionDeps {
  fetchImpl?: typeof fetch;
  loadConfig?: () => GithubOAuthConfig | null;
  log?: Pick<Logger, "warn">;
}

type GithubGrantRevokeStage = "configuration" | "request";

class GithubGrantHttpError extends Error {
  constructor(readonly status: number) {
    super(`GitHub grant revoke failed (HTTP ${status})`);
    this.name = "GithubGrantHttpError";
  }
}

class GithubGrantRevokeError extends Error {
  readonly errorName: string;
  readonly status?: number;

  constructor(
    readonly stage: GithubGrantRevokeStage,
    cause: unknown,
  ) {
    super(`GitHub grant revoke failed during ${stage}`, { cause });
    this.name = "GithubGrantRevokeError";
    this.errorName = cause instanceof Error ? cause.name : "UnknownError";
    if (cause instanceof GithubGrantHttpError) this.status = cause.status;
  }
}

/** Revoke one known token; 404 means GitHub already removed the grant. */
export async function revokeGithubTokenGrant(
  token: string,
  config: GithubOAuthConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const response = await fetchImpl(`https://api.github.com/applications/${encodeURIComponent(config.clientId)}/grant`, {
    method: "DELETE",
    headers: {
      ...GITHUB_API_HEADERS,
      Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ access_token: token }),
    signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
  });
  if (!response.ok && response.status !== 404) throw new GithubGrantHttpError(response.status);
}

/** Revoke the stored remote GitHub grant, failing so durable cleanup can retry. */
export async function revokeUserGithubGrant(
  pool: Pick<PgPool, "query">,
  userId: string,
  deps: DeleteUserGithubConnectionDeps = {},
): Promise<void> {
  const row = await pool.query<{ encrypted_token: string }>(
    "SELECT encrypted_token FROM user_github_connections WHERE user_id = $1",
    [userId],
  );
  const connection = row.rows[0];
  if (!connection) return;

  let config: GithubOAuthConfig | null;
  try {
    config = (deps.loadConfig ?? loadGithubOAuthConfig)();
  } catch (error) {
    throw new GithubGrantRevokeError("configuration", error);
  }
  if (!config) {
    throw new GithubGrantRevokeError("configuration", new Error("GitHub OAuth App is not configured"));
  }

  // A missing or bad key is configuration and worth retrying; a stored envelope the
  // key cannot open never becomes readable, so there is no grant we could revoke and
  // retrying would only block the deletion forever.
  try {
    subkey();
  } catch (error) {
    throw new GithubGrantRevokeError("configuration", error);
  }
  let token: string;
  try {
    token = decryptUserGithubToken(userId, connection.encrypted_token);
  } catch (error) {
    (deps.log ?? createLogger("user-github-connection")).warn("GitHub token unreadable; nothing to revoke", {
      reason: "token_decryption_failed",
      error_name: error instanceof Error ? error.name : typeof error,
      user_id: userId,
    });
    return;
  }
  try {
    await revokeGithubTokenGrant(token, config, deps.fetchImpl ?? fetch);
  } catch (error) {
    throw new GithubGrantRevokeError("request", error);
  }
}

/** Revoke the remote GitHub grant best-effort, then always remove the local credential. */
export async function deleteUserGithubConnection(
  pool: Pick<PgPool, "query">,
  userId: string,
  deps: DeleteUserGithubConnectionDeps = {},
): Promise<boolean> {
  try {
    await revokeUserGithubGrant(pool, userId, deps);
  } catch (error) {
    const failure = error instanceof GithubGrantRevokeError ? error : new GithubGrantRevokeError("request", error);
    (deps.log ?? createLogger("user-github-connection")).warn(
      "GitHub grant revoke failed; deleting the local connection",
      {
        reason: `${failure.stage}_failed`,
        error_name: failure.errorName,
        ...(failure.status === undefined ? {} : { status: failure.status }),
        user_id: userId,
      },
    );
  }
  const result = await pool.query("DELETE FROM user_github_connections WHERE user_id = $1", [userId]);
  return (result.rowCount ?? 0) > 0;
}

/**
 * The credential a turn this user sends runs with, or null when they have not
 * connected GitHub. An unreadable stored credential is a real connection
 * failure, so it must surface rather than appear as a missing connection.
 */
export async function resolveUserGithubCredential(pool: PgPool, userId: string): Promise<GitCredential | null> {
  const row = await readConnectionRow(pool, userId);
  if (!row) return null;
  return {
    token: decryptUserGithubToken(userId, row.encrypted_token),
    commitIdentity: { name: row.commit_name, email: row.commit_email },
  };
}

export interface ResolveTurnGitCredentialInput {
  taskId: string;
  sessionId: string;
  messageId: string;
  /**
   * False for scheduled runs and internal continuations: no person sent them,
   * so no one's GitHub applies — the same rule personal Claude and Codex
   * connections follow.
   */
  personalEligible: boolean;
}

/**
 * The GitHub credential one agent turn runs with, resolved once by the worker:
 * the connection of the person who sent the message, so commits, pushes and
 * pull requests are theirs. Null when no person sent the turn or they have not
 * connected GitHub; git then has no credential and the agent says so.
 *
 * GitHub is non-essential turn setup: an unreadable stored token or a failed
 * author lookup must not fail the whole chat turn. It fails open with a warning
 * (the error message only, never the token) and the turn runs without git
 * credentials; the Apps drawer is where the person sees and repairs it.
 */
export async function resolveTurnGitCredential(
  pool: PgPool,
  input: ResolveTurnGitCredentialInput,
  log: Pick<Logger, "warn">,
): Promise<GitCredential | null> {
  if (!input.personalEligible) return null;
  try {
    const author = await loadPersistedRootAuthor(pool, input);
    return author ? await resolveUserGithubCredential(pool, author.userId) : null;
  } catch (error) {
    log.warn("personal GitHub credential unavailable; turn continues without git credentials", {
      task_id: input.taskId,
      session_id: input.sessionId,
      message_id: input.messageId,
      error: error instanceof Error ? `${error.name}: ${error.message}` : "unknown error",
    });
    return null;
  }
}
