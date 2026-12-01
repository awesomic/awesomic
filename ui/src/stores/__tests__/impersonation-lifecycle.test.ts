/**
 * The impersonation lifecycle on its own: what a session does across the tabs
 * of one browser, driven through a host instead of the whole auth store.
 *
 * The store owns the state; this covers the transitions it hands over.
 */

import { beforeEach, describe, expect, it, mock } from "bun:test";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import type { ImpersonationState } from "../impersonation-lifecycle";

installStoragePolyfills();

const replaceSpy = mock((_url: string) => {});
(globalThis as unknown as { window: { location: { replace: (u: string) => void } } }).window = {
  location: { replace: replaceSpy as unknown as (u: string) => void },
};

const { createImpersonationLifecycle } = await import("../impersonation-lifecycle");
const { IMPERSONATION_ENDED_LOGIN_PATH, IMPERSONATION_RETURN_PATH } = await import("../impersonation-session");
const { resetLiveAuthenticatedState } = await import("../authenticated-state-registry");

function makeHost(initial: Partial<ImpersonationState> = {}) {
  let state: ImpersonationState = {
    user: null,
    token: null,
    isLoading: false,
    error: null,
    isImpersonating: false,
    impersonator: null,
    impersonationError: null,
    accessGeneration: 0,
    ...initial,
  };
  return {
    host: {
      getState: () => state,
      setState: (update: (current: ImpersonationState) => Partial<ImpersonationState>) => {
        state = { ...state, ...update(state) };
      },
    },
    getState: () => state,
  };
}

beforeEach(() => {
  replaceSpy.mockClear();
  resetLiveAuthenticatedState();
  globalThis.localStorage.clear();
  globalThis.sessionStorage.clear();
});

describe("impersonation lifecycle", () => {
  it("keeps this tab's session when shared storage still holds its own token", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    const { host, getState } = makeHost({ token: "client-token", isImpersonating: true });

    await createImpersonationLifecycle(host).followImpersonationChangedElsewhere();

    expect(replaceSpy).not.toHaveBeenCalled();
    expect(getState().token).toBe("client-token");
    expect(getState().isImpersonating).toBe(true);
  });

  it("follows the session another tab installed", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "other-token");
    const { host, getState } = makeHost({ token: "client-token", isImpersonating: true });

    await createImpersonationLifecycle(host).followImpersonationChangedElsewhere();

    expect(replaceSpy).toHaveBeenCalledWith(IMPERSONATION_RETURN_PATH);
    expect(getState().token).toBeNull();
    expect(getState().user).toBeNull();
    expect(getState().isImpersonating).toBe(false);
  });

  it("asks for the sign-in notice when the impersonation ended and this tab holds no way back", async () => {
    const { host, getState } = makeHost({
      token: "client-token",
      isImpersonating: true,
      user: { id: "client-1" } as ImpersonationState["user"],
    });

    const settled = await createImpersonationLifecycle(host).settleEndedImpersonation();

    expect(settled).toBe(true);
    expect(replaceSpy).toHaveBeenCalledWith(IMPERSONATION_ENDED_LOGIN_PATH);
    expect(getState().token).toBeNull();
    expect(getState().isImpersonating).toBe(false);
  });

  it("leaves a session that is not an impersonation to the caller", async () => {
    const { host, getState } = makeHost({ token: "client-token" });

    const settled = await createImpersonationLifecycle(host).settleEndedImpersonation();

    expect(settled).toBe(false);
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(getState().token).toBe("client-token");
  });
});
