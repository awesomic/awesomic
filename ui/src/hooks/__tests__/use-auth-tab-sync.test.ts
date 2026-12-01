/**
 * A tab that is signed out must pick up a session another tab of the same
 * browser just wrote — the email verification link opens in a new tab, and the
 * tab the user signed up from used to keep its "Email not verified" banner over
 * a session that was already valid.
 *
 * The browser fires `storage` only in the tabs that did NOT write the value, so
 * the predicate is fed the event fields exactly as another tab's write delivers
 * them.
 */
import { describe, expect, it, mock, spyOn } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { useAuthStore } from "@/stores/auth-store";
import { IMPERSONATION_ENDED_LOGIN_PATH } from "@/stores/impersonation-session";
import { installStoragePolyfills } from "@/test-utils/storage-polyfill";
import {
  useAuthTabSync as AuthTabSync,
  impersonationChangedByOtherTab,
  sharedSessionReplacedUnderThisTab,
  shouldAdoptSessionFromOtherTab,
} from "../use-auth-tab-sync";

describe("adopting a session another tab wrote", () => {
  it("adopts a token that arrives in a signed-out tab", () => {
    expect(
      shouldAdoptSessionFromOtherTab({ key: STORAGE_KEYS.authToken, newValue: "from-verify-tab", signedIn: false }),
    ).toBe(true);
  });

  it("leaves a signed-in tab alone", () => {
    // Switching the account under a working tab is a different decision (it
    // retires that tab's warm data), so it stays out of this change.
    expect(
      shouldAdoptSessionFromOtherTab({ key: STORAGE_KEYS.authToken, newValue: "another-session", signedIn: true }),
    ).toBe(false);
  });

  it("ignores a removed token and a whole-storage clear", () => {
    expect(shouldAdoptSessionFromOtherTab({ key: STORAGE_KEYS.authToken, newValue: null, signedIn: false })).toBe(
      false,
    );
    expect(shouldAdoptSessionFromOtherTab({ key: null, newValue: null, signedIn: false })).toBe(false);
  });

  it("ignores every other storage key", () => {
    expect(
      shouldAdoptSessionFromOtherTab({ key: STORAGE_KEYS.cachedUser, newValue: '{"id":"u1"}', signedIn: false }),
    ).toBe(false);
  });
});

describe("an impersonation another tab ended or replaced", () => {
  const impersonating = { isImpersonating: true, token: "client-token" };

  it("notices the shared token removed, replaced, or the whole storage cleared", () => {
    for (const change of [
      { key: STORAGE_KEYS.authToken, newValue: null },
      { key: STORAGE_KEYS.authToken, newValue: "admin-token" },
      { key: null, newValue: null },
    ]) {
      expect(impersonationChangedByOtherTab({ ...change, ...impersonating })).toBe(true);
    }
  });

  it("ignores its own token, other keys, and a tab that is not impersonating", () => {
    expect(
      impersonationChangedByOtherTab({ key: STORAGE_KEYS.authToken, newValue: "client-token", ...impersonating }),
    ).toBe(false);
    expect(impersonationChangedByOtherTab({ key: STORAGE_KEYS.cachedUser, newValue: null, ...impersonating })).toBe(
      false,
    );
    expect(
      impersonationChangedByOtherTab({
        key: STORAGE_KEYS.authToken,
        newValue: null,
        isImpersonating: false,
        token: "client-token",
      }),
    ).toBe(false);
  });
});

describe("the shared session replaced under a tab that was already open", () => {
  it("notices a session another tab installed over this one", () => {
    expect(
      sharedSessionReplacedUnderThisTab({
        key: STORAGE_KEYS.authToken,
        newValue: "client-token",
        signedIn: true,
        token: "admin-token",
      }),
    ).toBe(true);
  });

  it("leaves a signed-out tab to the session it adopts on its own", () => {
    expect(
      sharedSessionReplacedUnderThisTab({
        key: STORAGE_KEYS.authToken,
        newValue: "client-token",
        signedIn: false,
        token: null,
      }),
    ).toBe(false);
  });

  it("ignores its own token, a removed token, a whole-storage clear and other keys", () => {
    expect(
      sharedSessionReplacedUnderThisTab({
        key: STORAGE_KEYS.authToken,
        newValue: "admin-token",
        signedIn: true,
        token: "admin-token",
      }),
    ).toBe(false);
    expect(
      sharedSessionReplacedUnderThisTab({
        key: STORAGE_KEYS.authToken,
        newValue: null,
        signedIn: true,
        token: "admin-token",
      }),
    ).toBe(false);
    expect(sharedSessionReplacedUnderThisTab({ key: null, newValue: null, signedIn: true, token: "admin-token" })).toBe(
      false,
    );
    expect(
      sharedSessionReplacedUnderThisTab({
        key: STORAGE_KEYS.cachedUser,
        newValue: "client-token",
        signedIn: true,
        token: "admin-token",
      }),
    ).toBe(false);
  });
});

