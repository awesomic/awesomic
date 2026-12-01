import { create } from "zustand";
import { type ImpersonateUserResponse, impersonateUser as impersonateUserApi } from "../api/admin-users";
import type { AccountDeletionFailure, AuthUser, Impersonator } from "../api/auth";
import {
  accountDeletionFailure,
  confirmAccountDeletionApi,
  getAccountDeletionStatusApi,
  getMeApi,
  type LoginOptions,
  type LoginResponse,
  loginApi,
  logoutApi,
  type RegisterOptions,
  registerApi,
} from "../api/auth";
import { ApiError, setUnauthorizedHandler } from "../api/client";
import { syncMemoryRefreshTimezone } from "../api/memory";
import { clearUnsentHumanMessages } from "../lib/human-unsent-messages";
import {
  clearMarketplaceSignedOut,
  clearMarketplaceSilentSignInAttempt,
  isShellWithoutMarketplaceSession,
  markMarketplaceSignedOut,
} from "../lib/marketplace-silent-sign-in";
import {
  cleanupNativePush,
  cleanupNativePushBeforeLogout,
  enableNativePushIdentity,
  nativeMessaging,
  reconcileNativePushTokenForExplicitEnable,
  retireNativePushIdentity,
  runNativePushEnableAttempt,
} from "../lib/native-push";
import { persistedNativePushOptIn } from "../lib/native-push-consent";
import { LOGIN_PATH, STUDIO_HOME_PATH } from "../lib/new-task-draft";
import { cleanupPushBeforeLogout, subscribeToPush, unsubscribeFromPush } from "../lib/push-subscription";
import { isNativeShell } from "../lib/runtime-platform";
import { isSameOriginPath } from "../lib/same-origin-path";
import { setClientSentryUser } from "../lib/sentry";
import { clearSignedOutStarts } from "../lib/signed-out-start";
import { clearAllStudioStorageAfterAccountDeletion, STORAGE_KEYS } from "../lib/storage-keys";
import { setVideoStudioEnabledFromServer } from "../lib/video-studio-availability";
import {
  cacheUser,
  clearExpiredSessionDraftOwner,
  clearParkedDrafts,
  handoffDraftsToIncomingAccount,
  isSessionRejected,
  nextAccessGeneration,
  type Principal,
  readCachedPrincipal,
  readCachedUser,
  readStoredToken,
  retireCachedAuthenticatedState,
  retireForPrincipalChange,
  retireSessionAfterExpiry,
  writeStorageItem,
} from "./auth-session-state";
import { resetLiveAuthenticatedState } from "./authenticated-state-registry";
import { createImpersonationLifecycle } from "./impersonation-lifecycle";
import {
  clearStoredImpersonation,
  readStoredAdminToken,
  readStoredImpersonator,
  reconcileStoredImpersonation,
  storeImpersonator,
} from "./impersonation-session";
import { pushPreferenceForUser, useUserPreferencesStore } from "./user-preferences-store";

/**
 * What `checkSession` is allowed to adopt.
 *
 * `onlyIfImpersonation` is for the tab that was already open when another tab
 * started an impersonation: the shared session is the client's now, so that
 * tab's requests already run as the client while its screen still shows the
 * admin. Adopting that session is what puts the banner and the exit in front
 * of it. An ordinary account switch under a working tab stays out of it —
 * `shouldAdoptSessionFromOtherTab` keeps that a separate decision.
 */
/**
 * `/auth/me` answers 401 only when the session itself is gone. Re-exported here
 * for the callers that already import it from the store; the predicate itself
 * lives with the session state it reads.
 */
export { isSessionRejected } from "./auth-session-state";

export interface CheckSessionOptions {
  onlyIfImpersonation?: boolean;
}

interface AuthState {
  user: AuthUser | null;
  token: string | null;
  isLoading: boolean;
  error: string | null;
  /**
   * Whether the server says this session is an impersonation (`GET /auth/me`),
   * and by whom — in every tab, not only the one that started it. Never seeded
   * from this tab's stored way back: a token left there is only trusted after
   * the server confirms the session it belongs to.
   */
  isImpersonating: boolean;
  impersonator: Impersonator | null;
  /**
   * Why the last impersonation exit failed, kept apart from `error`: the exit
   * error belongs to the banner and the exit button, and `error` is cleared by
   * the next successful session check — which would hide the failure that is
   * still true, the impersonated session still being live. Only the banner
   * reads it, and only while the impersonation is on; the next impersonation
   * clears it.
   */
  impersonationError: string | null;
  /** Rotates whenever the authenticated user/token/team access identity changes. */
  accessGeneration: number;

