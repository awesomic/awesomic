import * as v from "valibot";
import type { AuthUser } from "../api/auth";
import { ApiError } from "../api/client";
import { parseOnboardingState } from "../lib/onboarding/onboarding-state";
import { clearAllSomicStorage, PARKED_DRAFTS_PREFIX, parkedDraftsKey, STORAGE_KEYS } from "../lib/storage-keys";
import { rememberVerifyAccessEmail } from "../lib/verify-access";
import { resetLiveAuthenticatedState, restoreLiveAuthenticatedState } from "./authenticated-state-registry";
import { clearStoredImpersonation } from "./impersonation-session";
import { resetProtectedConversationSessionState, useTaskConversationStore } from "./task-conversation-store";

/**
 * What this browser remembers about the session it is signed in with.
 *
 * The auth store owns the session's *state*; this module owns what the browser
 * keeps of it: the shared bearer, the warm account copy, the unsent drafts and
 * their owner, and the one retirement that ends a session. The impersonation
 * lifecycle reads and writes the same things, so they live here instead of
 * inside the store — otherwise the store would own every transition of a
 * session it only stores.
 */

export type Principal = Pick<AuthUser, "id" | "teamId">;

/** The identity fields the access generation rotates with. */
export interface AccessIdentity {
  user: AuthUser | null;
  token: string | null;
  accessGeneration: number;
}

export function nextAccessGeneration(state: AccessIdentity, user: AuthUser | null, token: string | null): number {
  const samePrincipal = state.user?.id === user?.id && state.user?.teamId === user?.teamId;
  if (samePrincipal && state.token === token) return state.accessGeneration;
  useTaskConversationStore.getState().resetAll();
  resetProtectedConversationSessionState();
  return state.accessGeneration + 1;
}

/**
 * `/auth/me` answers 401 only when the session itself is gone: `withAuth`
 * rejects a missing, expired, or disabled session and `handleGetMe` a deleted
 * user, both as `UnauthorizedError`. Nothing else it can return — offline, a
 * timeout, a 5xx after the client's retries, an edge 403/429, a body that is
 * not the user payload — says anything about the session.
 *
 * Exported so a caller holding a failed action can ask the same question this
 * store asks, instead of re-reading `error.status` and drifting from it.
 */
export function isSessionRejected(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

/** Identity only: enough to tell whose warm state is on this device. */
const CachedPrincipalSchema = v.object({
  id: v.string(),
  teamId: v.nullable(v.string()),
});

const CachedAuthUserSchema = v.object({
  id: v.string(),
  email: v.string(),
  /** A setup-link owner with no real email yet: Settings → Models offers "Add a sign-in email". */
  emailPlaceholder: v.optional(v.boolean()),
  name: v.string(),
  role: v.picklist(["user", "admin"]),
  avatarUrl: v.nullable(v.string()),
  profilePublic: v.optional(v.boolean()),
  teamId: v.nullable(v.string()),
  teamName: v.nullable(v.string()),
  teamRole: v.nullable(v.picklist(["owner", "admin", "member"])),
  /** Whether this account holds a Marketplace seat, so it may send a talent task. */
  canSendTalentTasks: v.optional(v.boolean()),
  /** The team's custom logo, so an offline cold start keeps the team branding. */
  teamLogoUrl: v.optional(v.nullable(v.string())),
  featureFlags: v.optional(v.unknown()),
  agentModelToggles: v.optional(
    v.object({
      // Sparse on the wire (`users.agent_model_toggles` defaults to empty
      // maps): a missing provider means enabled.
      providers: v.object({
        claude: v.optional(v.boolean(), true),
        codex: v.optional(v.boolean(), true),
        opencode: v.optional(v.boolean(), true),
        cursor: v.optional(v.boolean(), true),
      }),
      models: v.record(v.string(), v.boolean()),
    }),
  ),
  onboarding: v.optional(v.unknown()),
});

export function readCachedUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.cachedUser);
    if (raw === null) return null;
    const cached = JSON.parse(raw) as unknown;
    const parsed = v.safeParse(CachedAuthUserSchema, cached);
    if (!parsed.success) {
      // Keep an entry that still names its account: `checkSession` compares it
      // with `/auth/me`, so a cache-shape change is never mistaken for a
      // different person and never wipes that person's tabs and drafts.
      if (!v.is(CachedPrincipalSchema, cached)) clearCachedUser();
      return null;
    }
    const {
      profilePublic,
      featureFlags,
      agentModelToggles,
      onboarding: rawOnboarding,
      canSendTalentTasks,
      teamLogoUrl,
      emailPlaceholder,
      ...user
    } = parsed.output;
    const onboarding = parseOnboardingState(rawOnboarding);
    return {
      ...user,
      ...(onboarding === undefined ? {} : { onboarding }),
      ...(profilePublic === undefined ? {} : { profilePublic }),
      ...(featureFlags === undefined ? {} : { featureFlags }),
      ...(agentModelToggles === undefined ? {} : { agentModelToggles }),
      ...(canSendTalentTasks === undefined ? {} : { canSendTalentTasks }),
      ...(teamLogoUrl === undefined ? {} : { teamLogoUrl }),
      ...(emailPlaceholder === undefined ? {} : { emailPlaceholder }),
    };
  } catch {
    clearCachedUser();
    return null;
  }
}