/**
 * The predicate cannot see whether the mounted hook listens at all, or which
 * action it reaches for. `checkSession` is the boot check — exactly what a
 * reload of the signed-out tab would run — so the tab ends up where a reload
 * would put it.
 */ describe("the mounted hook", () => {
  it("runs the boot check once per arriving session and stops listening on unmount", async () => {
    const parsed = parseHTML("<!doctype html><html><body></body></html>");
    Object.assign(globalThis, {
      window: parsed.window,
      document: parsed.document,
      navigator: parsed.window.navigator,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const state = useAuthStore.getState();
    let bootChecks = 0;
    const boot = spyOn(state, "checkSession").mockImplementation(async () => {
      bootChecks += 1;
    });
    useAuthStore.setState({ user: null, token: null });

    const emitStorage = (key: string | null, newValue: string | null): void => {
      const event = new parsed.window.Event("storage");
      Object.assign(event, { key, newValue });
      parsed.window.dispatchEvent(event);
    };

    const container = parsed.document.createElement("div");
    parsed.document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(AuthTabSync));
    });

    try {
      emitStorage("somic.sidebar_preferences", "{}");
      emitStorage(STORAGE_KEYS.authToken, "from-verify-tab");
      expect(bootChecks).toBe(1);

      await act(async () => root.unmount());
      emitStorage(STORAGE_KEYS.authToken, "after-unmount");
      expect(bootChecks).toBe(1);
    } finally {
      boot.mockRestore();
    }
  });

  it("asks whether the session is an impersonation when another tab replaces the shared session under a signed-in tab", async () => {
    const parsed = parseHTML("<!doctype html><html><body></body></html>");
    Object.assign(globalThis, {
      window: parsed.window,
      document: parsed.document,
      navigator: parsed.window.navigator,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    installStoragePolyfills();
    const state = useAuthStore.getState();
    const probes: unknown[] = [];
    const checkSession = spyOn(state, "checkSession").mockImplementation(async (options?: unknown) => {
      probes.push(options);
    });
    useAuthStore.setState({
      user: {
        id: "admin",
        email: "admin@example.test",
        name: "Admin",
        role: "admin",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
      token: "admin-token",
      isImpersonating: false,
      impersonator: null,
    });

    const container = parsed.document.createElement("div");
    parsed.document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(AuthTabSync));
    });

    try {
      await act(async () => {
        const event = new parsed.window.Event("storage");
        Object.assign(event, { key: STORAGE_KEYS.authToken, newValue: "client-token" });
        parsed.window.dispatchEvent(event);
      });
      // The tab is already running as the client, so it asks the server whether
      // that session is an impersonation — and only that. The boot check would
      // raise isLoading and tear the mounted app down, and it would also adopt
      // an ordinary account switch, which is a different decision.
      expect(probes).toEqual([{ onlyIfImpersonation: true }]);
    } finally {
      await act(async () => root.unmount());
      checkSession.mockRestore();
    }
  });

  it("sends an impersonating tab to the sign-in notice when another tab ends the impersonation", async () => {
    const parsed = parseHTML("<!doctype html><html><body></body></html>");
    const replace = mock((_url: string) => {});
    Object.defineProperty(parsed.window, "location", { value: { replace }, configurable: true });
    Object.assign(globalThis, {
      window: parsed.window,
      document: parsed.document,
      navigator: parsed.window.navigator,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const state = useAuthStore.getState();
    const boot = spyOn(state, "checkSession").mockImplementation(async () => {});
    installStoragePolyfills();
    globalThis.localStorage.removeItem(STORAGE_KEYS.authToken);
    globalThis.sessionStorage.clear();
    useAuthStore.setState({
      user: {
        id: "client",
        email: "client@example.test",
        name: "Client",
        role: "user",
        avatarUrl: null,
        teamId: null,
        teamName: null,
        teamRole: null,
      },
      token: "client-token",
      isImpersonating: true,
      impersonator: { id: "admin", email: "admin@example.test", name: "Admin" },
    });

    const container = parsed.document.createElement("div");
    parsed.document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(AuthTabSync));
    });

    try {
      await act(async () => {
        const event = new parsed.window.Event("storage");
        Object.assign(event, { key: STORAGE_KEYS.authToken, newValue: null });
        parsed.window.dispatchEvent(event);
      });
      expect(replace).toHaveBeenCalledWith(IMPERSONATION_ENDED_LOGIN_PATH);
      expect(useAuthStore.getState()).toMatchObject({ user: null, isImpersonating: false });
      expect(boot).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      boot.mockRestore();
    }
  });
});