  login: (email: string, password: string, options?: LoginOptions) => Promise<void>;
  /**
   * Signs this browser in with a session the server just issued — the shared tail
   * of a password sign-in and a QR sign-in, so both retire another account's warm
   * state, persist the token, and rotate the access generation identically.
   */
  adoptLoginResponse: (res: LoginResponse) => Promise<void>;
  register: (
    name: string,
    email: string,
    password: string,
    options?: RegisterOptions,
  ) => Promise<{ autoLoggedIn: boolean }>;
  /**
   * Signs out and hard-redirects to sign-in. `returnTo` is where the next sign-in lands, kept only when it is a
   * same-origin path; anything else signs in to the usual home.
   */
  logout: (returnTo?: string) => Promise<void>;
  deleteAccount: (
    previewId: string,
    password: string,
  ) => Promise<{ accepted: true } | { accepted: false; failure: AccountDeletionFailure }>;
  checkSession: (options?: CheckSessionOptions) => Promise<void>;
  revalidateSession: () => Promise<void>;
  adoptVerifiedSession: (user: AuthUser, token: string) => void;
  /** `issued`: a session already issued for `userId` (the gated sign-in action's answer); else the legacy route issues one. */
  impersonateAs: (userId: string, issued?: ImpersonateUserResponse) => Promise<void>;
  stopImpersonating: () => Promise<void>;
  clearError: () => void;
  setUser: (user: AuthUser) => void;
}

const TEAM_ALLOWLIST_KEYS = ["teamAllowedAgentModels", "teamAllowedImageModels", "teamAllowedVideoModels"] as const;

/**
 * Carry the team allowlists over a user payload that did not send them.
 *
 * PATCH /auth/me and the avatar routes return the user without these fields,
 * and absent means "this response did not carry it", never "no restriction"
 * (`AuthUser.teamAllowedAgentModels`). Replacing the user wholesale would
 * offer a team-blocked provider again until the next /auth/me. Only for the
 * same person on the same team: anywhere else the old list is not theirs.
 */
function withUnsentTeamAllowlists(previous: AuthUser | null, incoming: AuthUser): AuthUser {
  if (!previous || previous.id !== incoming.id || previous.teamId !== incoming.teamId) return incoming;
  const carried: Partial<AuthUser> = {};
  for (const key of TEAM_ALLOWLIST_KEYS) {
    if (incoming[key] === undefined && previous[key] !== undefined) carried[key] = previous[key];
  }
  // The team logo rides the same absent-vs-null contract: an avatar or name
  // change must not flash the shell back to default branding.
  if (incoming.teamLogoUrl === undefined && previous.teamLogoUrl !== undefined) {
    carried.teamLogoUrl = previous.teamLogoUrl;
  }
  // The Video Studio switch rides the same contract: a profile save must not hide it until the next /auth/me.
  if (incoming.videoStudioEnabled === undefined && previous.videoStudioEnabled !== undefined) {
    carried.videoStudioEnabled = previous.videoStudioEnabled;
  }
  // The feature flags too: a profile save must not hide Chats until the next /auth/me.
  if (incoming.featureFlags === undefined && previous.featureFlags !== undefined) {
    carried.featureFlags = previous.featureFlags;
  }
  return { ...incoming, ...carried };
}

function isSamePrincipal(current: Principal | null, next: Principal): boolean {
  return current?.id === next.id && current.teamId === next.teamId;
}

/** The account the warm local state belongs to, even when the cached user no longer parses in full. */
function warmPrincipal(current: AuthUser | null): Principal | null {
  return current ?? readCachedPrincipal();
}

/**
 * Where a lost session should send the user: the page they were on, with its
 * query and hash so a filtered board or an open chat survives the round trip.
 * Auth pages are refused as a destination — returning to `/login` would bounce
 * between sign-in and itself.
 */
function expiredSessionReturnTo(): string {
  const { pathname, search, hash } = window.location;
  if (pathname === "/login" || pathname === "/signup" || pathname.startsWith("/invite/")) return STUDIO_HOME_PATH;
  return `${pathname}${search}${hash}`;
}

async function initializeAuthenticatedBrowserTimezone(token: string): Promise<void> {
  localStorage.setItem(STORAGE_KEYS.authToken, token);
  await syncAuthenticatedBrowserTimezoneBestEffort();
}

async function syncAuthenticatedBrowserTimezoneBestEffort(): Promise<void> {
  try {
    await syncMemoryRefreshTimezone();
  } catch (error) {
    console.warn("[auth] Memory refresh timezone sync failed; retrying later", error);
  }
}

const initialToken = readStoredToken();
const initialUser = initialToken ? readCachedUser() : null;

