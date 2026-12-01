import type { AuthUser, Impersonator } from "../api/auth";
import { getMeApi } from "../api/auth";
import { STORAGE_KEYS } from "../lib/storage-keys";
import {
  cacheUser,
  handoffDraftsToIncomingAccount,
  isSessionRejected,
  nextAccessGeneration,
  readStoredToken,
  retireSessionAfterExpiry,
} from "./auth-session-state";
import {
  clearStoredImpersonation,
  IMPERSONATION_ENDED_LOGIN_PATH,
  IMPERSONATION_RETURN_PATH,
  readStoredAdminToken,
  readStoredImpersonator,
} from "./impersonation-session";

/**
 * What an impersonation does across the tabs of one browser.
 *
 * The auth store owns the session's *state*; this module owns the transitions
 * between identities that more than one tab can reach: switching back to the
 * admin who started the impersonation, ending an impersonation the tab cannot
 * switch back from, and following a session another tab replaced. The store
 * keeps the state and calls these; it does not own the state machine.
 *
 * The store is reached through `host`, so this module can be driven by a test
 * without a browser-wide store behind it.
 */

/** The auth state this lifecycle reads and writes. */
export interface ImpersonationState {
  user: AuthUser | null;
  token: string | null;
  isLoading: boolean;
  error: string | null;
  isImpersonating: boolean;
  impersonator: Impersonator | null;
  impersonationError: string | null;
  accessGeneration: number;
}

/** The auth store, as this lifecycle needs it: the state owner it drives. */
export interface ImpersonationHost {
  getState(): ImpersonationState;
  setState(update: (state: ImpersonationState) => Partial<ImpersonationState>): void;
}

export interface ImpersonationLifecycle {
  /** Whether an impersonated session the server rejected is settled, not expired. */
  settleEndedImpersonation(): Promise<boolean>;
  /** Leave an impersonation this tab cannot switch back from. */
  leaveEndedImpersonation(): void;
  /** Switch this tab to the admin whose token it kept when the impersonation started. */
  adoptStoredAdminSession(adminToken: string, adminId: string): Promise<boolean>;
  /** React to a session another tab removed or replaced. */
  followImpersonationChangedElsewhere(): Promise<void>;
}