export function readCachedPrincipal(): Principal | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.cachedUser);
    if (raw === null) return null;
    const parsed = v.safeParse(CachedPrincipalSchema, JSON.parse(raw) as unknown);
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
}

export function cacheUser(user: AuthUser): void {
  try {
    localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify(user));
  } catch {
    /* ignore storage access errors */
  }
}

function clearCachedUser(): void {
  try {
    localStorage.removeItem(STORAGE_KEYS.cachedUser);
  } catch {
    /* ignore storage access errors */
  }
}

// Read at module load, so it must survive a runtime without usable storage
// (blocked site data, a non-DOM test process) like the other boot-time reads.
export function readStoredToken(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEYS.authToken);
  } catch {
    return null;
  }
}

/** Retire every warm user-data row before credentials can represent another principal. */
export function retireCachedAuthenticatedState(): void {
  // Reset live stores first: Zustand persistence may synchronously write their
  // empty snapshots. The storage wipe must be last so no outgoing-principal
  // value can be re-created between credential retirement and replacement.
  resetLiveAuthenticatedState();
  clearAllSomicStorage();
}

/**
 * Unsent work the product promises to hand back, and the only rows that survive
 * the wipe above when a session ends by expiry rather than by sign-out.
 *
 * `retireCachedAuthenticatedState` exists so the next account cannot inherit this
 * one's warm data, and that still holds: it runs in full. These two keys are put
 * back afterwards because the very next screen asks the same person to sign in
 * again, and dropping a half-written prompt on the way is the bug this path was
 * opened to fix.
 *
 * Surviving the expiry is only half of the round trip. Signing back in runs the same
 * wipe again, because a signed-out store cannot recognise the returning account,
 * so the drafts are also stamped with the id they belong to and restored only for
 * that id — see `handoffDraftsToIncomingAccount`.
 */
const DRAFTS_SURVIVING_EXPIRY = [STORAGE_KEYS.newTaskDraftText, STORAGE_KEYS.agentDraftText] as const;

function readDraftsSurvivingExpiry(): ReadonlyArray<readonly [string, string | null]> {
  return DRAFTS_SURVIVING_EXPIRY.map((key) => {
    try {
      return [key, localStorage.getItem(key)] as const;
    } catch {
      return [key, null] as const;
    }
  });
}

export function writeStorageItem(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable — the user signs in without their draft */
  }
}

function readStorageItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * Reads the drafts and the stamp *before* the wipe that will erase them, so the
 * caller can put them back afterwards. Reading after `retireCachedAuthenticatedState`
 * would find nothing left to restore.
 */
function captureDraftsForReturn(): {
  drafts: ReadonlyArray<readonly [string, string | null]>;
  owner: string | null;
} {
  return { drafts: readDraftsSurvivingExpiry(), owner: readExpiredSessionDraftOwner() };
}

/**
 * Parks the drafts of an account that is not signed in now, under its own id.
 *
 * The ordinary draft keys hold the drafts of the account that is signed in. When
 * the account behind the browser changes, those drafts belong to whoever wrote
 * them, not to whoever signs in next — so they wait under their owner's id until
 * that owner comes back. While they wait there, no other account can read them
 * or write over them: the ordinary keys are free for the account signing in now.
 */
function parkDraftsForOwner(ownerId: string, drafts: ReadonlyArray<readonly [string, string | null]>): void {
  const parked: Record<string, string> = {};
  for (const [key, value] of drafts) if (value !== null) parked[key] = value;
  if (Object.keys(parked).length === 0) return;
  writeStorageItem(parkedDraftsKey(ownerId), JSON.stringify(parked));
}

/**
 * Puts an account's parked drafts back into the ordinary keys, and stops parking
 * them. Only the keys the ordinary drafts do not already hold are filled: the
 * ordinary drafts are the ones written last.
 *
 * "Already hold" is read from the keys as they are now, not from the drafts
 * that were captured before the wipe: the wipe is what left them empty, and
 * that is exactly the room the parked drafts are meant to fill.
 */
function restoreParkedDraftsForOwner(ownerId: string, keys: readonly string[]): void {
  const raw = readStorageItem(parkedDraftsKey(ownerId));
  if (raw === null) return;
  let parked: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    parked = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  const restored: string[] = [];
  for (const key of keys) {
    if (readStorageItem(key) !== null) continue;
    const parkedValue = parked[key];
    if (typeof parkedValue !== "string") continue;
    writeStorageItem(key, parkedValue);
    restored.push(key);
  }
  if (restored.length === 0) return;
  // The drafts that came back are not parked any more; the ones that did not
  // fit keep waiting under their owner's id.
  const waiting = { ...parked };
  for (const key of restored) delete waiting[key];
  if (Object.keys(waiting).length === 0) {
    try {
      localStorage.removeItem(parkedDraftsKey(ownerId));
    } catch {
      /* ignore storage access errors */
    }
    return;
  }
  writeStorageItem(parkedDraftsKey(ownerId), JSON.stringify(waiting));
}

/**
 * Removes every account's parked drafts. Signing out is the one retirement that
 * must leave nothing behind: the person who asked to leave is not coming back to
 * find their prompt, and the next account must not find it either.
 */
export function clearParkedDrafts(): void {
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(PARKED_DRAFTS_PREFIX)) toRemove.push(key);
    }
    for (const key of toRemove) localStorage.removeItem(key);
  } catch {
    /* ignore storage access errors */
  }
}

/**
 * Hands the drafts to the account that is signing in, and parks the ones that
 * belong to somebody else.
 *
 * The ordinary draft keys hold one account's drafts — the one signed in. When the
 * account behind the browser changes, the drafts that are not the incoming
 * account's wait under their owner's id, and the incoming account's own parked
 * drafts come back. The stamp names whose drafts the ordinary keys hold, so the
 * second tab that adopts the same impersonation keeps the client's prompt on
 * screen instead of parking it.
 *
 * A draft nobody owns is dropped with the wipe: an unknown owner is not an
 * account that can be given the draft, and no account may inherit it.
 */