export const useAuthStore = create<AuthState>()((set, get) => ({
  user: initialUser,
  token: initialToken,
  isLoading: true,
  error: null,
  isImpersonating: false,
  impersonator: null,
  impersonationError: null,
  accessGeneration: 0,

  login: async (email, password, options) => {
    set({ isLoading: true, error: null });
    let res: LoginResponse;
    try {
      res = await loginApi(email, password, options);
    } catch (err) {
      set({ error: err instanceof Error ? err.message : "Login failed", isLoading: false });
      throw err;
    }
    await get().adoptLoginResponse(res);
  },

  adoptLoginResponse: async (res) => {
    try {
      clearMarketplaceSignedOut();
      if (!isSamePrincipal(warmPrincipal(get().user), res.user)) {
        retireForPrincipalChange(res.user, warmPrincipal(get().user)?.id ?? null);
      }
      await initializeAuthenticatedBrowserTimezone(res.token);
      cacheUser(res.user);
      set((state) => ({
        user: res.user,
        token: res.token,
        isLoading: false,
        error: null,
        impersonationError: null,
        accessGeneration: nextAccessGeneration(state, res.user, res.token),
      }));
    } catch (err) {
      // The session was issued but could not be kept: end it here rather than half-signed-in.
      set((state) => ({
        error: err instanceof Error ? err.message : "Login failed",
        isLoading: false,
        user: null,
        token: null,
        accessGeneration: nextAccessGeneration(state, null, null),
      }));
      throw err;
    }
  },

  register: async (name, email, password, options) => {
    set({ isLoading: true, error: null });
    let sessionIssued = false;
    try {
      const res = await registerApi(name, email, password, options);
      if ("token" in res) {
        sessionIssued = true;
        if (!isSamePrincipal(get().user, res.user)) retireCachedAuthenticatedState();
        await initializeAuthenticatedBrowserTimezone(res.token);
        cacheUser(res.user);
        set((state) => ({
          user: res.user,
          token: res.token,
          isLoading: false,
          accessGeneration: nextAccessGeneration(state, res.user, res.token),
        }));
        return { autoLoggedIn: true };
      }
      set({ isLoading: false });
      return { autoLoggedIn: false };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Registration failed";
      set((state) => ({
        error: message,
        isLoading: false,
        ...(sessionIssued
          ? {
              user: null,
              token: null,
              accessGeneration: nextAccessGeneration(state, null, null),
            }
          : {}),
      }));
      throw err;
    }
  },

  logout: async (returnTo) => {
    // Best effort by contract: remove the current user's server binding before
    // browser unsubscribe and before the auth session is invalidated.
    // The session is named in the bearer: this tab ends the session it is
    // acting as, never the session another tab has put in shared storage
    // meanwhile.
    const ownToken = get().token;
    // A tab that holds no session of its own ends the browser's cookie session,
    // never the one shared storage carries: that one belongs to another tab.
    // Set when the server names the Marketplace's own sign-out (a Marketplace-linked customer).
    let marketplaceSignOutUrl: string | null = null;
    const endOwnSession = async () => {
      const options = returnTo && isSameOriginPath(returnTo) ? { returnTo } : null;
      marketplaceSignOutUrl = options ? await logoutApi(ownToken, options) : await logoutApi(ownToken);
    };
    try {
      if (isNativeShell()) {
        const currentUser = get().user;
        const accessGeneration = get().accessGeneration;
        if (currentUser) {
          const optedIn = persistedNativePushOptIn(currentUser.id);
          await cleanupNativePushBeforeLogout(
            () => cleanupNativePush({ userId: currentUser.id, accessGeneration }, optedIn),
            endOwnSession,
          );
        } else {
          await endOwnSession();
        }
      } else {
        await cleanupPushBeforeLogout(unsubscribeFromPush, endOwnSession);
      }
    } catch {
      // silently ignore logout errors
    }
    clearStoredImpersonation();
    // Clear every Awesomic Studio-owned key from both storages so the next account
    // doesn't inherit the previous user's data.
    retireCachedAuthenticatedState();
    // Signing out is the one expiry that must not leave drafts armed for a later
    // sign-in: the person who asked to leave is not coming back to find their
    // prompt, and the next account must not find it either.
    clearExpiredSessionDraftOwner();
    clearParkedDrafts();
    // Unsent Talent chat messages hold the customer's files: none stay for the next person.
    // Bounded inside, so a browser store that never answers cannot hold up the sign-out.
    await clearUnsentHumanMessages();
    // The stashes of a visitor who started signed out wait for that visitor, not for the next account.
    clearSignedOutStarts();
    // After the wipe, so it survives: the next visit must not sign the user straight
    // back in through their Marketplace session.
    markMarketplaceSignedOut();
    set((state) => ({
      user: null,
      token: null,
      isImpersonating: false,
      impersonator: null,
      impersonationError: null,
      accessGeneration: nextAccessGeneration(state, null, null),
    }));
    // Hard redirect to drop any remaining in-memory zustand state
    // (task list, pipeline steps, preview, comments, etc.). A plain sign-out of a migrated customer in the
    // browser goes through the web app's sign-out instead: its session would sign them straight back in as
    // this account from the website's "Log In". The server includes a same-origin return target for account
    // switching too, so both browser flows clear the Marketplace session. The app shells never hold it.
    if (marketplaceSignOutUrl && !isShellWithoutMarketplaceSession()) {
      window.location.replace(marketplaceSignOutUrl);
      return;
    }
    window.location.replace(
      returnTo && isSameOriginPath(returnTo)
        ? `${LOGIN_PATH}?${new URLSearchParams({ return_to: returnTo })}`
        : LOGIN_PATH,
    );
  },

  deleteAccount: async (previewId, password) => {
    const user = get().user;
    if (!user || get().isImpersonating) throw new Error("Account deletion is unavailable in this session.");
    const identity = { userId: user.id, accessGeneration: get().accessGeneration };
    const preference = pushPreferenceForUser(useUserPreferencesStore.getState().pushPreferencesByUserId, user.id);
    const plugin = isNativeShell() ? nativeMessaging() : null;
    const isCurrentIdentity = () => {
      const current = get();
      return current.user?.id === identity.userId && current.accessGeneration === identity.accessGeneration;
    };
    const restoreNotifications = async (): Promise<void> => {
      if (!preference.optedIn) return;
      if (!isCurrentIdentity()) throw new Error("The signed-in account changed while notifications were restoring.");
      if (plugin) {
        await runNativePushEnableAttempt(identity, async () => {
          // An earlier retirement may have failed before the authoritative
          // server DELETE. Finish it before reopening and rebinding this device.
          await retireNativePushIdentity(identity, plugin);
          await plugin.grantConsent();
          const permission = await plugin.checkPermissions();
          if (permission.receive !== "granted") throw new Error("Notification permission is no longer granted.");
          await plugin.optIn();
          await enableNativePushIdentity(identity);
          const controller = new AbortController();
          const restored = await reconcileNativePushTokenForExplicitEnable(
            identity,
            plugin,
            preference.hidePreview,
            isCurrentIdentity,
            controller.signal,
          );
          if (!restored) throw new Error("The notification token could not be restored.");
        });
        return;
      }
      await subscribeToPush(preference.hidePreview);
      if (!isCurrentIdentity()) throw new Error("The signed-in account changed while notifications were restoring.");
    };

    // Confirmation is authoritative for deletion admission. Push retirement
    // is attempted first, but a partial failure must not prevent confirmation;
    // a classified rejection below restores the current device instead.
    await (plugin
      ? retireNativePushIdentity(identity, plugin, { preserveClientOnServerFailure: true })
      : unsubscribeFromPush({ preserveClientOnServerFailure: true })
    ).catch(() => {});

    let accepted = false;
    try {
      await confirmAccountDeletionApi(previewId, password);
      accepted = true;
    } catch (error) {
      const failure =
        error instanceof ApiError && error.kind === "http" && error.status >= 400 && error.status < 500
          ? accountDeletionFailure(error)
          : null;
      if (!failure) {
        const status = await getAccountDeletionStatusApi().catch(() => null);
        // `not_started` is also ambiguous: confirmation can be accepted without
        // the preview receipt cookie that makes status observable on this device.
        accepted =
          status?.status === "in_progress" || status?.status === "complete" || status?.status === "not_started";
        if (!status) accepted = true;
      }
      if (accepted) {
        // A lost confirmation response was recovered with the preview-issued receipt.
      } else {
        try {
          await restoreNotifications();
        } catch {
          return {
            accepted: false,
            failure: {
              code: "notification_restore_failed",
              message:
                "Deletion did not start, but notifications could not be restored. Re-enable notifications and try again.",
            },
          };
        }
        if (failure) return { accepted: false, failure };
        throw error;
      }
    }

    clearStoredImpersonation();
    useUserPreferencesStore.getState().clearPushSubscriptionRuntime();
    clearAllStudioStorageAfterAccountDeletion();
    await clearUnsentHumanMessages();
    markMarketplaceSignedOut();
    set((state) => ({
      user: null,
      token: null,
      isImpersonating: false,
      impersonator: null,
      impersonationError: null,
      accessGeneration: nextAccessGeneration(state, null, null),
    }));
    window.location.replace("/account-deletion/status");
    return { accepted: true };
  },

  checkSession: async (options?: CheckSessionOptions) => {
    const token = localStorage.getItem(STORAGE_KEYS.authToken);
    // The token lives in storage every tab shares. If another tab signed out or
    // switched accounts while this check was in flight, its answer describes a
    // token that is gone: applying it would sign this tab back into a session
    // the user just left, and a rejection of it says nothing about the new one.
    const tokenReplaced = () => localStorage.getItem(STORAGE_KEYS.authToken) !== token;
    // The impersonation-only probe runs under a mounted app. Raising
    // `isLoading` there would swap the whole shell for a spinner and unmount
    // what the user is doing, so only the boot check raises it.
    const raisesLoading = !options?.onlyIfImpersonation;
    try {
      if (raisesLoading) set({ isLoading: true });
      const res = await getMeApi();
      if (tokenReplaced()) {
        if (raisesLoading) set({ isLoading: false });
        return;
      }
      const impersonator = res.impersonation ?? null;
      if (options?.onlyIfImpersonation && !impersonator) {
        // Not an impersonation. An ordinary account switch under a working tab
        // is a different decision — it retires that tab's warm data — and stays
        // out of this path, the way `shouldAdoptSessionFromOtherTab` decides.
        return;
      }
      reconcileStoredImpersonation(impersonator);
      if (!isSamePrincipal(warmPrincipal(get().user), res.user)) {
        // A social or Marketplace sign-in comes back through a redirect and lands
        // here rather than through `login`, so this is the same re-authentication
        // the drafts were promised for — one helper, or the prompt survives a
        // password sign-in and is lost on the social one.
        retireForPrincipalChange(res.user, warmPrincipal(get().user)?.id ?? null);
        if (token) localStorage.setItem(STORAGE_KEYS.authToken, token);
        // The account behind this tab changed, so the failure that belonged to
        // the previous one is not this account's to show.
        set({ impersonationError: null });
        if (impersonator) {
          // The wipe handed the drafts back and spent the stamp that said whose
          // they are. Another tab can adopt the same impersonation and wipe
          // again, so the stamp has to say it again: from here the drafts on
          // screen belong to the impersonated client, not to the admin whose
          // session this tab just replaced.
          writeStorageItem(STORAGE_KEYS.expiredSessionDraftOwner, res.user.id);
        }
      }
      if (!impersonator) await syncAuthenticatedBrowserTimezoneBestEffort();
      if (tokenReplaced()) {
        if (raisesLoading) set({ isLoading: false });
        return;
      }
      // A live session means the user signed in again since any sign-out here.
      clearMarketplaceSignedOut();
      clearMarketplaceSilentSignInAttempt();
      cacheUser(res.user);
      set((state) => ({
        user: res.user,
        token,
        ...(raisesLoading ? { isLoading: false } : {}),
        // A live session settles whatever sign-in failed earlier: an "Email not
        // verified" from before the link was opened must not outlive it.
        error: null,
        isImpersonating: impersonator !== null,
        impersonator,
        // The exit failure belongs to the impersonation that produced it: with
        // no impersonation running, or a different one running, there is no
        // banner here that may show it.
        impersonationError:
          impersonator && impersonator.id === state.impersonator?.id ? state.impersonationError : null,
        accessGeneration: nextAccessGeneration(state, res.user, token),
      }));
    } catch (error) {
      if (!isSessionRejected(error)) {
        // Keep the cached account, token, and every warm store: the app keeps
        // working from them and the next start revalidates the session.
        console.warn("[auth] Session check failed; keeping the cached session", error);
        if (raisesLoading) set({ isLoading: false });
        return;
      }
      if (tokenReplaced()) {
        if (raisesLoading) set({ isLoading: false });
        return;
      }
      if (await impersonationLifecycle.settleEndedImpersonation()) return;
      // A reload of the tab that started an impersonation, after it ended: the
      // server never confirmed whose session this token was, so the stored admin
      // token is dropped rather than used, and the admin signs in again.
      if (readStoredImpersonator()) {
        impersonationLifecycle.leaveEndedImpersonation();
        return;
      }
      retireSessionAfterExpiry(warmPrincipal(get().user)?.id ?? "", get().isImpersonating ? null : get().user?.email);
      set((state) => ({
        user: null,
        token: null,
        isLoading: false,
        isImpersonating: false,
        impersonator: null,
        impersonationError: null,
        accessGeneration: nextAccessGeneration(state, null, null),
      }));
    }
  },

  /**
   * Ask the server whether the session is still there, without disturbing what
   * is on screen (apart from the impersonation banner, kept current below).
   *
   * `checkSession` is the boot check, so raising `isLoading` while it runs costs
   * nothing: there is no app yet to unmount. Calling it as a background probe is
   * not free — `StudioRootShell` renders a spinner instead of `<Outlet/>` while
   * `isLoading` is set, so every returning tab would tear down open dialogs,
   * scroll position and in-flight uploads, several times a day, to learn that
   * everything was fine.
   *
   * So this touches no state on success at all: a live session is the expected
   * case and there is nothing to update. Only a rejection retires the session,
   * which is the one outcome the user has to be told about. A network blip keeps
   * everything warm, because nothing was actually decided.
   */
  revalidateSession: async () => {
    const asked = get();
    try {
      const res = await getMeApi();
      // The one field this probe does keep current: whether the session is an
      // impersonation. A boot that could not reach the server leaves it unknown,
      // and the banner and its exit must appear once the server can say. Only
      // for the session it asked about: a newer check may have answered since.
      const impersonator = res.impersonation ?? null;
      const state = get();
      const sameSession = state.token === asked.token && state.accessGeneration === asked.accessGeneration;
      if (
        sameSession &&
        res.user.id === state.user?.id &&
        (impersonator?.id ?? null) !== (state.impersonator?.id ?? null)
      ) {
        reconcileStoredImpersonation(impersonator);
        // The impersonation behind this tab changed, so the failure that
        // belonged to the previous one is not this one's to show.
        set({ isImpersonating: impersonator !== null, impersonator, impersonationError: null });
        return;
      }
      // The session the server answers about is not the one this tab shows: the
      // shared session was replaced under it. When that session is an
      // impersonation, this tab is already acting as the client while the
      // screen still shows someone else — adopt it, so the banner and its exit
      // reach this tab too.
      if (sameSession && impersonator && res.user.id !== state.user?.id) {
        await get().checkSession({ onlyIfImpersonation: true });
      }
    } catch (error) {
      if (!isSessionRejected(error)) return;
      if (await impersonationLifecycle.settleEndedImpersonation()) return;
      retireSessionAfterExpiry(warmPrincipal(get().user)?.id ?? "", get().isImpersonating ? null : get().user?.email);
      set((state) => ({
        user: null,
        token: null,
        isImpersonating: false,
        impersonator: null,
        impersonationError: null,
        accessGeneration: nextAccessGeneration(state, null, null),
      }));
    }
  },

  /**
   * Take in a session the server issued outside a sign-in form — today the email
   * verification link, which lands on a page with no password prompt.
   *
   * It used to call `setState` directly, which skipped
   * `retireForPrincipalChange` and so skipped the draft handoff: an Account A
   * whose session expired, followed by Account B opening a verification link in
   * the same browser, handed B the prompt A had left, and the redirect after it
   * routed on A's draft. The handoff decides by ownership, so routing through it
   * is what keeps A's unsent work with A.
   */
  adoptVerifiedSession: (user, token) => {
    if (!isSamePrincipal(warmPrincipal(get().user), user)) {
      retireForPrincipalChange(user, warmPrincipal(get().user)?.id ?? null);
    }
    // After the wipe, never before: `retireForPrincipalChange` clears every
    // user-data key, and the auth token is one of them. A token written first
    // and retired second signs the user in until the next reload, then loses
    // the bearer — the same ordering trap as the drafts, one key over.
    if (token) localStorage.setItem(STORAGE_KEYS.authToken, token);
    cacheUser(user);
    set((state) => ({
      user,
      token,
      isLoading: false,
      error: null,
      accessGeneration: nextAccessGeneration(state, user, token),
    }));
  },

  impersonateAs: async (userId: string, issued?: ImpersonateUserResponse) => {
    const currentToken = localStorage.getItem(STORAGE_KEYS.authToken);
    const currentUser = get().user;
    if (!currentToken || !currentUser || currentUser.role !== "admin") {
      throw new Error("Admin session required");
    }

    set({ isLoading: true, error: null });
    try {
      const res = issued ?? (await impersonateUserApi(userId));
      if (res.impersonatedBy.id !== currentUser.id) {
        throw new Error("Impersonation session mismatch");
      }
      // The outgoing admin session is still authoritative here. Retire its
      // device binding before credentials or local impersonation storage change.
      const capturedGeneration = get().accessGeneration;
      if (isNativeShell() && get().user?.id === currentUser.id && get().accessGeneration === capturedGeneration) {
        const optedIn = persistedNativePushOptIn(currentUser.id);
        await cleanupNativePush({ userId: currentUser.id, accessGeneration: capturedGeneration }, optedIn);
      }
      const impersonator = storeImpersonator(currentToken, currentUser);
      // The drafts on screen are the admin's: they wait under the admin's id
      // while this tab acts as the client, and the client's own parked drafts
      // come back for the impersonated session.
      handoffDraftsToIncomingAccount(currentUser.id, res.user.id);
      localStorage.setItem(STORAGE_KEYS.authToken, res.token);
      cacheUser(res.user);
      set((state) => ({
        user: res.user,
        token: res.token,
        isLoading: false,
        isImpersonating: true,
        impersonator,
        impersonationError: null,
        accessGeneration: nextAccessGeneration(state, res.user, res.token),
      }));
      window.location.replace(STUDIO_HOME_PATH);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Impersonation failed";
      set({ error: message, isLoading: false });
      throw err;
    }
  },

  stopImpersonating: async () => {
    if (!get().isImpersonating) return;
    // Requests carry the token every tab shares. If another tab ends this
    // impersonation or puts another session there — before or during this
    // exit — logging out or wiping storage would act on *that* session,
    // possibly the admin's own. Each step re-checks before touching anything.
    const ownToken = get().token;
    const stillOwnsSharedSession = () => readStoredToken() === ownToken;
    if (!stillOwnsSharedSession()) {
      await impersonationLifecycle.followImpersonationChangedElsewhere();
      return;
    }
    // Read before anything below can change credentials. Only the tab that
    // started the impersonation holds the admin's token.
    const adminToken = readStoredAdminToken();
    const adminId = readStoredImpersonator()?.id ?? null;

    set({ isLoading: true, error: null });
    let credentialsChanging = false;
    try {
      const currentUser = get().user;
      const capturedGeneration = get().accessGeneration;
      // The impersonated session owns this token until authoritative retirement.
      if (
        isNativeShell() &&
        currentUser &&
        get().user?.id === currentUser.id &&
        get().accessGeneration === capturedGeneration
      )
        await cleanupNativePush(
          { userId: currentUser.id, accessGeneration: capturedGeneration },
          persistedNativePushOptIn(currentUser.id),
        );
      if (!stillOwnsSharedSession()) {
        await impersonationLifecycle.followImpersonationChangedElsewhere();
        return;
      }
      // The impersonated session owns this token until authoritative
      // retirement, and it ends in one attempt: the server falls back to the
      // browser's session cookie for a bearer it no longer knows, and by a
      // retry that cookie may belong to the session another tab has put in
      // place. Without the admin's token this tab cannot switch back, so ending
      // the impersonated session itself is the only way out: until the server
      // has deleted it, the browser's session cookie would sign the next page
      // straight back in as the client.
      await logoutApi(ownToken, { singleAttempt: true }).catch((error: unknown) => {
        // The session is already gone (401): there is nothing left to end, and
        // switching back to the admin is still right. Any other failure means
        // the impersonated session row survives the exit, so it must surface
        // instead of switching back as if it had ended.
        if (!isSessionRejected(error)) throw error;
      });
      if (!stillOwnsSharedSession()) {
        await impersonationLifecycle.followImpersonationChangedElsewhere();
        return;
      }
      // The outgoing impersonated session is no longer safe to restore once
      // logout has completed or local credentials begin to change.
      credentialsChanging = true;
      if (!adminToken || !adminId) {
        impersonationLifecycle.leaveEndedImpersonation();
        return;
      }
      await impersonationLifecycle.adoptStoredAdminSession(adminToken, adminId);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unable to restore admin session";
      if (credentialsChanging) {
        clearStoredImpersonation();
        // The shared session holds the admin token this tab installed, and the
        // server just rejected it: it is dead, and it is this tab's to clear.
        // A token another tab installed meanwhile is not this tab's to end, so
        // only this tab's live state retires and the shared session stays.
        if (!adminToken || readStoredToken() === adminToken) {
          retireCachedAuthenticatedState();
        } else {
          resetLiveAuthenticatedState();
        }
        set((state) => ({
          user: null,
          token: null,
          isLoading: false,
          error: message,
          isImpersonating: false,
          impersonator: null,
          impersonationError: null,
          accessGeneration: nextAccessGeneration(state, null, null),
        }));
        return;
      }
      // Native retirement or the logout request failed before any credential
      // mutation, so the impersonated session is still valid and retryable.
      set({ error: message, impersonationError: message, isLoading: false });
    }
  },

  clearError: () => set({ error: null }),

  setUser: (incoming) => {
    const user = withUnsentTeamAllowlists(get().user, incoming);
    cacheUser(user);
    set((state) => ({
      user,
      accessGeneration: nextAccessGeneration(state, user, state.token),
    }));
  },
}));

