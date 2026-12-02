import * as v from "valibot";
import type { AgentModelToggles } from "../lib/agent-model-toggles";
import { settleAdClickSave } from "../lib/mkt-visitor";
import type { OnboardingState } from "../lib/onboarding/onboarding-state";
import { snakeToCamel } from "./case";
import { ApiError, type RequestOptions, request } from "./client";

export interface AuthUser {
  id: string;
  /** May be a placeholder (`owner@<id>.invalid`) for a self-hosted owner: render it through `displayEmail`. */
  email: string;
  /**
   * The account signed in with the setup link and has no real email or password yet. Absent on
   * responses from before this shipped: treat it as false.
   */
  emailPlaceholder?: boolean;
  name: string;
  role: string;
  avatarUrl: string | null;
  /** The person's job title ("Brand designer"), shown to teammates who assign them work. */
  jobTitle?: string | null;
  /**
   * Public-profile visibility (migration 113). Optional so cached sessions from
   * before this shipped still type-check until the next /auth/me hydration;
   * treat `undefined` as public (matches the column default).
   */
  profilePublic?: boolean;
  teamId: string | null;
  teamName: string | null;
  teamRole: string | null;
  /**
   * Team feature flags (JSONB from the `teams` table). Use
   * `ui/src/lib/feature-flags.ts` `isFeatureEnabled` — handles both the
   * already-parsed object and the legacy string-encoded form. Optional
   * so cached sessions from before round-16 don't break the type check
   * before a fresh /auth/me hydration.
   */
  featureFlags?: unknown;
  /** Server-persisted provider/model availability. Missing keys are enabled. */
  agentModelToggles?: AgentModelToggles;
  /** Account-level first-run flags; absent until a response that carries them arrives. */
  onboarding?: OnboardingState;
  /**
   * Models the team's owner permits (migration 271). `null` means no
   * restriction; `undefined` means this response did not carry it (avatar and
   * PATCH /auth/me paths do not), which is NOT the same as "nothing allowed".
   * Both leave the model picker complete — see
   * `ui/src/lib/team-model-allowlist.ts`. The turn is refused server-side
   * regardless, so this is a convenience, never the boundary.
   */
  teamAllowedAgentModels?: string[] | null;
  /**
   * The image and video allowlists, carried on the same channel and under the
   * same absent-vs-null contract as `teamAllowedAgentModels` above. Independent
   * per category: a team may restrict video and leave images open.
   */
  teamAllowedImageModels?: string[] | null;
  teamAllowedVideoModels?: string[] | null;
  /**
   * Whether this account has a Marketplace seat on its team's connection, so
   * it may send a Talent task. It is the same rule the server enforces, so the
   * composer never offers a send the worker would refuse. Absent when the
   * response did not carry it (older sessions): treat it as "cannot send".
   */
  canSendTalentTasks?: boolean;
  /**
   * The team buys plans per member (`teams.plan_per_member`), the only teams where a member's plan
   * request reaches an owner who can answer it. Absent when the response did not carry it: treat
   * it as "not per member".
   */
  teamPlanPerMember?: boolean;
  /**
   * The team's custom logo (migration 376), shown in place of the Awesomic
   * mark and favicon for every member. `null` means default branding;
   * `undefined` means this response did not carry it (avatar and PATCH
   * /auth/me paths), which the auth store carries over from the previous user.
   */
  teamLogoUrl?: string | null;
  /**
   * The Admin -> Infra Video Studio switch. Platform-wide, not per team. `undefined` means this
   * response did not carry it (avatar and PATCH /auth/me paths), which the auth store carries over
   * from the previous user; anything but `true` is off.
   */
  videoStudioEnabled?: boolean;
}

export interface LoginResponse {
  token: string;
  user: AuthUser;
}

export interface EmailConfirmResponse extends LoginResponse {
  redirectTo: string;
}

/** What a failed mailbox confirmation means for the page; the confirm route's error envelope is read only here. */
export type EmailConfirmFailure =
  | { kind: "other_browser" }
  | { kind: "expired" }
  | { kind: "verify_access" }
  | { kind: "refused"; reason: string | null };

export function emailConfirmFailure(error: unknown): EmailConfirmFailure {
  const body = error instanceof ApiError && error.body && typeof error.body === "object" ? error.body : null;
  const code =
    body && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : null;
  if (code === "other_browser") return { kind: "other_browser" };
  if (code === "expired" || code === "invalid_request") return { kind: "expired" };
  if (code === "verify_access") return { kind: "verify_access" };
  return { kind: "refused", reason: code };
}