export function handoffDraftsToIncomingAccount(outgoingId: string | null, incomingId: string | null): void {
  const captured = captureDraftsForReturn();
  retireCachedAuthenticatedState();
  // The owner of the ordinary drafts is the account that wrote them: the stamp
  // names them, and the account leaving this tab is the one that held them.
  const owner = captured.owner ?? (outgoingId ? outgoingId : null);
  if (owner !== null) {
    if (owner === incomingId) {
      // The drafts are the incoming account's own, and they are the ones written
      // last: they stay where they are.
      for (const [key, value] of captured.drafts) {
        if (value !== null) writeStorageItem(key, value);
      }
    } else {
      // They belong to an account that is not signing in: they wait under its id.
      parkDraftsForOwner(owner, captured.drafts);
    }
  }
  // A draft nobody owns is dropped with the wipe: no account inherits it.
  if (incomingId === null) {
    clearExpiredSessionDraftOwner();
    return;
  }
  restoreParkedDraftsForOwner(
    incomingId,
    captured.drafts.map(([key]) => key),
  );
  writeStorageItem(STORAGE_KEYS.expiredSessionDraftOwner, incomingId);
  // The drafts are in their new place now; the copies a store keeps in memory
  // are read again, so no store still holds the drafts of the account that
  // just left.
  restoreLiveAuthenticatedState();
}

/**
 * The wipe that runs when the account behind this browser changes, drafts
 * included.
 *
 * Both re-authentication paths arrive here: `login` for a password, and
 * `checkSession` for a social or Marketplace sign-in that comes back through a
 * redirect and lands on the app. They used to call the wipe separately, which is
 * how the prompt survived one and was lost on the other — so the capture and the
 * handoff live here rather than at each call site.
 */
export function retireForPrincipalChange(principal: Principal, outgoingId: string | null): void {
  handoffDraftsToIncomingAccount(outgoingId, principal.id);
}

function readExpiredSessionDraftOwner(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEYS.expiredSessionDraftOwner);
  } catch {
    return null;
  }
}

export function clearExpiredSessionDraftOwner(): void {
  try {
    localStorage.removeItem(STORAGE_KEYS.expiredSessionDraftOwner);
  } catch {
    /* ignore storage access errors */
  }
}

/**
 * Whether the draft on screen belongs to the account that is signed in now.
 *
 * The drafts carry the id of the account they belong to, and that stamp is
 * honoured wherever the account changes: the drafts wait under their owner's id
 * until that owner comes back, and the ordinary keys are free for whoever signs
 * in now (`handoffDraftsToIncomingAccount`). The stamp is honoured here too,
 * because the account does not always change — the admin who returns from an
 * impersonation keeps their own session, and the client's draft must not land
 * in their composer.
 *
 * No stamp means the draft belongs to whoever is signed in. An unknown account
 * is not the owner of a stamped draft: the reader does not get it.
 */
export function storedDraftBelongsTo(userId: string | null | undefined): boolean {
  const owner = readExpiredSessionDraftOwner();
  if (owner === null) return true;
  return typeof userId === "string" && owner === userId;
}

/**
 * The one retirement every 401 ends in, so an in-app 401 and the boot or
 * focus-time `/auth/me` check leave the browser in the same state. Redirecting is
 * the caller's business and stays out of here: the transport handler sends the
 * user to sign-in with a `return_to`, while `checkSession` lets the shell decide.
 *
 * `ownerId` may be empty — landing on the sign-in page boots `checkSession`, which
 * 401s again with no account left to name. That second pass must not overwrite
 * the stamp the first one wrote, so the owner is only recorded when it knows who
 * it is and nobody has claimed the drafts yet.
 *
 * `endedEmail` is the address of the account whose session just ended, when it is the user's own
 * (never an impersonated one). It is kept for `/login`, which asks whether that account was claimed
 * by a Marketplace sync and, if so, sends its owner to "Verify your access" instead of sign-in.
 */
export function retireSessionAfterExpiry(ownerId: string, endedEmail?: string | null): void {
  handoffDraftsToIncomingAccount(ownerId || null, null);
  clearCachedUser();
  clearStoredImpersonation();
  rememberVerifyAccessEmail(endedEmail);
}