// Video Studio's Admin -> Infra switch rides on the user: feed every user this store holds (sign-in,
// /auth/me, a profile save) to the availability module. The cached user never carries it (see
// `CachedAuthUserSchema`), so only a live server answer can turn Video Studio on.
setVideoStudioEnabledFromServer(useAuthStore.getState().user?.videoStudioEnabled);
useAuthStore.subscribe((state) => setVideoStudioEnabledFromServer(state.user?.videoStudioEnabled));

/**
 * The impersonation lifecycle: what a session does across the tabs of one
 * browser. The store owns the state; the lifecycle owns the transitions.
 */
const impersonationLifecycle = createImpersonationLifecycle({
  getState: () => useAuthStore.getState(),
  setState: (update) => useAuthStore.setState(update),
});

/**
 * Another tab changed the shared token while this one shows an impersonation.
 *
 * The transition itself belongs to the impersonation lifecycle; this is the
 * store's door to it, for the tabs that watch shared storage.
 */
export async function followImpersonationChangedElsewhere(): Promise<void> {
  await impersonationLifecycle.followImpersonationChangedElsewhere();
}
/**
 * What the transport calls when any request outside `/auth` answers 401 — the
 * lost session that used to reach the user as a technical toast on whatever
 * action happened to fail first.
 *
 * One request's 401 is that endpoint's claim, not proof the session ended, so
 * `/auth/me` confirms it first. Without the check, a single endpoint that
 * rejected a live session sent the app to `/login`; sign-in asked `/auth/me`,
 * found the session alive, sent the user straight back to the same screen, and
 * the screen fired the same request again — a full page reload every second or
 * two, for as long as that endpoint kept answering 401.
 *
 * A burst of concurrent 401s shares one check, which is what keeps it to one
 * navigation, and a session just confirmed alive is not re-asked about for a
 * while, so a screen that keeps retrying the failing request does not turn
 * into an `/auth/me` per retry. Both are keyed by the session on screen when
 * the 401 arrived, so a sign-in, sign-out or impersonation switch in between
 * never inherits the old session's verdict — or its retirement.
 *
 * The check is one short `/auth/me` without retries: the request that got the
 * 401 waits for it before it throws, and an undecided check keeps the session.
 */