export function createImpersonationLifecycle(host: ImpersonationHost): ImpersonationLifecycle {
  /** Another tab has put a session other than this tab's own in shared storage. */
  function sharedSessionReplaced(): boolean {
    const sharedToken = readStoredToken();
    return sharedToken !== null && sharedToken !== host.getState().token;
  }

  /**
   * Switch this tab to the admin whose token it kept when the impersonation
   * started, then open the admin's user list. Throws when the stored token no
   * longer signs in that admin, leaving the caller to retire the session.
   */
  async function adoptStoredAdminSession(adminToken: string, adminId: string): Promise<boolean> {
    // The drafts on screen during the impersonation are the support agent's: they
    // belong to the client, so they wait under the client's id while this tab
    // switches back to the admin — and the admin's own drafts come back.
    const clientId = host.getState().user?.id ?? "";
    handoffDraftsToIncomingAccount(clientId, adminId);
    // Retire the client's identity before the admin's bearer is installed, so no
    // pending identity-checked work (a native push bind) can pass its check as the
    // client and then send under the admin's session.
    host.setState((state) => ({
      user: null,
      token: null,
      isImpersonating: false,
      impersonator: null,
      impersonationError: null,
      accessGeneration: nextAccessGeneration(state, null, null),
    }));
    localStorage.setItem(STORAGE_KEYS.authToken, adminToken);
    let res: Awaited<ReturnType<typeof getMeApi>>;
    let notThisAdmin = false;
    try {
      res = await getMeApi();
      if (res.user.role !== "admin" || res.user.id !== adminId || res.impersonation) {
        notThisAdmin = true;
        throw new Error("Stored admin session is invalid");
      }
    } catch (error) {
      // Take back the token this attempt installed only once it is proven not to
      // sign in this admin (rejected, or someone else); a check that merely could
      // not reach the server proves nothing, and another tab may be using it.
      if ((notThisAdmin || isSessionRejected(error)) && readStoredToken() === adminToken) {
        localStorage.removeItem(STORAGE_KEYS.authToken);
      }
      throw error;
    }
    // Another tab may have put a session of its own in shared storage while the
    // answer was in flight. Claiming the admin identity now would show the admin
    // while the requests carry that other session, so the other session wins and
    // this tab follows it.
    if (readStoredToken() !== adminToken) {
      await followImpersonationChangedElsewhere();
      return false;
    }
    clearStoredImpersonation();
    cacheUser(res.user);
    host.setState((state) => ({
      user: res.user,
      token: adminToken,
      isLoading: false,
      error: null,
      isImpersonating: false,
      impersonator: null,
      impersonationError: null,
      accessGeneration: nextAccessGeneration(state, res.user, adminToken),
    }));
    window.location.replace(IMPERSONATION_RETURN_PATH);
    return true;
  }

  /**
   * Switch back to the admin when this tab holds their way back; false when it
   * cannot.
   *
   * Only after the session it answers for is gone, so unlike the explicit exit
   * there is nothing left to authorize a native push retirement — and awaiting one
   * here would wait on this very 401's recovery. `adoptStoredAdminSession` retires
   * the client identity before the admin's bearer returns, so no pending native
   * bind can pass its identity check and send under the admin.
   */
  async function returnToStoredAdmin(): Promise<boolean> {
    const adminToken = readStoredAdminToken();
    const adminId = readStoredImpersonator()?.id ?? null;
    if (!adminToken || !adminId) return false;
    // Only answer for this tab's own session: once another session is in shared
    // storage, the stored admin token is not this tab's to install over it.
    if (sharedSessionReplaced()) return false;
    try {
      return await adoptStoredAdminSession(adminToken, adminId);
    } catch (error) {
      console.warn("[auth] Could not return to the admin after the impersonation ended", error);
      return false;
    }
  }

  /**
   * Leave an impersonation this tab cannot switch back from: drop the client's
   * credentials and warm data, and ask the admin to sign in again. The client's
   * drafts stay behind on purpose — they were written by support, not by the
   * person who will sign in next.
   */
  function leaveEndedImpersonation(): void {
    // The client is whose session ends here, and the drafts on screen are the
    // support agent's: they wait under the client's id, so they go back to the
    // client and not to whoever signs in next.
    const clientId = host.getState().user?.id ?? "";
    retireSessionAfterExpiry(clientId, null);
    host.setState((state) => ({
      user: null,
      token: null,
      isLoading: false,
      isImpersonating: false,
      impersonator: null,
      impersonationError: null,
      accessGeneration: nextAccessGeneration(state, null, null),
    }));
    window.location.replace(IMPERSONATION_ENDED_LOGIN_PATH);
  }

  /**
   * An impersonated session the server rejected was usually ended from another
   * tab. The tab that started it switches back to the admin instead of signing
   * out; every other tab lands on sign-in with the "Impersonation ended" notice.
   * Returns false for a session that was not this tab's impersonation, so the
   * caller retires it as an ordinary expiry.
   */
  async function settleEndedImpersonation(): Promise<boolean> {
    const state = host.getState();
    if (!state.isImpersonating) return false;
    // Requests read the token every tab shares. Once another tab has put a
    // different session there, a rejection is about that session, and this tab's
    // stored admin token must not be used to answer for it.
    if (sharedSessionReplaced()) return false;
    if (await returnToStoredAdmin()) return true;
    // The admin switch can fail because another tab installed its session in the
    // meantime: follow that session instead of wiping it.
    if (sharedSessionReplaced()) {
      await followImpersonationChangedElsewhere();
      return true;
    }
    leaveEndedImpersonation();
    return true;
  }

  /**
   * Another tab changed the shared token while this one shows an impersonation.
   *
   * Decided from what shared storage holds *now*, never from the event that
   * announced the change: a sign-in elsewhere removes the token and writes its own
   * in one go, and acting on the queued removal would install this tab's admin
   * over the newer session.
   *
   * Removed means the impersonation ended there (an exit or a sign-out): the tab
   * holding the admin's token switches back, any other goes to the sign-in notice.
   * The tab that removed it already wiped shared storage, and the original tab may
   * be writing the admin's token back right now, so this never wipes it again.
   *
   * Replaced means another session now owns this browser — the admin back from an
   * exit, or a new sign-in. This tab follows it with a fresh load rather than
   * keep showing the client while its requests carry someone else's token.
   */
  async function followImpersonationChangedElsewhere(): Promise<void> {
    // Removed and written straight back (another tab re-checking the same session):
    // nothing changed for this tab.
    const ownToken = host.getState().token;
    if (ownToken !== null && readStoredToken() === ownToken) return;
    if (readStoredToken() === null && (await returnToStoredAdmin())) return;
    const sharedToken = readStoredToken();
    host.setState((state) => ({
      user: null,
      token: null,
      isLoading: false,
      isImpersonating: false,
      impersonator: null,
      impersonationError: null,
      accessGeneration: nextAccessGeneration(state, null, null),
    }));
    window.location.replace(sharedToken === null ? IMPERSONATION_ENDED_LOGIN_PATH : IMPERSONATION_RETURN_PATH);
  }

  return {
    settleEndedImpersonation,
    leaveEndedImpersonation,
    adoptStoredAdminSession,
    followImpersonationChangedElsewhere,
  };
}