export function confirmEmailApi(token: string): Promise<EmailConfirmResponse> {
  return request<EmailConfirmResponse>("/auth/email-confirm", {
    method: "POST",
    body: { token },
    retry: false,
  });
}

export type RegisterResponse =
  | { token: string; user: AuthUser }
  | { user: { id: string; email: string; name: string }; message: string };

export interface PasswordResetRequestResponse {
  message: string;
  resetUrl?: string;
}

const AccountDeletionProjectSchema = v.object({ name: v.string() });

const AccountDeletionPreviewSchema = v.object({
  previewId: v.string(),
  expiresAt: v.string(),
  canConfirm: v.boolean(),
  blockingMessage: v.nullable(v.string()),
  deletedForever: v.object({
    projects: v.array(AccountDeletionProjectSchema),
    privateChatCount: v.number(),
    fileCount: v.number(),
    artifactCount: v.number(),
    videoCount: v.number(),
    videoAssetCount: v.number(),
    videoCommentCount: v.number(),
    videoJobCount: v.number(),
    publishedCopyCount: v.number(),
    commentCount: v.number(),
    showcaseCount: v.number(),
  }),
  staysWithYourTeam: v.object({
    projects: v.array(AccountDeletionProjectSchema),
    explanation: v.string(),
  }),
});

export type AccountDeletionPreview = v.InferOutput<typeof AccountDeletionPreviewSchema>;

export type AccountDeletionStatus = "not_started" | "in_progress" | "complete";

export interface AccountDeletionFailure {
  code: string;
  message: string;
  freshPreview?: AccountDeletionPreview;
}

export async function createAccountDeletionPreviewApi(): Promise<AccountDeletionPreview> {
  return request<AccountDeletionPreview>("/auth/account-deletion/preview", { method: "POST", body: {}, retry: false });
}

export async function confirmAccountDeletionApi(
  previewId: string,
  password: string,
): Promise<{ status: "in_progress" }> {
  return request<{ status: "in_progress" }>("/auth/account-deletion/confirm", {
    method: "POST",
    body: { previewId, password },
    retry: false,
  });
}

export async function getAccountDeletionStatusApi(): Promise<{ status: AccountDeletionStatus; retrying?: boolean }> {
  return request<{ status: AccountDeletionStatus; retrying?: boolean }>("/auth/account-deletion/status", {
    method: "POST",
    body: {},
    retry: false,
  });
}

export function accountDeletionFailure(error: unknown): AccountDeletionFailure | null {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== "object") return null;
  const body = error.body as Record<string, unknown>;
  if (typeof body.error !== "string" || typeof body.message !== "string") return null;
  const fresh = v.safeParse(AccountDeletionPreviewSchema, snakeToCamel(body.fresh_preview));
  return {
    code: body.error,
    message: body.message,
    ...(fresh.success ? { freshPreview: fresh.output } : {}),
  };
}

/**
 * The sign-up and sign-in body field naming the invitation the person came from.
 * Mirrors `INVITE_TOKEN_FIELD` in `worker-engine/src/api/routes/auth.ts`.
 */
export const INVITE_TOKEN_FIELD = "invite_token";

/**
 * The verify link's parameter (and the verify request's body field) naming the invitation
 * the person signed up from. Mirrors `VERIFY_INVITE_PARAM` in `worker-engine/src/api/routes/auth.ts`.
 */
export const VERIFY_INVITE_PARAM = "invite";

export interface LoginOptions {
  /** The invitation being signed in from; a re-sent verify link for an unverified account keeps it. */
  inviteToken?: string;
}

export async function loginApi(email: string, password: string, options?: LoginOptions): Promise<LoginResponse> {
  return request<LoginResponse>("/auth/login", {
    method: "POST",
    body: { email, password, ...(options?.inviteToken ? { [INVITE_TOKEN_FIELD]: options.inviteToken } : {}) },
  });
}

export interface RegisterOptions {
  phone?: string;
  /** The invitation the person signs up from; accepted once they verify the address it was sent to. */
  inviteToken?: string;
}