const SESSION_CONFIRMED_ALIVE_TTL_MS = 30_000;
const SESSION_CHECK_TIMEOUT_MS = 10_000;
let unauthorizedConfirmation: { key: string; result: Promise<boolean> } | null = null;
let sessionConfirmedAlive: { key: string; at: number } | null = null;

function unauthorizedSessionKey(state: Pick<AuthState, "token" | "accessGeneration">): string {
  return `${state.accessGeneration}:${state.token ?? ""}`;
}

function confirmSessionEndedAfterUnauthorized(): Promise<boolean> {
  const state = useAuthStore.getState();
  if (!state.user && !state.token) return Promise.resolve(false);
  const key = unauthorizedSessionKey(state);
  if (sessionConfirmedAlive?.key === key && Date.now() - sessionConfirmedAlive.at < SESSION_CONFIRMED_ALIVE_TTL_MS) {
    return Promise.resolve(false);
  }
  if (unauthorizedConfirmation?.key === key) return unauthorizedConfirmation.result;
  const result = confirmAndRetireSession(key).catch((error: unknown) => {
    console.warn("[auth] Could not settle a rejected request's session", error);
    return false;
  });
  const confirmation = { key, result };
  unauthorizedConfirmation = confirmation;
  void result.finally(() => {
    if (unauthorizedConfirmation === confirmation) unauthorizedConfirmation = null;
  });
  return result;
}

async function confirmAndRetireSession(key: string): Promise<boolean> {
  try {
    await getMeApi({ retry: false, timeout: SESSION_CHECK_TIMEOUT_MS });
    // The session is alive: the 401 belongs to the one request that got it,
    // and that caller still receives its error.
    sessionConfirmedAlive = { key, at: Date.now() };
    return false;
  } catch (error) {
    // Offline or a server error decides nothing about the session.
    if (!isSessionRejected(error)) return false;
  }
  const state = useAuthStore.getState();
  // Someone signed out, in, or switched identity while the check ran: the
  // verdict belongs to a session that is no longer on screen.
  if ((!state.user && !state.token) || unauthorizedSessionKey(state) !== key) return false;
  if (await impersonationLifecycle.settleEndedImpersonation()) return true;
  const returnTo = expiredSessionReturnTo();
  retireSessionAfterExpiry(
    state.user?.id ?? state.impersonator?.id ?? "",
    state.isImpersonating ? null : state.user?.email,
  );
  useAuthStore.setState((current) => ({
    user: null,
    token: null,
    isLoading: false,
    isImpersonating: false,
    impersonator: null,
    impersonationError: null,
    accessGeneration: nextAccessGeneration(current, null, null),
  }));
  window.location.replace(`/login?${new URLSearchParams({ return_to: returnTo }).toString()}`);
  return true;
}

setUnauthorizedHandler(confirmSessionEndedAfterUnauthorized);

let hydratedPreferenceUser: AuthUser | null = null;
useAuthStore.subscribe((state) => {
  if (state.user === hydratedPreferenceUser) return;
  hydratedPreferenceUser = state.user;
  // Every identity change reaches Sentry from here — hydration, sign-in, and
  // sign-out alike — because this is the one place the store already treats as
  // "the acting user changed". A per-call `setUser` at each login path would
  // miss the ones that only rehydrate, and would leave the previous user
  // attached after sign-out.
  setClientSentryUser(state.user?.id ?? null);
  if (state.user) {
    useUserPreferencesStore.getState().setModelToggles(state.user.agentModelToggles);
  }
});