export async function registerApi(
  name: string,
  email: string,
  password: string,
  options?: RegisterOptions,
): Promise<RegisterResponse> {
  // The account's ad conversions read the ad click cookies the landing may still be saving.
  await settleAdClickSave();
  return request<RegisterResponse>("/auth/register", {
    method: "POST",
    body: {
      name,
      email,
      password,
      ...(options?.phone ? { phone: options.phone } : {}),
      ...(options?.inviteToken ? { [INVITE_TOKEN_FIELD]: options.inviteToken } : {}),
    },
  });
}

export type InternalAdmissionMode = "public" | "invite-only";

export interface InternalAdmissionConfig {
  admissionMode: InternalAdmissionMode;
  directProviders: Array<"google" | "linkedin" | "facebook">;
}

export async function getAdmissionModeApi(): Promise<InternalAdmissionMode> {
  const response = await getAdmissionConfigApi();
  return response.admissionMode;
}

export function getAdmissionConfigApi(): Promise<InternalAdmissionConfig> {
  return request<InternalAdmissionConfig>("/auth/admission");
}

/** Read fresh on every first-run screen: `true` only while a new Studio has no account yet. */
export async function getInstallRequiredApi(): Promise<boolean> {
  const response = await request<{ installRequired?: boolean }>("/auth/admission", { retry: false });
  return response.installRequired === true;
}

/**
 * Claims a new Studio with its one-time setup code and signs the owner in. The setup link sends the
 * code alone (no form): the owner starts as "Owner" and adds a sign-in email later in Settings.
 */
export async function installApi(input: {
  setupCode: string;
  name?: string;
  email?: string;
  password?: string;
}): Promise<LoginResponse> {
  return request<LoginResponse>("/auth/install", { method: "POST", body: input, retry: false });
}

/** Signs in with the one-time code `./awesomic open` prints (`/install#signin=…`). */
export async function signinCodeApi(code: string): Promise<LoginResponse> {
  return request<LoginResponse>("/auth/signin-code", { method: "POST", body: { code }, retry: false });
}

/** Gives the setup-link owner a real sign-in email and password (only while they have none). */
export async function addSignInCredentialsApi(input: {
  email: string;
  password: string;
}): Promise<{ email: string; emailPlaceholder: boolean }> {
  return request("/auth/me/credentials", { method: "POST", body: input, retry: false });
}

export async function registerFromInviteApi(
  token: string,
  input: { name: string; email: string; password: string },
): Promise<{ user: AuthUser; teamId: string; teamName: string }> {
  await settleAdClickSave();
  return request(`/invites/${encodeURIComponent(token)}/register`, {
    method: "POST",
    body: input,
  });
}

export type VerifyEmailResponse = { token: string; user: AuthUser } | { message: string };

export async function verifyEmailApi(token: string, invite: string | null = null): Promise<VerifyEmailResponse> {
  return request<VerifyEmailResponse>("/auth/verify-email", {
    method: "POST",
    body: invite ? { token, [VERIFY_INVITE_PARAM]: invite } : { token },
  });
}

export async function requestPasswordResetApi(email: string): Promise<PasswordResetRequestResponse> {
  return request<PasswordResetRequestResponse>("/auth/password-reset/request", {
    method: "POST",
    body: { email },
  });
}

/**
 * A reset answers `{ message }`. A link that finished verifying a claimed account's access also
 * signs its owner in, so it answers with the session too.
 */
export type ConfirmPasswordResetResponse = { message: string } | { message: string; token: string; user: AuthUser };

export async function confirmPasswordResetApi(token: string, password: string): Promise<ConfirmPasswordResetResponse> {
  return request<ConfirmPasswordResetResponse>("/auth/password-reset/confirm", {
    method: "POST",
    body: { token, password },
  });
}

/**
 * `linkSent`: whether a set-password link that still works is out to the mailbox; null when the email
 * has no pending claim. False after an email that failed to send, so the page never claims one went out.
 */
interface VerifyAccessStatus {
  verifyAccess: boolean;
  linkSent: boolean | null;
}

/** Whether this email must verify its access before it can sign in. False for any unknown email. */
export async function verifyAccessStatusApi(email: string): Promise<VerifyAccessStatus> {
  return request<VerifyAccessStatus>("/auth/verify-access/status", { method: "POST", body: { email } });
}

/** Mail a fresh set-password link. The same answer whether or not the email has an account. */
export async function resendVerifyAccessApi(email: string): Promise<{ message: string }> {
  return request<{ message: string }>("/auth/verify-access/resend", { method: "POST", body: { email } });
}

/**
 * Ends one session. `sessionToken` names it: the server deletes that row and
 * clears the browser's cookie. A caller names its own session so that a
 * sign-out ends the session that tab is acting as, never the session another
 * tab has put in shared storage meanwhile.
 *
 * `null` is the tab that holds no session of its own — the browser's cookie
 * answers, and no bearer goes out at all. Naming nothing would let the
 * transport answer as the session shared storage carries, which is the other
 * tab's session to end.
 *
 * `singleAttempt` is for the impersonation exit. The server falls back to the
 * browser's session cookie for a bearer it no longer knows, and by a retry
 * that cookie may belong to the session another tab has put in place. The
 * ordinary sign-out keeps the transport's retry: it names its own session, so
 * a retry re-ends the same row, and a transient failure there must not leave a
 * live session behind a signed-out screen.
 */
const LogoutResponseSchema = v.object({ marketplaceSignOutUrl: v.optional(v.string()) });

/**
 * Ends the session. For a Marketplace-linked customer the server also names the web app's sign-out: its
 * session would sign them straight back in from the website's "Log In". Returned only when it is a web
 * address, so a malformed one can never become a navigation; null otherwise.
 */
export async function logoutApi(
  sessionToken: string | null,
  options?: { singleAttempt?: boolean; returnTo?: string },
): Promise<string | null> {
  const path = options?.returnTo
    ? `/auth/logout?${new URLSearchParams({ return_to: options.returnTo })}`
    : "/auth/logout";
  const body = await request<v.InferOutput<typeof LogoutResponseSchema>>(path, {
    method: "POST",
    schema: LogoutResponseSchema,
    ...(sessionToken ? { headers: { Authorization: `Bearer ${sessionToken}` } } : { skipSharedAuth: true as const }),
    ...(options?.singleAttempt ? { retry: false as const } : {}),
  });
  return webAddressOrNull(body.marketplaceSignOutUrl);
}

function webAddressOrNull(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** The admin acting as the signed-in user, when the session is an impersonation. */
export interface Impersonator {
  id: string;
  email: string;
  name: string;
}

const ImpersonationSchema = v.object({ by: v.object({ id: v.string(), email: v.string(), name: v.string() }) });

/**
 * The `impersonation` field of `GET /auth/me`. Anything that is not a well-formed
 * `{ by: { id, email, name } }` — `null`, or a response from a server that does
 * not send the field yet — reads as "not an impersonation".
 */
export function parseImpersonation(raw: unknown): Impersonator | null {
  const parsed = v.safeParse(ImpersonationSchema, raw);
  return parsed.success ? parsed.output.by : null;
}

export interface MeResponse {
  user: AuthUser;
  impersonation: Impersonator | null;
}

export async function getMeApi(options?: Pick<RequestOptions, "retry" | "timeout">): Promise<MeResponse> {
  const res = await request<{ user: AuthUser; impersonation?: unknown }>("/auth/me", options);
  return { user: res.user, impersonation: parseImpersonation(res.impersonation) };
}

export interface UpdateMeInput {
  name?: string;
  /** `null` (or an empty string, which the worker trims to null) clears it. */
  jobTitle?: string | null;
  avatarUrl?: string | null;
  profilePublic?: boolean;
  agentModelToggles?: AgentModelToggles;
}

export async function updateMeApi(input: UpdateMeInput): Promise<{ user: AuthUser }> {
  return request<{ user: AuthUser }>("/auth/me", {
    method: "PATCH",
    body: input as unknown as Record<string, unknown>,
  });
}

/** Uploads the current user's avatar (server requires image/webp ≤ 1 MB; use resizeToSquareWebP). */
export async function uploadAvatarApi(blob: Blob): Promise<{ user: AuthUser }> {
  return request<{ user: AuthUser }>("/auth/me/avatar", {
    method: "POST",
    body: blob,
    // Server only accepts image/webp; pin the header even if the blob
    // somehow arrives without a type. retry: false — POST stream body is
    // not idempotent.
    headers: { "Content-Type": "image/webp" },
    retry: false,
  });
}

export async function deleteAvatarApi(): Promise<{ user: AuthUser }> {
  return request<{ user: AuthUser }>("/auth/me/avatar", { method: "DELETE" });
}
