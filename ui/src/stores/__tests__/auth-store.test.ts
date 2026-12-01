/**
 * auth-store coverage — login/logout state transitions, token persistence,
 * and `clearAllSomicStorage()` invocation on logout (§11 — user-scoped keys).
 *
 * Polyfills localStorage/sessionStorage/window.location before importing the
 * store because `useAuthStore` reads `localStorage.getItem(authToken)` at
 * module init (line 21 of auth-store.ts).
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { Project } from "../../api/projects";
import type { SidebarNavigationProject } from "../../api/sidebar-navigation";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import type { Task } from "../task-store";

installStoragePolyfills();

const replaceSpy = mock((_url: string) => {});
(globalThis as unknown as { window: { location: { replace: (u: string) => void } } }).window = {
  location: { replace: replaceSpy as unknown as (u: string) => void },
};

/**
 * The drafts waiting under an account that is not signed in right now. They are
 * not in the ordinary draft keys, so no other account can read them or write
 * over them.
 */
function parkedDrafts(ownerId: string): Record<string, string> {
  const raw = globalThis.localStorage.getItem(parkedDraftsKey(ownerId));
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, string>;
}

// Dynamic imports AFTER polyfills so module-level `localStorage.getItem(...)` works.
const authApi = await import("../../api/auth");
const memoryApi = await import("../../api/memory");
const apiClient = await import("../../api/client");
const nativePush = await import("../../lib/native-push");
const pushSubscription = await import("../../lib/push-subscription");
const { resetLiveAuthenticatedState } = await import("../authenticated-state-registry");
const { retireSessionAfterExpiry } = await import("../auth-session-state");
const { readStoredPromptDraft, persistPromptDraft } = await import("../../components/project/new-chat-draft-helpers");
const { useAuthStore } = await import("../auth-store");
const { isVideoStudioEnabled } = await import("../../lib/video-studio-availability");
const { useBillingStore } = await import("../billing-store");
const { useCommentSeenStore } = await import("../comment-seen-store");
const { useCommentStore } = await import("../comment-store");
const { useComposerAttachmentStore } = await import("../composer-attachment-store");
const { useComposerPrefillStore } = await import("../composer-prefill-store");
const { useConsultedStore } = await import("../consulted-store");
const { useEditStore } = await import("../edit-store");
const { useExportStore } = await import("../export-store");
const { useFigmaFramePositionsStore } = await import("../figma-frame-positions-store");
const { useFilesNavStore } = await import("../files-nav-store");
const { useFoldersStore } = await import("../folders-store");
const { useInboxReadStore } = await import("../inbox-read-store");
const { usePreviewStore } = await import("../preview-store");
const { useProjectFavoritesStore } = await import("../project-favorites-store");
const { useProjectStore } = await import("../project-store");
const { useScheduledRunsStore } = await import("../scheduled-runs-store");
const { useSidebarNavigationStore } = await import("../sidebar-navigation-store");
const { useTaskConversationStore } = await import("../task-conversation-store");
const { useActiveTaskStore, useTaskStore } = await import("../task-store");
const { pushPreferenceForUser, useUserPreferencesStore } = await import("../user-preferences-store");
const { useVariationStore } = await import("../variation-store");
const { STORAGE_KEYS, parkedDraftsKey } = await import("../../lib/storage-keys");
const { postLoginDestinationForDraft } = await import("../../pages/login-redirect");
const { IMPERSONATION_ENDED_LOGIN_PATH } = await import("../impersonation-session");
const { followImpersonationChangedElsewhere } = await import("../auth-store");
const TEST_ONE_SIGNAL_SUBSCRIPTION_ID = "33333333-3333-4333-8333-333333333333";
let cacheModuleSequence = 0;

function resetStore(): void {
  resetLiveAuthenticatedState();
  globalThis.localStorage.clear();
  globalThis.sessionStorage.clear();
  useAuthStore.setState({
    user: null,
    token: null,
    isLoading: false,
    error: null,
    isImpersonating: false,
    impersonator: null,
    impersonationError: null,
    accessGeneration: 0,
  });
}

function seedWarmUserData(label = "Account A"): void {
  const project: Project = {
    id: "project-a",
    teamId: "team-a",
    name: `${label} project`,
    slug: "account-a-project",
    description: null,
    visibility: "team",
    defaultAccess: "edit",
    kind: "standard",
    status: "active",
    coverImagePath: null,
    workspaceModelEnabled: false,
    createdBy: "user-a",
    createdByName: label,
    createdAt: "2026-08-30T12:00:00.000Z",
    updatedAt: "2026-08-30T12:00:00.000Z",
    archivedAt: null,
    currentUserRole: "owner",
    currentUserCanEdit: true,
    isFavorite: false,
    collaborators: [],
  };
  const task: Task = {
    id: "task-a",
    title: `${label} chat`,
    brief: "Private account A task",
    runId: null,
    artifactRunId: null,
    status: "draft",
    createdAt: "2026-08-30T12:00:00.000Z",
    artifactPhase: null,
    commentRunId: null,
    creatorName: label,
    createdBy: "user-a",
    hasVariations: false,
    hasMultiPage: false,
    latestRunParentId: null,
    projectId: project.id,
    participants: [],
  };
  const sidebarProject: SidebarNavigationProject = {
    id: project.id,
    name: project.name,
    isFavorite: false,
    canRename: true,
    activityAt: "2026-08-30T12:00:00.000Z",
    hasRunningActivity: false,
    chats: [],
    chatsNextCursor: null,
    chatsHasMore: false,
  };
  useProjectStore.setState({ projects: [project], activeProjectId: project.id, hasFetched: true });
  useTaskStore.setState({ tasks: [task] });
  useActiveTaskStore.getState().setActiveTaskId(task.id);
  useSidebarNavigationStore.setState({ projects: [sidebarProject], activeProjectId: project.id });
  useProjectFavoritesStore.setState({ favoriteProjectIds: [project.id] });
  useUserPreferencesStore.setState({
    agentModelByTask: { [task.id]: "gpt-6.1-sol" },
    pushPreferencesByUserId: { "user-a": { hidePreview: true, optedIn: true } },
  });
  useVariationStore.setState({
    previewPhase: "account-a-phase",
    variantCount: 2,
    completedVariations: {
      "run-a": [{ phase: "account-a-phase", creativeDirection: label, variationIndex: 0 }],
    },
    variationsRunByTask: { [task.id]: "run-a" },
    variantHeads: { [task.id]: { "account-a-phase": { runId: "run-a", phase: "account-a-phase" } } },
    probeResults: { "account-a-phase": "ok" },
    lastPreviewedVariant: { [task.id]: { runId: "run-a", phase: "account-a-phase" } },
  });
  useInboxReadStore.setState({ readAt: { [task.id]: "2026-08-30T12:00:00.000Z" }, pending: { [task.id]: 1 } });
  useCommentSeenStore.setState({ seenAt: { [task.id]: "2026-08-30T12:00:00.000Z" } });
  useFilesNavStore.getState().bindProject(project.id);
  useFigmaFramePositionsStore.getState().setPosition(project.id, "frame-a", 10, 20);
  usePreviewStore.setState({
    selectedPageByRun: { "run-a": "account-a-page" },
    manifestByRun: { "run-a": null },
    manifestFetchedAt: { "run-a": 1 },
    refreshKeyByArtifact: { "run-a/account-a-phase": 1 },
  });
  useComposerAttachmentStore.getState().queue({
    projectId: project.id,
    fileId: "file-a",
    name: "account-a-secret.png",
    mimeType: "image/png",
    isImage: true,
  });
  useComposerPrefillStore.getState().requestPrefill(task.id, "Account A private prompt");
  useCommentStore.setState({ staged: { [task.id]: ["comment-a"] }, commentModeTaskId: task.id });
  useConsultedStore.setState({ byRunId: { "run-a": ["file-a"] } });
  useEditStore.setState({ editModeTaskId: task.id, textOriginals: { "#account-a": label } });
  useExportStore.setState({
    jobs: {
      "run-a:pdf": {
        status: "done",
        downloadUrl: "https://example.com/account-a.pdf",
        sizeBytes: 1,
        expiresAt: null,
        error: null,
        metadata: {},
      },
    },
  });
  useFoldersStore.setState({ loadingByProject: { [project.id]: true } });
  useBillingStore.setState({ pastDueDismissed: true });
  useScheduledRunsStore.setState({ projectId: project.id, isLoading: true });
  useTaskConversationStore.getState().activateTask(task.id, { principalKey: "seed", generation: 0 });
}

function expectWarmUserDataRetired(expectPersistenceCleared = true): void {
  expect(useProjectStore.getState().projects).toEqual([]);
  expect(useTaskStore.getState().tasks).toEqual([]);
  expect(useActiveTaskStore.getState().activeTaskId).toBeNull();
  expect(useSidebarNavigationStore.getState().projects).toEqual([]);
  expect(useProjectFavoritesStore.getState().favoriteProjectIds).toEqual([]);
  expect(useUserPreferencesStore.getState().agentModelByTask).toEqual({});
  expect(useUserPreferencesStore.getState().pushPreferencesByUserId).toEqual({});
  expect(useVariationStore.getState().completedVariations).toEqual({});
  expect(useVariationStore.getState().lastPreviewedVariant).toEqual({});
  expect(useInboxReadStore.getState()).toMatchObject({ readAt: {}, pending: {} });
  expect(useCommentSeenStore.getState().seenAt).toEqual({});
  expect(useFilesNavStore.getState().location).toBeNull();
  expect(useFigmaFramePositionsStore.getState().positionsByKey).toEqual({});
  expect(usePreviewStore.getState()).toMatchObject({
    selectedPageByRun: {},
    manifestByRun: {},
    manifestFetchedAt: {},
    refreshKeyByArtifact: {},
  });
  expect(useComposerAttachmentStore.getState().pending).toEqual([]);
  expect(useComposerPrefillStore.getState().pending).toEqual({});
  expect(useCommentStore.getState()).toMatchObject({ staged: {}, commentModeTaskId: null, comments: {} });
  expect(useConsultedStore.getState().byRunId).toEqual({});
  expect(useEditStore.getState()).toMatchObject({ editModeTaskId: null, textOriginals: {} });
  expect(useExportStore.getState().jobs).toEqual({});
  expect(useFoldersStore.getState()).toMatchObject({ byProject: {}, loadingByProject: {}, errorByProject: {} });
  expect(useBillingStore.getState()).toMatchObject({ status: null, pastDueDismissed: false });
  expect(useScheduledRunsStore.getState()).toMatchObject({ projectId: null, isLoading: false, schedules: [] });
  expect(useTaskConversationStore.getState()).toMatchObject({ tasks: {} });
  if (!expectPersistenceCleared) return;
  for (const key of [
    STORAGE_KEYS.projects,
    STORAGE_KEYS.tasks,
    STORAGE_KEYS.activeTask,
    STORAGE_KEYS.sidebarNavigation,
    STORAGE_KEYS.variationPrefs,
    STORAGE_KEYS.userPreferences,
    STORAGE_KEYS.inboxReadState,
    STORAGE_KEYS.commentSeenState,
    STORAGE_KEYS.filesNavigation,
    STORAGE_KEYS.figmaFramePositions,
  ]) {
    expect(globalThis.localStorage.getItem(key), key).toBeNull();
  }
  expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.previewManifests)).toBeNull();
}

function fakeUser(overrides: Partial<authApi.AuthUser> = {}): authApi.AuthUser {
  return {
    id: "u1",
    email: "a@b.com",
    name: "Alice",
    role: "user",
    avatarUrl: null,
    teamId: null,
    teamName: null,
    teamRole: null,
    ...overrides,
  };
}

function enableNativePush(
  token = "native-token",
  onDeleteToken: () => void = () => {},
  onGetToken: () => void = () => {},
  onOptIn: () => Promise<void> | void = () => {},
): void {
  Object.assign(window, {
    __AWESOMIC_SHELL__: {
      version: 1,
      plugins: [
        { name: "AwesomicShell", version: 1 },
        { name: "OneSignalCapacitor", version: 1 },
      ],
    },
    Capacitor: {
      Plugins: {
        AwesomicShell: { openIOSSettings() {} },
        OneSignalCapacitor: {
          setConsentRequired: async () => {},
          initialize: async () => {},
          setConsentGiven: async () => {},
          getPermission: async () => ({ permission: true }),
          canRequestPermission: async () => ({ canRequest: false }),
          requestPermission: async () => ({ permission: true }),
          getPushSubscriptionId: async () => ({ id: TEST_ONE_SIGNAL_SUBSCRIPTION_ID }),
          getPushSubscriptionToken: async () => {
            onGetToken();
            return { token };
          },
          getPushSubscriptionOptedIn: async () => ({ optedIn: true }),
          optInPushSubscription: async () => onOptIn(),
          optOutPushSubscription: async () => onDeleteToken(),
          addListener: () => ({ remove() {} }),
        },
      },
    },
  });
}

function clearNativePush(): void {
  delete (window as Window & { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  delete (window as Window & { Capacitor?: unknown }).Capacitor;
  nativePush.resetNativePushCoordinatorsForTest();
}

describe("auth-store login", () => {
  let timezoneSync: ReturnType<typeof spyOn>;

  beforeEach(() => {
    resetStore();
    globalThis.localStorage.clear();
    globalThis.sessionStorage.clear();
    replaceSpy.mockClear();
    clearNativePush();
    timezoneSync = spyOn(memoryApi, "syncMemoryRefreshTimezone").mockResolvedValue();
  });
  afterEach(() => {
    resetStore();
    clearNativePush();
    timezoneSync.mockRestore();
  });

  it("sets user + token on successful login and persists token", async () => {
    const spy = spyOn(authApi, "loginApi").mockResolvedValue({
      token: "tok-123",
      user: fakeUser(),
    });

    await useAuthStore.getState().login("a@b.com", "pw");

    const state = useAuthStore.getState();
    expect(state.user?.email).toBe("a@b.com");
    expect(state.token).toBe("tok-123");
    expect(state.isLoading).toBe(false);
    expect(state.error).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("tok-123");
    expect(JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.cachedUser) ?? "null")).toEqual(fakeUser());
    expect(state.accessGeneration).toBe(1);

    spy.mockRestore();
  });

  it("returns the expired session's drafts when the same account signs back in over a social redirect", async () => {
    // A social or Marketplace sign-in returns through a redirect and lands on the
    // app, so `checkSession` is the sign-in path — not `login`. The drafts have to
    // come back here too, or the prompt survives a password sign-in and is lost on
    // the social one.
    const account = fakeUser({ id: "user-a", teamId: "team-a" });
    const draft = "Landing page for the coffee launch";
    useAuthStore.setState({ user: null, token: null });
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, draft);
    globalThis.localStorage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, account.id);
    const spy = spyOn(authApi, "getMeApi").mockResolvedValue({ user: account });

    try {
      await useAuthStore.getState().checkSession();
    } finally {
      spy.mockRestore();
    }

    expect(useAuthStore.getState().user?.id).toBe(account.id);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBe(draft);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.expiredSessionDraftOwner)).toBe(account.id);
  });

  it("does not hand the expired session's drafts to a different account signing in", async () => {
    const previous = fakeUser({ id: "user-a", teamId: "team-a" });
    const stranger = fakeUser({ id: "user-b", teamId: "team-b" });
    useAuthStore.setState({ user: null, token: null });
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "someone else's prompt");
    globalThis.localStorage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, previous.id);
    const spy = spyOn(authApi, "getMeApi").mockResolvedValue({ user: stranger });

    try {
      await useAuthStore.getState().checkSession();
    } finally {
      spy.mockRestore();
    }

    expect(useAuthStore.getState().user?.id).toBe(stranger.id);
    // The other account's prompt waits under its own id: the ordinary key is
    // free for the account that just signed in.
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBeNull();
    expect(parkedDrafts(previous.id)[STORAGE_KEYS.newTaskDraftText]).toBe("someone else's prompt");
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.expiredSessionDraftOwner)).toBe(stranger.id);
  });

  it("leaves no drafts armed for a later sign-in after an explicit sign-out", async () => {
    const account = fakeUser();
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "tok-123");
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "a prompt in progress");
    globalThis.localStorage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, account.id);
    useAuthStore.setState({ user: account, token: "tok-123" });
    const spy = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);

    try {
      await useAuthStore.getState().logout();
    } finally {
      spy.mockRestore();
    }

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.expiredSessionDraftOwner)).toBeNull();
  });

  it("retires Account A warm rows before accepting Account B", async () => {
    const accountA = fakeUser({ id: "user-a", teamId: "team-a", name: "Account A" });
    const accountB = fakeUser({ id: "user-b", teamId: "team-b", name: "Account B" });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "token-a");
    useAuthStore.setState({ user: accountA, token: "token-a" });
    seedWarmUserData();
    const spy = spyOn(authApi, "loginApi").mockResolvedValue({ token: "token-b", user: accountB });
    const originalSetItem = globalThis.localStorage.setItem.bind(globalThis.localStorage);
    let retiredBeforeAccountBToken = false;
    globalThis.localStorage.setItem = (key, value) => {
      if (key === STORAGE_KEYS.authToken && value === "token-b") {
        expectWarmUserDataRetired();
        retiredBeforeAccountBToken = true;
      }
      originalSetItem(key, value);
    };

    try {
      await useAuthStore.getState().login(accountB.email, "pw");
    } finally {
      globalThis.localStorage.setItem = originalSetItem;
    }

    expect(retiredBeforeAccountBToken).toBe(true);
    expectWarmUserDataRetired(false);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("token-b");
    expect(useAuthStore.getState().user?.id).toBe(accountB.id);

    spy.mockRestore();
  });

  it("records error message and rethrows on login failure", async () => {
    const spy = spyOn(authApi, "loginApi").mockRejectedValue(new Error("Bad creds"));

    await expect(useAuthStore.getState().login("a@b.com", "pw")).rejects.toThrow("Bad creds");

    const state = useAuthStore.getState();
    expect(state.error).toBe("Bad creds");
    expect(state.isLoading).toBe(false);
    expect(state.user).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBeNull();

    spy.mockRestore();
  });

  it("keeps the authenticated session when timezone initialization fails", async () => {
    const login = spyOn(authApi, "loginApi").mockResolvedValue({ token: "tok-123", user: fakeUser() });
    timezoneSync.mockRejectedValue(new Error("memory_refresh_timezone_unavailable"));

    await useAuthStore.getState().login("a@b.com", "pw");

    expect(useAuthStore.getState()).toMatchObject({
      user: fakeUser(),
      token: "tok-123",
      isLoading: false,
      error: null,
    });
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("tok-123");
    login.mockRestore();
  });

  it("falls back to a generic error message when the thrown value is not an Error", async () => {
    const spy = spyOn(authApi, "loginApi").mockRejectedValue("boom");
    await expect(useAuthStore.getState().login("x", "y")).rejects.toBe("boom");
    expect(useAuthStore.getState().error).toBe("Login failed");
    spy.mockRestore();
  });

  it("toggles isLoading true during the request", async () => {
    let resolve: (v: authApi.LoginResponse) => void = () => {};
    const spy = spyOn(authApi, "loginApi").mockReturnValue(
      new Promise<authApi.LoginResponse>((r) => {
        resolve = r;
      }),
    );

    const p = useAuthStore.getState().login("a@b.com", "pw");
    expect(useAuthStore.getState().isLoading).toBe(true);
    resolve({ token: "tok-x", user: fakeUser() });
    await p;
    expect(useAuthStore.getState().isLoading).toBe(false);

    spy.mockRestore();
  });
});

describe("auth-store register", () => {
  let timezoneSync: ReturnType<typeof spyOn>;

  beforeEach(() => {
    resetStore();
    globalThis.localStorage.clear();
    globalThis.sessionStorage.clear();
    timezoneSync = spyOn(memoryApi, "syncMemoryRefreshTimezone").mockResolvedValue();
  });
  afterEach(() => timezoneSync.mockRestore());

  it("completes loading without mutating token/user on verify-required response", async () => {
    const spy = spyOn(authApi, "registerApi").mockResolvedValue({
      user: { id: "u2", email: "b@c.com", name: "Bob" },
      message: "ok",
    });

    const result = await useAuthStore.getState().register("Bob", "b@c.com", "pw");

    const state = useAuthStore.getState();
    expect(result).toEqual({ autoLoggedIn: false });
    expect(state.user).toBeNull();
    expect(state.token).toBeNull();
    expect(state.isLoading).toBe(false);

    spy.mockRestore();
  });

  it("auto-logs-in and persists token when register returns a session", async () => {
    const fullUser = {
      id: "u3",
      email: "c@d.com",
      name: "Cara",
      role: "user",
      avatarUrl: null,
      teamId: null,
      teamName: null,
      teamRole: null,
      featureFlags: {},
    };
    const spy = spyOn(authApi, "registerApi").mockResolvedValue({
      token: "session-tok",
      user: fullUser,
    });

    const result = await useAuthStore.getState().register("Cara", "c@d.com", "pw");

    const state = useAuthStore.getState();
    expect(result).toEqual({ autoLoggedIn: true });
    expect(state.user).toEqual(fullUser);
    expect(state.token).toBe("session-tok");
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("session-tok");
    expect(JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.cachedUser) ?? "null")).toEqual(fullUser);

    spy.mockRestore();
  });

  it("captures error and rethrows on registration failure", async () => {
    const spy = spyOn(authApi, "registerApi").mockRejectedValue(new Error("Email in use"));
    await expect(useAuthStore.getState().register("Bob", "b@c.com", "pw")).rejects.toThrow();
    expect(useAuthStore.getState().error).toBe("Email in use");
    spy.mockRestore();
  });
});

describe("auth-store logout", () => {
  beforeEach(() => {
    resetStore();
    globalThis.localStorage.clear();
    globalThis.sessionStorage.clear();
    replaceSpy.mockClear();
    clearNativePush();
  });
  afterEach(() => {
    resetStore();
    clearNativePush();
  });

  it("drops the stashes of a visitor who started signed out, so the next account does not find them", async () => {
    globalThis.localStorage.setItem(
      STORAGE_KEYS.trendsCloneIntent,
      JSON.stringify({ itemId: "trend-1", expiresAt: Date.now() + 60_000 }),
    );
    globalThis.localStorage.setItem(
      STORAGE_KEYS.pendingStartPrompt,
      JSON.stringify({ prompt: "Landing page for my app", expiresAt: Date.now() + 60_000 }),
    );
    useAuthStore.setState({ user: fakeUser(), token: "tok-xyz" });

    const spy = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    await useAuthStore.getState().logout();
    spy.mockRestore();

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.trendsCloneIntent)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.pendingStartPrompt)).toBeNull();
  });

  it("clears user/token and wipes every user-scoped storage key", async () => {
    // Seed a full set of user-scoped keys across both storages so we can prove
    // clearAllSomicStorage() wipes them all — not just the auth token.
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "tok-xyz");
    globalThis.localStorage.setItem(STORAGE_KEYS.activeTask, "task-1");
    globalThis.localStorage.setItem(STORAGE_KEYS.variationPrefs, "{}");
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "hello");
    globalThis.localStorage.setItem(STORAGE_KEYS.projectRailPreferences, "{}");
    globalThis.localStorage.setItem(STORAGE_KEYS.filesNavigation, "{}");
    globalThis.localStorage.setItem(STORAGE_KEYS.userPreferences, "{}");
    globalThis.localStorage.setItem(STORAGE_KEYS.chatWidth, "320"); // UI pref — must survive
    globalThis.localStorage.setItem(STORAGE_KEYS.promptAudioInputDevice, "mic-usb"); // Device pref — must survive
    globalThis.sessionStorage.setItem(STORAGE_KEYS.chat, "[]");
    globalThis.sessionStorage.setItem(STORAGE_KEYS.previewManifests, "{}");
    globalThis.sessionStorage.setItem(`${STORAGE_KEYS.canvasState}:task-1`, "{}");

    useAuthStore.setState({ user: fakeUser(), token: "tok-xyz" });
    useTaskConversationStore.getState().activateTask("task-1", {
      principalKey: "u1:no-team",
      generation: useAuthStore.getState().accessGeneration,
    });

    const spy = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    await useAuthStore.getState().logout();
    spy.mockRestore();

    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().token).toBeNull();
    expect(useAuthStore.getState().accessGeneration).toBe(1);
    expect(useTaskConversationStore.getState().tasks).toEqual({});

    // User-scoped keys: gone.
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.activeTask)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.variationPrefs)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.projectRailPreferences)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.filesNavigation)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.userPreferences)).toBeNull();
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.chat)).toBeNull();
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.previewManifests)).toBeNull();
    expect(globalThis.sessionStorage.getItem(`${STORAGE_KEYS.canvasState}:task-1`)).toBeNull();

    // UI-pref key: survives (machine-level preference).
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.chatWidth)).toBe("320");
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.promptAudioInputDevice)).toBe("mic-usb");

    // Hard redirect invoked to drop in-memory zustand state.
    expect(replaceSpy).toHaveBeenCalledWith("/login");
  });

  it("keeps the once-per-device notification answer through a sign-out", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.taskPushPromptAnswers, JSON.stringify(["u1"]));
    useAuthStore.setState({ user: fakeUser(), token: "tok-xyz" });
    const spy = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    await useAuthStore.getState().logout();
    spy.mockRestore();

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.taskPushPromptAnswers)).toBe(JSON.stringify(["u1"]));
  });

  it("records no notification owner for an account that never turned notifications on", async () => {
    useAuthStore.setState({ user: fakeUser(), token: "tok-xyz" });
    const spy = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    await useAuthStore.getState().logout();
    spy.mockRestore();

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.pushDeviceOwner)).toBeNull();
  });

  it("ignores logoutApi errors and still wipes local state", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "tok-ignore-err");
    useAuthStore.setState({ user: fakeUser(), token: "tok-ignore-err" });

    const spy = spyOn(authApi, "logoutApi").mockRejectedValue(new Error("network"));
    await useAuthStore.getState().logout();
    spy.mockRestore();

    expect(useAuthStore.getState().token).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBeNull();
    expect(replaceSpy).toHaveBeenCalledWith("/login");
  });


  it("sends a sign-out to switch accounts through the web app, which returns it to Studio's login", async () => {
    useAuthStore.setState({ user: fakeUser(), token: "tok-xyz" });
    const signOutUrl =
      "https://app.awesomic.test/logout?return_to=https%3A%2F%2Fstudio.awesomic.test%2Flogin%3Freturn_to%3D%252Fmarketplace%252Ftasks%252FaB3xK9";
    const spy = spyOn(authApi, "logoutApi").mockResolvedValue(signOutUrl);
    await useAuthStore.getState().logout("/marketplace/tasks/aB3xK9");

    expect(spy).toHaveBeenCalledWith("tok-xyz", { returnTo: "/marketplace/tasks/aB3xK9" });
    expect(replaceSpy.mock.calls).toEqual([[signOutUrl]]);
    spy.mockRestore();
  });


  it("signs in again on the page it was given, which the sign-in page then opens", async () => {
    useAuthStore.setState({ user: fakeUser(), token: "tok-xyz" });
    const spy = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    await useAuthStore.getState().logout("/marketplace/tasks/aB3xK9");
    spy.mockRestore();

    expect(replaceSpy).toHaveBeenCalledWith("/login?return_to=%2Fmarketplace%2Ftasks%2FaB3xK9");
    const loginUrl = new URL(String(replaceSpy.mock.calls.at(-1)?.[0]), "https://somic.test");
    expect(postLoginDestinationForDraft(null, loginUrl.searchParams)).toBe("/marketplace/tasks/aB3xK9");
  });

  for (const unsafe of ["//evil.example/x", "/\\evil.example", "https://evil.example/x", "marketplace/tasks/x"]) {
    it(`signs out to plain /login when the way back is not a same-origin path (${unsafe})`, async () => {
      useAuthStore.setState({ user: fakeUser(), token: "tok-xyz" });
      const spy = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
      await useAuthStore.getState().logout(unsafe);
      spy.mockRestore();

      expect(replaceSpy).toHaveBeenCalledWith("/login");
    });
  }

  for (const scenario of ["delete failure", "unsubscribe failure", "logout failure"] as const) {
    it(`runs DELETE → browser unsubscribe → /auth/logout when there is a ${scenario}`, async () => {
      globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "tok-order");
      useAuthStore.setState({ user: fakeUser(), token: "tok-order" });
      const order: string[] = [];
      const cleanup = spyOn(pushSubscription, "unsubscribeFromPush").mockImplementation(async () => {
        order.push("DELETE");
        if (scenario === "delete failure") {
          // The real cleanup contract continues to the browser after a 204-like
          // server failure result, so logout never leaves local authority open.
        }
        order.push("browser unsubscribe");
        return {
          serverDeleted: scenario !== "delete failure",
          browserUnsubscribed: scenario !== "unsubscribe failure",
        };
      });
      const logout = spyOn(authApi, "logoutApi").mockImplementation(async () => {
        order.push("/auth/logout");
        if (scenario === "logout failure") throw new Error("offline");
      });

      await expect(useAuthStore.getState().logout()).resolves.toBeUndefined();

      expect(order).toEqual(["DELETE", "browser unsubscribe", "/auth/logout"]);
      expect(cleanup.mock.calls[0]).toEqual([]);
      expect(useAuthStore.getState().user).toBeNull();
      expect(useAuthStore.getState().token).toBeNull();
      cleanup.mockRestore();
      logout.mockRestore();
    });
  }

  it("awaits best-effort native cleanup before invalidating the session", async () => {
    const order: string[] = [];
    await nativePush.cleanupNativePushBeforeLogout(
      async () => {
        order.push("cleanup");
        throw new Error("offline");
      },
      async () => {
        order.push("logout");
      },
    );
    expect(order).toEqual(["cleanup", "logout"]);
  });

  it("does not read a native token during logout before Studio opt-in", async () => {
    let tokenReads = 0;
    let tokenDeletes = 0;
    enableNativePush(
      "native-token",
      () => tokenDeletes++,
      () => tokenReads++,
    );
    useAuthStore.setState({ user: fakeUser(), token: "native-token", accessGeneration: 1 });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);

    await useAuthStore.getState().logout();

    expect(tokenReads).toBe(0);
    expect(tokenDeletes).toBe(0);
    expect(logout).toHaveBeenCalledTimes(1);
    logout.mockRestore();
  });

  it("retires an in-flight first native bind under the old auth before logout rotates credentials", async () => {
    const events: string[] = [];
    let resolvePost: (() => void) | undefined;
    let markPostStarted: (() => void) | undefined;
    const postStarted = new Promise<void>((resolve) => {
      markPostStarted = resolve;
    });
    const request = spyOn(apiClient, "request").mockImplementation(async (_path, options) => {
      const method = options?.method ?? "GET";
      const auth = globalThis.localStorage.getItem(STORAGE_KEYS.authToken);
      events.push(`${method}:${auth}:${JSON.stringify(options?.body)}`);
      if (method === "POST") {
        markPostStarted?.();
        return new Promise<never>((resolve) => {
          resolvePost = () => resolve(undefined as never);
        });
      }
      return undefined as never;
    });
    enableNativePush("native-apns-token", () => events.push("plugin-opt-out"));
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "old-auth");
    const identity = { userId: "u1", accessGeneration: 1 };
    useAuthStore.setState({ user: fakeUser(), token: "old-auth", accessGeneration: identity.accessGeneration });
    const plugin = nativePush.nativeMessaging();
    if (!plugin) throw new Error("missing OneSignal test bridge");
    await plugin.grantConsent();
    await plugin.optIn();
    const binding = nativePush.reconcileNativePushToken(identity, plugin, false, () => true);
    await postStarted;
    const logout = spyOn(authApi, "logoutApi").mockImplementation(async () => {
      events.push(`/auth/logout:${globalThis.localStorage.getItem(STORAGE_KEYS.authToken)}`);
    });

    const logoutResult = useAuthStore.getState().logout();
    await Promise.resolve();
    expect(useAuthStore.getState().token).toBe("old-auth");
    expect(logout).not.toHaveBeenCalled();

    resolvePost?.();
    await expect(binding).resolves.toBe(false);
    await expect(logoutResult).resolves.toBeUndefined();

    expect(events).toEqual([
      `POST:old-auth:{"token":"${TEST_ONE_SIGNAL_SUBSCRIPTION_ID}","hidePreview":false}`,
      `DELETE:old-auth:{"token":"${TEST_ONE_SIGNAL_SUBSCRIPTION_ID}"}`,
      "plugin-opt-out",
      "/auth/logout:old-auth",
    ]);
    expect(useAuthStore.getState().token).toBeNull();
    request.mockRestore();
    logout.mockRestore();
  });

  it("waits for pre-coordinator native opt-in and opts out before logout rotates credentials", async () => {
    const events: string[] = [];
    let releaseOptIn: (() => void) | undefined;
    let markOptInStarted: (() => void) | undefined;
    const optInStarted = new Promise<void>((resolve) => {
      markOptInStarted = resolve;
    });
    const optInGate = new Promise<void>((resolve) => {
      releaseOptIn = resolve;
    });
    enableNativePush(
      "native-apns-token",
      () => events.push("plugin-opt-out"),
      () => events.push("unexpected-token-read"),
      async () => {
        events.push("plugin-opt-in");
        markOptInStarted?.();
        await optInGate;
      },
    );
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "old-auth");
    const identity = { userId: "u1", accessGeneration: 1 };
    useAuthStore.setState({ user: fakeUser(), token: "old-auth", accessGeneration: identity.accessGeneration });
    const attempt = nativePush.runNativePushEnableAttempt(identity, async () => {
      const plugin = nativePush.nativeMessaging();
      if (!plugin) throw new Error("missing OneSignal test bridge");
      await plugin.grantConsent();
      await plugin.optIn();
      // Simulates identity cancellation before reconciliation creates a coordinator.
    });
    await optInStarted;
    const logout = spyOn(authApi, "logoutApi").mockImplementation(async () => {
      events.push(`/auth/logout:${globalThis.localStorage.getItem(STORAGE_KEYS.authToken)}`);
    });

    const logoutResult = useAuthStore.getState().logout();
    await Promise.resolve();
    expect(useAuthStore.getState().token).toBe("old-auth");
    expect(logout).not.toHaveBeenCalled();

    releaseOptIn?.();
    await expect(attempt).resolves.toBeUndefined();
    await expect(logoutResult).resolves.toBeUndefined();

    expect(events).toEqual(["plugin-opt-in", "plugin-opt-out", "/auth/logout:old-auth"]);
    expect(useAuthStore.getState().token).toBeNull();
    logout.mockRestore();
  });

  it("rejects a late native enable after untouched logout cleanup has started", async () => {
    let tokenReads = 0;
    let pluginOptOuts = 0;
    let operationRuns = 0;
    let releaseLogout: (() => void) | undefined;
    let markLogoutStarted: (() => void) | undefined;
    const logoutStarted = new Promise<void>((resolve) => {
      markLogoutStarted = resolve;
    });
    const logoutGate = new Promise<void>((resolve) => {
      releaseLogout = resolve;
    });
    enableNativePush(
      "native-apns-token",
      () => pluginOptOuts++,
      () => tokenReads++,
    );
    const originalFetch = globalThis.fetch;
    const fetchCalls: string[] = [];
    globalThis.fetch = mock(async (_input, init) => {
      fetchCalls.push(String(init?.method));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "old-auth");
    const identity = { userId: "u1", accessGeneration: 1 };
    useAuthStore.setState({ user: fakeUser(), token: "old-auth", accessGeneration: identity.accessGeneration });
    const logout = spyOn(authApi, "logoutApi").mockImplementation(async () => {
      markLogoutStarted?.();
      await logoutGate;
    });

    const logoutResult = useAuthStore.getState().logout();
    await logoutStarted;
    const lateAttempt = nativePush.runNativePushEnableAttempt(identity, async () => {
      operationRuns += 1;
      const plugin = nativePush.nativeMessaging();
      if (!plugin) throw new Error("missing OneSignal test bridge");
      await plugin.grantConsent();
      await plugin.optIn();
      await nativePush.reconcileNativePushToken(identity, plugin, false, () => true);
    });

    await expect(lateAttempt).rejects.toThrow("Native push identity is closing.");
    await expect(nativePush.enableNativePushIdentity(identity)).rejects.toThrow("Native push identity is closing.");
    expect(operationRuns).toBe(0);
    expect(tokenReads).toBe(0);
    expect(pluginOptOuts).toBe(0);
    expect(fetchCalls).toEqual([]);
    expect(useAuthStore.getState().token).toBe("old-auth");

    releaseLogout?.();
    await expect(logoutResult).resolves.toBeUndefined();
    expect(useAuthStore.getState().token).toBeNull();
    globalThis.fetch = originalFetch;
    logout.mockRestore();
  });
});

describe("auth-store checkSession", () => {
  let timezoneSync: ReturnType<typeof spyOn>;

  beforeEach(() => {
    resetStore();
    globalThis.localStorage.clear();
    globalThis.sessionStorage.clear();
    timezoneSync = spyOn(memoryApi, "syncMemoryRefreshTimezone").mockResolvedValue();
  });
  afterEach(() => timezoneSync.mockRestore());

  it("probes /auth/me regardless of localStorage token and clears state when the session is invalid", async () => {
    // No token in localStorage simulates the SSO cookie-only path arriving
    // without a Bearer: the session lives only in an HttpOnly cookie. The
    // probe is what tells us whether the user is logged in or not.
    useUserPreferencesStore.getState().claimPushSubscriptionForUser("u1");
    seedWarmUserData();
    const spy = spyOn(authApi, "getMeApi").mockRejectedValue(
      new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } }),
    );

    await useAuthStore.getState().checkSession();

    expect(spy).toHaveBeenCalledTimes(1);
    const state = useAuthStore.getState();
    expect(state.user).toBeNull();
    expect(state.token).toBeNull();
    expect(state.isLoading).toBe(false);
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId).toEqual({});
    expectWarmUserDataRetired();

    spy.mockRestore();
  });

  // A Marketplace sync may have claimed the account (signed it out everywhere). `/login` reads this
  // address to send its owner to "Verify your access" instead of a sign-in form that cannot work.
  it("remembers the address of the account whose session ended, never an impersonated one", async () => {
    const spy = spyOn(authApi, "getMeApi").mockRejectedValue(
      new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } }),
    );
    useAuthStore.setState({ user: fakeUser({ email: "owner@acme.test" }), isImpersonating: false });

    await useAuthStore.getState().checkSession();

    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.verifyAccessEmail)).toBe("owner@acme.test");

    globalThis.sessionStorage.clear();
    useAuthStore.setState({ user: fakeUser({ email: "customer@example.test" }), isImpersonating: true });
    await useAuthStore.getState().checkSession();

    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.verifyAccessEmail)).toBeNull();
    spy.mockRestore();
  });

  it("clears a sign-in error once the session resolves", async () => {
    // The 403 from signing in before verifying. Verification then signs the user
    // in from another tab; once this tab finds the session, the message telling
    // them to check their inbox is no longer true and must not come back on the
    // next visit to /login (sign-out does not reset `error`).
    useAuthStore.setState({
      error:
        "Email not verified. We sent a new confirmation link. Check your inbox and spam folder, and use the newest email.",
    });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "session-from-verify-tab");
    const spy = spyOn(authApi, "getMeApi").mockResolvedValue({ user: fakeUser() });

    await useAuthStore.getState().checkSession();

    const state = useAuthStore.getState();
    expect(state.user?.id).toBe("u1");
    expect(state.error).toBeNull();
    spy.mockRestore();
  });

  // Another tab can sign out or switch accounts while this tab's check is in
  // flight. The answer describes the token the check started with, so it must
  // not land over whatever the shared storage holds by then.
  type MeAnswer = Awaited<ReturnType<typeof authApi.getMeApi>>;

  it("drops an answer whose token was signed out in another tab meanwhile", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "token-a");
    let answer!: (value: MeAnswer) => void;
    const spy = spyOn(authApi, "getMeApi").mockReturnValue(new Promise<MeAnswer>((resolve) => (answer = resolve)));

    const check = useAuthStore.getState().checkSession();
    globalThis.localStorage.removeItem(STORAGE_KEYS.authToken);
    answer({ user: fakeUser() });
    await check;

    const state = useAuthStore.getState();
    expect(state.user).toBeNull();
    expect(state.token).toBeNull();
    expect(state.isLoading).toBe(false);
    spy.mockRestore();
  });

  it("drops an answer whose token another tab replaced with a different account", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "token-a");
    let answer!: (value: MeAnswer) => void;
    const spy = spyOn(authApi, "getMeApi").mockReturnValue(new Promise<MeAnswer>((resolve) => (answer = resolve)));

    const check = useAuthStore.getState().checkSession();
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "token-b");
    answer({ user: fakeUser({ id: "u-a" }) });
    await check;

    expect(useAuthStore.getState().user).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("token-b");
    spy.mockRestore();
  });

  it("does not retire the session over a rejection of a token another tab already replaced", async () => {
    useAuthStore.setState({ user: fakeUser(), token: "token-a" });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "token-a");
    let reject!: (error: unknown) => void;
    const spy = spyOn(authApi, "getMeApi").mockReturnValue(new Promise<MeAnswer>((_, fail) => (reject = fail)));

    const check = useAuthStore.getState().checkSession();
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "token-b");
    reject(new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } }));
    await check;

    const state = useAuthStore.getState();
    expect(state.user?.id).toBe("u1");
    expect(state.isLoading).toBe(false);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("token-b");
    spy.mockRestore();
  });

  it("hydrates user from a session cookie when there is no localStorage token (SSO path)", async () => {
    // The OAuth callback lands the browser with an HttpOnly session cookie and
    // no Bearer token in localStorage; /auth/me should still bring the user in.
    const spy = spyOn(authApi, "getMeApi").mockResolvedValue({ user: fakeUser({ email: "sso@z.com" }) });

    await useAuthStore.getState().checkSession();

    const state = useAuthStore.getState();
    expect(state.user?.email).toBe("sso@z.com");
    expect(state.token).toBeNull();
    expect(state.isLoading).toBe(false);

    spy.mockRestore();
  });

  it("retires the previous account's warm data when a new token arrives without a cached principal (dev login-as switch)", async () => {
    // The dev login-as page writes a fresh token and removes the cached user;
    // boot must then treat the session as a principal change and retire every
    // user-scoped row the previous account left behind, exactly like login().
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "switched-token");
    globalThis.localStorage.removeItem(STORAGE_KEYS.cachedUser);
    seedWarmUserData("Previous account");
    const spy = spyOn(authApi, "getMeApi").mockResolvedValue({ user: fakeUser({ email: "next@z.com" }) });
    const originalSetItem = globalThis.localStorage.setItem.bind(globalThis.localStorage);
    let retiredBeforeTokenRewrite = false;
    globalThis.localStorage.setItem = (key, value) => {
      if (key === STORAGE_KEYS.authToken && value === "switched-token") {
        expectWarmUserDataRetired();
        retiredBeforeTokenRewrite = true;
      }
      originalSetItem(key, value);
    };

    try {
      await useAuthStore.getState().checkSession();
    } finally {
      globalThis.localStorage.setItem = originalSetItem;
    }

    expect(retiredBeforeTokenRewrite).toBe(true);
    expectWarmUserDataRetired(false);
    const state = useAuthStore.getState();
    expect(state.user?.email).toBe("next@z.com");
    expect(state.token).toBe("switched-token");
    expect(state.accessGeneration).toBe(1);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("switched-token");

    spy.mockRestore();
  });

  it("hydrates user when the session token is still valid", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "good-tok");
    const spy = spyOn(authApi, "getMeApi").mockResolvedValue({
      user: fakeUser({
        email: "z@z.com",
        agentModelToggles: { providers: { codex: true }, models: { "gpt-6.1-sol": false } },
      }),
    });

    await useAuthStore.getState().checkSession();

    const state = useAuthStore.getState();
    expect(state.user?.email).toBe("z@z.com");
    expect(state.token).toBe("good-tok");
    expect(state.isLoading).toBe(false);
    expect(state.accessGeneration).toBe(1);
    expect(JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.cachedUser) ?? "null")).toEqual(state.user);
    expect(useUserPreferencesStore.getState().modelToggles.models["gpt-6.1-sol"]).toBe(false);

    spy.mockRestore();
  });

  it("keeps the authenticated session when timezone synchronization fails", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "good-tok");
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: fakeUser() });
    timezoneSync.mockRejectedValue(new Error("memory_refresh_timezone_unavailable"));

    await useAuthStore.getState().checkSession();

    expect(useAuthStore.getState()).toMatchObject({
      user: fakeUser(),
      token: "good-tok",
      isLoading: false,
      error: null,
    });
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("good-tok");
    me.mockRestore();
  });

  it("keeps authenticated app readiness blocked until the browser timezone is stored", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "good-tok");
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: fakeUser() });
    let finishTimezoneSync: (() => void) | undefined;
    timezoneSync.mockReturnValue(
      new Promise<void>((resolve) => {
        finishTimezoneSync = resolve;
      }),
    );

    const hydration = useAuthStore.getState().checkSession();
    await Promise.resolve();
    await Promise.resolve();

    expect(timezoneSync).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState()).toMatchObject({ user: null, isLoading: true });
    finishTimezoneSync?.();
    await hydration;
    expect(useAuthStore.getState()).toMatchObject({ user: fakeUser(), token: "good-tok", isLoading: false });

    me.mockRestore();
  });

  it("clears malformed impersonation markers during session hydration", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "user-tok");
    globalThis.sessionStorage.setItem(STORAGE_KEYS.impersonationAdminToken, "not-admin-token");
    globalThis.sessionStorage.setItem(
      STORAGE_KEYS.impersonationAdminUser,
      JSON.stringify({ id: "u2", email: "u2@example.test", name: "User", role: "user" }),
    );
    const spy = spyOn(authApi, "getMeApi").mockResolvedValue({ user: fakeUser(), impersonation: null });

    await useAuthStore.getState().checkSession();

    const state = useAuthStore.getState();
    expect(state.isImpersonating).toBe(false);
    expect(state.impersonator).toBeNull();
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken)).toBeNull();
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminUser)).toBeNull();

    spy.mockRestore();
  });

  it("clears token when the session probe fails (401/expired)", async () => {
    useUserPreferencesStore.getState().claimPushSubscriptionForUser("u1");
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "stale-tok");
    globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify(fakeUser()));
    seedWarmUserData();
    const spy = spyOn(authApi, "getMeApi").mockRejectedValue(
      new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } }),
    );

    await useAuthStore.getState().checkSession();

    const state = useAuthStore.getState();
    expect(state.user).toBeNull();
    expect(state.token).toBeNull();
    expect(state.isLoading).toBe(false);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.cachedUser)).toBeNull();
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId).toEqual({});
    expectWarmUserDataRetired();

    spy.mockRestore();
  });

  it("remembers whose notifications were on through an expired session, so only they get them back", async () => {
    useUserPreferencesStore.getState().claimPushSubscriptionForUser("u1");
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "stale-tok");
    globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify(fakeUser()));
    const spy = spyOn(authApi, "getMeApi").mockRejectedValue(
      new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } }),
    );

    await useAuthStore.getState().checkSession();
    // The sign-in page boots another 401 with no account left to name; it must keep the owner.
    await useAuthStore.getState().checkSession();

    expect(useUserPreferencesStore.getState().pushPreferencesByUserId).toEqual({});
    expect(JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.pushDeviceOwner) ?? "null")).toEqual({
      userId: "u1",
      hidePreview: false,
    });
    spy.mockRestore();
  });

  // A transient answer says nothing about the session: offline, a hung request,
  // a deploy's 5xx after the client's retries, a 403/429 from an edge, or a
  // response body that is not the user payload. None of them may sign the user
  // out or wipe their tabs and drafts.
  for (const transient of [
    { label: "the device is offline", error: () => new TypeError("Failed to fetch") },
    { label: "the request times out", error: () => new DOMException("The operation was aborted", "AbortError") },
    { label: "the server answers 500", error: () => new apiClient.ApiError({ status: 500, body: null }) },
    {
      label: "a gateway answers 502 during a deploy",
      error: () => new apiClient.ApiError({ status: 502, body: null }),
    },
    { label: "an edge answers 403", error: () => new apiClient.ApiError({ status: 403, body: null }) },
    { label: "the API is rate limited", error: () => new apiClient.ApiError({ status: 429, body: null }) },
    {
      label: "the response does not match the schema",
      error: () => new apiClient.ApiError({ kind: "schema_mismatch", status: 200, issues: [], received: {} }),
    },
  ]) {
    it(`keeps the signed-in session and local state when ${transient.label}`, async () => {
      const cachedUser = fakeUser({ teamId: "team-a" });
      globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "good-tok");
      globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify(cachedUser));
      useAuthStore.setState({ user: cachedUser, token: "good-tok", accessGeneration: 3 });
      seedWarmUserData("Same principal");
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const spy = spyOn(authApi, "getMeApi").mockRejectedValue(transient.error());

      await useAuthStore.getState().checkSession();

      expect(useAuthStore.getState()).toMatchObject({
        user: cachedUser,
        token: "good-tok",
        isLoading: false,
        accessGeneration: 3,
      });
      expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("good-tok");
      expect(JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.cachedUser) ?? "null")).toEqual(cachedUser);
      expect(useTaskStore.getState().tasks[0]?.title).toBe("Same principal chat");
      expect(useProjectStore.getState().projects[0]?.name).toBe("Same principal project");
      expect(useComposerPrefillStore.getState().pending["task-a"]).toBe("Account A private prompt");
      expect(globalThis.localStorage.getItem(STORAGE_KEYS.tasks)).not.toBeNull();
      spy.mockRestore();
      warn.mockRestore();
    });
  }

  it("keeps the token and local state when a transient failure meets a cold start", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "good-tok");
    useAuthStore.setState({ user: null, token: "good-tok" });
    seedWarmUserData("Same principal");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const spy = spyOn(authApi, "getMeApi").mockRejectedValue(new TypeError("Failed to fetch"));

    await useAuthStore.getState().checkSession();

    expect(useAuthStore.getState()).toMatchObject({ user: null, token: "good-tok", isLoading: false });
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("good-tok");
    expect(useTaskStore.getState().tasks[0]?.title).toBe("Same principal chat");
    spy.mockRestore();
    warn.mockRestore();
  });

  for (const malformedCache of [
    { label: "corrupt JSON", value: "{broken" },
    { label: "a wrong-shaped object", value: JSON.stringify({ ...fakeUser(), id: 42 }) },
  ]) {
    it(`clears ${malformedCache.label} and starts on the loading path`, async () => {
      globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "cached-token");
      globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, malformedCache.value);
      const modulePath = `../auth-store.ts?malformed-cache-${cacheModuleSequence++}`;
      const { useAuthStore: cachedAuthStore } = await import(modulePath);

      const state = cachedAuthStore.getState();
      expect(state.user).toBeNull();
      expect(state.token).toBe("cached-token");
      expect(state.isLoading).toBe(true);
      expect(globalThis.localStorage.getItem(STORAGE_KEYS.cachedUser)).toBeNull();
    });
  }

  it("starts warm with the team logo, so an offline cold start keeps the team branding", async () => {
    const cachedUser = fakeUser({ teamId: "team-a", teamLogoUrl: "/api/teams/team-a/logo?v=1" });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "cached-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify(cachedUser));
    const modulePath = `../auth-store.ts?team-logo-${cacheModuleSequence++}`;
    const { useAuthStore: cachedAuthStore } = await import(modulePath);

    expect(cachedAuthStore.getState().user?.teamLogoUrl).toBe("/api/teams/team-a/logo?v=1");
  });

  it("never starts with Video Studio on from the cached user: only a live answer from the server turns it on", async () => {
    const cachedUser = fakeUser({ teamId: "team-a", videoStudioEnabled: true });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "cached-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify(cachedUser));
    const modulePath = `../auth-store.ts?video-studio-${cacheModuleSequence++}`;
    const { useAuthStore: cachedAuthStore } = await import(modulePath);

    expect(cachedAuthStore.getState().user?.id).toBe("u1");
    expect(cachedAuthStore.getState().user?.videoStudioEnabled).toBeUndefined();
    expect(isVideoStudioEnabled()).toBe(false);
  });

  it("hands the server's Video Studio answer to the availability module for every user it holds", () => {
    expect(isVideoStudioEnabled()).toBe(false);

    useAuthStore.setState({ user: fakeUser({ videoStudioEnabled: true }), token: "token" });
    expect(isVideoStudioEnabled()).toBe(true);

    // Not sent, false and signed out are all off.
    useAuthStore.setState({ user: fakeUser(), token: "token" });
    expect(isVideoStudioEnabled()).toBe(false);
    useAuthStore.setState({ user: fakeUser({ videoStudioEnabled: true }) });
    useAuthStore.setState({ user: fakeUser({ videoStudioEnabled: false }) });
    expect(isVideoStudioEnabled()).toBe(false);
    useAuthStore.setState({ user: fakeUser({ videoStudioEnabled: true }) });
    useAuthStore.setState({ user: null, token: null });
    expect(isVideoStudioEnabled()).toBe(false);
  });

  it("keeps the Video Studio answer a profile save does not carry, and drops it for another account", () => {
    useAuthStore.setState({ user: fakeUser({ teamId: "team-a", videoStudioEnabled: true }), token: "token" });

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-a", name: "After" }));
    expect(useAuthStore.getState().user?.videoStudioEnabled).toBe(true);
    expect(isVideoStudioEnabled()).toBe(true);

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-a", videoStudioEnabled: false }));
    expect(useAuthStore.getState().user?.videoStudioEnabled).toBe(false);
    expect(isVideoStudioEnabled()).toBe(false);

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-a", videoStudioEnabled: true }));
    useAuthStore.getState().setUser(fakeUser({ id: "u2", teamId: "team-a" }));
    expect(useAuthStore.getState().user?.videoStudioEnabled).toBeUndefined();
    expect(isVideoStudioEnabled()).toBe(false);
  });

  it("keeps the feature flags a profile save does not carry, so Chats stays in the rail", async () => {
    const { isChatV1Enabled } = await import("../../lib/chat-v1");
    useAuthStore.setState({ user: fakeUser({ teamId: "team-a", featureFlags: { chat_v1: true } }), token: "token" });

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-a", name: "After" }));
    expect(isChatV1Enabled(useAuthStore.getState().user)).toBe(true);

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-a", featureFlags: {} }));
    expect(isChatV1Enabled(useAuthStore.getState().user)).toBe(false);

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-a", featureFlags: { chat_v1: true } }));
    useAuthStore.getState().setUser(fakeUser({ id: "u2", teamId: "team-a" }));
    expect(useAuthStore.getState().user?.featureFlags).toBeUndefined();
  });

  it("starts warm from the sparse model-toggle shape the server sends by default", async () => {
    // `users.agent_model_toggles` defaults to `{"providers":{},"models":{}}`:
    // a missing provider means enabled. Rejecting it dropped the cached user on
    // every load for anyone who never disabled a provider.
    const cachedUser = fakeUser({
      teamId: "team-a",
      agentModelToggles: { providers: { codex: false }, models: {} } as authApi.AuthUser["agentModelToggles"],
    });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "cached-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify(cachedUser));
    const modulePath = `../auth-store.ts?sparse-toggles-${cacheModuleSequence++}`;
    const { useAuthStore: cachedAuthStore } = await import(modulePath);

    // Boot always holds the guard on the /auth/me probe; the cached user is
    // still accepted, so the sparse toggle shape must survive the parse.
    expect(cachedAuthStore.getState()).toMatchObject({ token: "cached-token", isLoading: true });
    expect(cachedAuthStore.getState().user?.agentModelToggles).toEqual({
      providers: { claude: true, codex: false, opencode: true, cursor: true },
      models: {},
    });
  });

  it("keeps local state when a cache the schema no longer accepts names the same principal", async () => {
    // A future release may change the cached-user shape. The account is still
    // identifiable, so revalidation must not mistake it for somebody else.
    const cachedUser = fakeUser({ teamId: "team-a" });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "cached-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify({ ...cachedUser, role: "superadmin" }));
    seedWarmUserData("Same principal");
    const modulePath = `../auth-store.ts?principal-only-cache-${cacheModuleSequence++}`;
    const { useAuthStore: cachedAuthStore } = await import(modulePath);
    expect(cachedAuthStore.getState()).toMatchObject({ user: null, isLoading: true });
    const spy = spyOn(authApi, "getMeApi").mockResolvedValue({ user: cachedUser });

    await cachedAuthStore.getState().checkSession();

    expect(cachedAuthStore.getState()).toMatchObject({ user: cachedUser, token: "cached-token", isLoading: false });
    expect(useTaskStore.getState().tasks[0]?.title).toBe("Same principal chat");
    expect(useProjectStore.getState().projects[0]?.name).toBe("Same principal project");
    expect(useComposerPrefillStore.getState().pending["task-a"]).toBe("Account A private prompt");
    spy.mockRestore();
  });

  it("still retires local state when an unparseable cache names a different principal", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "cached-token");
    globalThis.localStorage.setItem(
      STORAGE_KEYS.cachedUser,
      JSON.stringify({ ...fakeUser({ id: "user-a", teamId: "team-a" }), role: "superadmin" }),
    );
    seedWarmUserData();
    const modulePath = `../auth-store.ts?other-principal-cache-${cacheModuleSequence++}`;
    const { useAuthStore: cachedAuthStore } = await import(modulePath);
    const spy = spyOn(authApi, "getMeApi").mockResolvedValue({ user: fakeUser({ id: "user-b", teamId: "team-a" }) });

    await cachedAuthStore.getState().checkSession();

    expect(cachedAuthStore.getState().user?.id).toBe("user-b");
    expectWarmUserDataRetired(false);
    spy.mockRestore();
  });

  it("keeps the account onboarding flags warm and never retires the principal over a malformed value", async () => {
    const welcome = { status: "done", at: "2026-09-24T10:00:00.000Z" };
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "cached-token");
    globalThis.localStorage.setItem(
      STORAGE_KEYS.cachedUser,
      JSON.stringify({ ...fakeUser(), onboarding: { welcome, tourNew: { status: "later" } } }),
    );
    const { useAuthStore: warmStore } = await import(`../auth-store.ts?onboarding-${cacheModuleSequence++}`);
    expect(warmStore.getState().user?.onboarding).toEqual({ welcome });

    globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify({ ...fakeUser(), onboarding: "broken" }));
    const { useAuthStore: brokenStore } = await import(`../auth-store.ts?onboarding-${cacheModuleSequence++}`);
    expect(brokenStore.getState().user?.id).toBe(fakeUser().id);
    expect(brokenStore.getState().user?.onboarding).toBeUndefined();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.cachedUser)).not.toBeNull();
  });

  it("starts warm from a cached principal and does not rotate access after matching revalidation", async () => {
    const cachedUser = fakeUser({ teamId: "team-a" });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "cached-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify(cachedUser));
    seedWarmUserData("Same principal");
    const spy = spyOn(authApi, "getMeApi").mockResolvedValue({ user: { ...cachedUser, name: "Fresh name" } });
    const modulePath = `../auth-store.ts?cached-user-init-${Date.now()}`;
    const { useAuthStore: cachedAuthStore } = await import(modulePath);

    expect(cachedAuthStore.getState().user).toEqual(cachedUser);
    expect(cachedAuthStore.getState().token).toBe("cached-token");
    expect(cachedAuthStore.getState().isLoading).toBe(true);

    await cachedAuthStore.getState().checkSession();

    expect(cachedAuthStore.getState().user?.name).toBe("Fresh name");
    expect(cachedAuthStore.getState().accessGeneration).toBe(0);
    expect(useProjectStore.getState().projects[0]?.name).toBe("Same principal project");
    expect(useTaskStore.getState().tasks[0]?.title).toBe("Same principal chat");
    expect(useSidebarNavigationStore.getState().projects[0]?.name).toBe("Same principal project");
    expect(useProjectFavoritesStore.getState().favoriteProjectIds).toEqual(["project-a"]);
    expect(useUserPreferencesStore.getState().agentModelByTask).toEqual({ "task-a": "gpt-6.1-sol" });
    expect(useVariationStore.getState().completedVariations["run-a"]?.[0]?.creativeDirection).toBe("Same principal");
    expect(useInboxReadStore.getState().readAt["task-a"]).toBe("2026-08-30T12:00:00.000Z");
    expect(useCommentSeenStore.getState().seenAt["task-a"]).toBe("2026-08-30T12:00:00.000Z");
    expect(useFilesNavStore.getState().location?.projectId).toBe("project-a");
    expect(useFigmaFramePositionsStore.getState().positionsByKey["project-a:frame-a"]).toEqual({ x: 10, y: 20 });
    expect(useComposerPrefillStore.getState().pending["task-a"]).toBe("Account A private prompt");
    spy.mockRestore();
  });
});

describe("auth-store impersonation", () => {
  beforeEach(() => {
    resetStore();
    globalThis.localStorage.clear();
    globalThis.sessionStorage.clear();
    replaceSpy.mockClear();
    clearNativePush();
  });
  afterEach(() => {
    resetStore();
    clearNativePush();
  });

  it("restores only a valid admin token when stopping impersonation", async () => {
    const admin = fakeUser({ id: "admin", email: "admin@example.test", name: "Admin", role: "admin" });
    const target = fakeUser({ id: "target", email: "target@example.test", name: "Target", role: "user" });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "target-token");
    globalThis.sessionStorage.setItem(STORAGE_KEYS.impersonationAdminToken, "admin-token");
    globalThis.sessionStorage.setItem(
      STORAGE_KEYS.impersonationAdminUser,
      JSON.stringify({ id: admin.id, email: admin.email, name: admin.name, role: "admin" }),
    );
    useAuthStore.setState({
      user: target,
      token: "target-token",
      isLoading: false,
      isImpersonating: true,
      impersonator: { id: admin.id, email: admin.email, name: admin.name },
    });
    const logoutSpy = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    const meSpy = spyOn(authApi, "getMeApi").mockResolvedValue({ user: admin });

    await useAuthStore.getState().stopImpersonating();

    const state = useAuthStore.getState();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("admin-token");
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken)).toBeNull();
    expect(state.user?.id).toBe(admin.id);
    expect(state.isImpersonating).toBe(false);
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");

    logoutSpy.mockRestore();
    meSpy.mockRestore();
  });

  it("cleans up terminal auth state when the replacement token does not hydrate as an admin", async () => {
    const target = fakeUser({ id: "target", email: "target@example.test", name: "Target", role: "user" });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "target-token");
    globalThis.sessionStorage.setItem(STORAGE_KEYS.impersonationAdminToken, "member-token");
    globalThis.sessionStorage.setItem(
      STORAGE_KEYS.impersonationAdminUser,
      JSON.stringify({ id: "admin", email: "admin@example.test", name: "Admin", role: "admin" }),
    );
    useAuthStore.setState({
      user: target,
      token: "target-token",
      isLoading: false,
      isImpersonating: true,
      impersonator: { id: "admin", email: "admin@example.test", name: "Admin" },
    });
    const logoutSpy = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    const meSpy = spyOn(authApi, "getMeApi").mockResolvedValue({ user: fakeUser({ id: "member", role: "user" }) });

    await useAuthStore.getState().stopImpersonating();

    const state = useAuthStore.getState();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBeNull();
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken)).toBeNull();
    expect(state.user).toBeNull();
    expect(state.isImpersonating).toBe(false);
    expect(state.error).toBe("Stored admin session is invalid");
    expect(replaceSpy).not.toHaveBeenCalled();

    logoutSpy.mockRestore();
    meSpy.mockRestore();
  });

  it("does not restore stale impersonated credentials when admin hydration rejects after target logout", async () => {
    const target = fakeUser({ id: "target", email: "target@example.test", name: "Target", role: "user" });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "target-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.activeTask, "target-task");
    globalThis.sessionStorage.setItem(STORAGE_KEYS.chat, "target-chat");
    globalThis.sessionStorage.setItem(STORAGE_KEYS.impersonationAdminToken, "admin-token");
    globalThis.sessionStorage.setItem(
      STORAGE_KEYS.impersonationAdminUser,
      JSON.stringify({ id: "admin", email: "admin@example.test", name: "Admin", role: "admin" }),
    );
    useAuthStore.setState({
      user: target,
      token: "target-token",
      isLoading: false,
      isImpersonating: true,
      impersonator: { id: "admin", email: "admin@example.test", name: "Admin" },
    });
    const logoutSpy = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    const meSpy = spyOn(authApi, "getMeApi").mockRejectedValue(new Error("admin session expired"));

    await useAuthStore.getState().stopImpersonating();

    const state = useAuthStore.getState();
    expect(logoutSpy).toHaveBeenCalledTimes(1);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.activeTask)).toBeNull();
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.chat)).toBeNull();
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken)).toBeNull();
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminUser)).toBeNull();
    expect(state.user).toBeNull();
    expect(state.token).toBeNull();
    expect(state.isImpersonating).toBe(false);
    expect(state.impersonator).toBeNull();
    expect(state.error).toBe("admin session expired");
    expect(replaceSpy).not.toHaveBeenCalled();

    logoutSpy.mockRestore();
    meSpy.mockRestore();
  });

  it("keeps impersonated credentials unchanged but invalidates the native token when server retirement rejects", async () => {
    const target = fakeUser({ id: "target" });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "target-token");
    globalThis.sessionStorage.setItem(STORAGE_KEYS.impersonationAdminToken, "admin-token");
    globalThis.sessionStorage.setItem(
      STORAGE_KEYS.impersonationAdminUser,
      JSON.stringify({ id: "admin", email: "admin@example.test", name: "Admin", role: "admin" }),
    );
    useAuthStore.setState({ user: target, token: "target-token", isImpersonating: true, accessGeneration: 6 });
    useUserPreferencesStore.getState().claimPushSubscriptionForUser(target.id);
    let pluginDeletes = 0;
    enableNativePush("shared-token", () => pluginDeletes++);
    const request = spyOn(apiClient, "request").mockRejectedValue(new Error("DELETE rejected"));

    await useAuthStore.getState().stopImpersonating();

    expect(useAuthStore.getState().user?.id).toBe(target.id);
    expect(useAuthStore.getState().token).toBe("target-token");
    expect(useAuthStore.getState().isImpersonating).toBe(true);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("target-token");
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken)).toBe("admin-token");
    expect(pluginDeletes).toBe(1);
    request.mockRestore();
  });
});

describe("auth-store account deletion", () => {
  beforeEach(() => {
    resetStore();
    globalThis.localStorage.clear();
    globalThis.sessionStorage.clear();
    replaceSpy.mockClear();
    clearNativePush();
    const user = fakeUser();
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "delete-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.cachedUser, JSON.stringify(user));
    useAuthStore.setState({ user, token: "delete-token", accessGeneration: 4 });
    useUserPreferencesStore.getState().claimPushSubscriptionForUser(user.id);
  });

  afterEach(() => {
    resetStore();
    clearNativePush();
    mock.restore();
  });

  it("retires push before confirmation, restores it after a wrong password, and keeps the account signed in", async () => {
    const events: string[] = [];
    const retirePush = spyOn(pushSubscription, "unsubscribeFromPush").mockImplementation(async () => {
      events.push("retire-push");
      return { serverDeleted: true, browserUnsubscribed: true };
    });
    spyOn(authApi, "confirmAccountDeletionApi").mockImplementation(async () => {
      events.push("confirm");
      throw new apiClient.ApiError({
        status: 401,
        body: { error: "wrong_password", message: "The current password is incorrect." },
      });
    });
    spyOn(pushSubscription, "subscribeToPush").mockImplementation(async () => {
      events.push("restore-push");
    });

    const result = await useAuthStore.getState().deleteAccount("preview-id", "bad-password");

    expect(events).toEqual(["retire-push", "confirm", "restore-push"]);
    expect(retirePush).toHaveBeenCalledWith({ preserveClientOnServerFailure: true });
    expect(result).toEqual({
      accepted: false,
      failure: { code: "wrong_password", message: "The current password is incorrect." },
    });
    expect(useAuthStore.getState().user?.id).toBe("u1");
    expect(useAuthStore.getState().token).toBe("delete-token");
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it("confirms after partial browser retirement and restores notifications after a real rejection", async () => {
    const events: string[] = [];
    spyOn(pushSubscription, "unsubscribeFromPush").mockImplementation(async () => {
      events.push("retire-push-partial");
      return { serverDeleted: false, browserUnsubscribed: false };
    });
    spyOn(authApi, "confirmAccountDeletionApi").mockImplementation(async () => {
      events.push("confirm");
      throw new apiClient.ApiError({
        status: 401,
        body: { error: "wrong_password", message: "The current password is incorrect." },
      });
    });
    spyOn(pushSubscription, "subscribeToPush").mockImplementation(async () => {
      events.push("restore-push");
    });

    const result = await useAuthStore.getState().deleteAccount("preview-id", "password");

    expect(events).toEqual(["retire-push-partial", "confirm", "restore-push"]);
    expect(result).toEqual({
      accepted: false,
      failure: { code: "wrong_password", message: "The current password is incorrect." },
    });
    expect(useAuthStore.getState().user?.id).toBe("u1");
  });

  it("confirms after failed native retirement and restores the token after a real rejection", async () => {
    const events: string[] = [];
    enableNativePush(
      TEST_ONE_SIGNAL_SUBSCRIPTION_ID,
      () => events.push("native-delete"),
      () => events.push("native-read"),
      () => events.push("native-opt-in"),
    );
    let deleteAttempts = 0;
    spyOn(apiClient, "request").mockImplementation(async (_path, options) => {
      if (options?.method === "DELETE") {
        deleteAttempts += 1;
        events.push(`server-delete-${deleteAttempts}`);
        if (deleteAttempts === 1) throw new Error("server offline");
      } else if (options?.method === "POST") {
        events.push("server-bind");
      }
      return undefined as never;
    });
    spyOn(authApi, "confirmAccountDeletionApi").mockImplementation(async () => {
      events.push("confirm");
      throw new apiClient.ApiError({
        status: 401,
        body: { error: "wrong_password", message: "The current password is incorrect." },
      });
    });

    const result = await useAuthStore.getState().deleteAccount("preview-id", "bad-password");

    expect(result).toEqual({
      accepted: false,
      failure: { code: "wrong_password", message: "The current password is incorrect." },
    });
    expect(events).toEqual([
      "native-read",
      "server-delete-1",
      "confirm",
      "native-read",
      "server-delete-2",
      "native-delete",
      "native-opt-in",
      "native-read",
      "server-bind",
    ]);
    expect(useAuthStore.getState().user?.id).toBe("u1");
  });

  it("surfaces notification restoration failure without clearing the usable account", async () => {
    spyOn(pushSubscription, "unsubscribeFromPush").mockResolvedValue({
      serverDeleted: true,
      browserUnsubscribed: true,
    });
    spyOn(authApi, "confirmAccountDeletionApi").mockRejectedValue(
      new apiClient.ApiError({
        status: 401,
        body: { error: "wrong_password", message: "The current password is incorrect." },
      }),
    );
    spyOn(pushSubscription, "subscribeToPush").mockRejectedValue(new Error("push service unavailable"));

    const result = await useAuthStore.getState().deleteAccount("preview-id", "bad-password");

    expect(result).toEqual({
      accepted: false,
      failure: {
        code: "notification_restore_failed",
        message:
          "Deletion did not start, but notifications could not be restored. Re-enable notifications and try again.",
      },
    });
    expect(useAuthStore.getState().user?.id).toBe("u1");
    expect(useAuthStore.getState().token).toBe("delete-token");
  });

  it("recovers a lost confirmation response from the receipt and never calls normal logout", async () => {
    spyOn(pushSubscription, "unsubscribeFromPush").mockResolvedValue({
      serverDeleted: true,
      browserUnsubscribed: true,
    });
    spyOn(authApi, "confirmAccountDeletionApi").mockRejectedValue(new Error("connection closed"));
    spyOn(authApi, "getAccountDeletionStatusApi").mockResolvedValue({ status: "in_progress" });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);

    const result = await useAuthStore.getState().deleteAccount("preview-id", "password");

    expect(result).toEqual({ accepted: true });
    expect(logout).not.toHaveBeenCalled();
    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().token).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBeNull();
    expect(replaceSpy).toHaveBeenCalledWith("/account-deletion/status");
  });

  it("uses signed-out status recovery when confirmation and its follow-up probe are both inconclusive", async () => {
    spyOn(pushSubscription, "unsubscribeFromPush").mockResolvedValue({
      serverDeleted: true,
      browserUnsubscribed: true,
    });
    spyOn(authApi, "confirmAccountDeletionApi").mockRejectedValue(new Error("request timed out"));
    const status = spyOn(authApi, "getAccountDeletionStatusApi").mockRejectedValue(new Error("still offline"));
    const restore = spyOn(pushSubscription, "subscribeToPush").mockResolvedValue(undefined);

    const result = await useAuthStore.getState().deleteAccount("preview-id", "password");

    expect(result).toEqual({ accepted: true });
    expect(status).toHaveBeenCalledTimes(1);
    expect(restore).not.toHaveBeenCalled();
    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().token).toBeNull();
    expect(replaceSpy).toHaveBeenCalledWith("/account-deletion/status");
  });
});

describe("auth-store clearError", () => {
  beforeEach(() => resetStore());

  it("clears the error field without touching user/token", () => {
    useAuthStore.setState({ error: "something broke", user: fakeUser(), token: "t" });
    useAuthStore.getState().clearError();
    const state = useAuthStore.getState();
    expect(state.error).toBeNull();
    expect(state.user?.email).toBe("a@b.com");
    expect(state.token).toBe("t");
  });
});

describe("auth-store access generation", () => {
  beforeEach(() => {
    resetStore();
    globalThis.localStorage.clear();
    globalThis.sessionStorage.clear();
  });

  it("increments and clears protected task caches when team access changes", () => {
    useAuthStore.setState({
      user: fakeUser({ teamId: "team-a" }),
      token: "token",
      accessGeneration: 4,
    });
    useTaskConversationStore.getState().activateTask("task-1", {
      principalKey: "u1:team-a",
      generation: 4,
    });

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-b" }));

    expect(useAuthStore.getState().accessGeneration).toBe(5);
    expect(useTaskConversationStore.getState().tasks).toEqual({});
  });

  it("keeps the team allowlists a profile save does not carry, for the same person and team", () => {
    // PATCH /auth/me and the avatar routes return the user without the team
    // allowlists; absent means "not sent", never "no restriction".
    const allowlists = {
      teamAllowedAgentModels: ["gpt-6.1-sol"],
      teamAllowedImageModels: [],
      teamAllowedVideoModels: null,
    };
    useAuthStore.setState({ user: fakeUser({ teamId: "team-a", ...allowlists }), token: "token" });

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-a", name: "After" }));
    expect(useAuthStore.getState().user).toMatchObject({ name: "After", ...allowlists });

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-a", teamAllowedAgentModels: null }));
    expect(useAuthStore.getState().user?.teamAllowedAgentModels).toBeNull();

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-b" }));
    expect(useAuthStore.getState().user?.teamAllowedImageModels).toBeUndefined();
  });

  it("keeps the team logo a profile save does not carry, and never leaks it to another team", () => {
    const logo = "/api/teams/team-a/logo?v=1";
    useAuthStore.setState({ user: fakeUser({ teamId: "team-a", teamLogoUrl: logo }), token: "token" });

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-a", name: "After" }));
    expect(useAuthStore.getState().user?.teamLogoUrl).toBe(logo);

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-a", teamLogoUrl: null }));
    expect(useAuthStore.getState().user?.teamLogoUrl).toBeNull();

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-a", teamLogoUrl: logo }));
    useAuthStore.getState().setUser(fakeUser({ teamId: "team-b" }));
    expect(useAuthStore.getState().user?.teamLogoUrl).toBeUndefined();
  });

  it("does not rotate access generation for profile-only user updates", () => {
    useAuthStore.setState({
      user: fakeUser({ teamId: "team-a", name: "Before" }),
      token: "token",
      accessGeneration: 7,
    });

    useAuthStore.getState().setUser(fakeUser({ teamId: "team-a", name: "After" }));

    expect(useAuthStore.getState().accessGeneration).toBe(7);
  });

  it("keeps opt-in and hide-preview state isolated across principals", () => {
    useUserPreferencesStore.getState().setPushHidePreview("user-a", true);
    useUserPreferencesStore.getState().claimPushSubscriptionForUser("user-a");
    useUserPreferencesStore.getState().setPushHidePreview("user-b", false);

    expect(pushPreferenceForUser(useUserPreferencesStore.getState().pushPreferencesByUserId, "user-a")).toEqual({
      hidePreview: true,
      optedIn: true,
    });
    expect(pushPreferenceForUser(useUserPreferencesStore.getState().pushPreferencesByUserId, "user-b")).toEqual({
      hidePreview: false,
      optedIn: false,
    });
  });

  it("rotates access generation when the token changes for the same user and team", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "refreshed-token");
    useAuthStore.setState({
      user: fakeUser({ teamId: "team-a" }),
      token: "old-token",
      accessGeneration: 8,
    });
    useUserPreferencesStore.getState().setPushHidePreview("u1", true);
    useUserPreferencesStore.getState().claimPushSubscriptionForUser("u1");
    const spy = spyOn(authApi, "getMeApi").mockResolvedValue({
      user: fakeUser({ teamId: "team-a" }),
    });
    const timezoneSync = spyOn(memoryApi, "syncMemoryRefreshTimezone").mockResolvedValue();

    await useAuthStore.getState().checkSession();

    expect(useAuthStore.getState().accessGeneration).toBe(9);
    expect(pushPreferenceForUser(useUserPreferencesStore.getState().pushPreferencesByUserId, "u1")).toEqual({
      hidePreview: true,
      optedIn: true,
    });
    timezoneSync.mockRestore();
    spy.mockRestore();
  });
});

describe("auth-store revalidateSession", () => {
  beforeEach(resetStore);
  /**
   * The reason this action exists. `checkSession` raises `isLoading` while it
   * runs, and `StudioRootShell` renders a spinner instead of `<Outlet/>` for as
   * long as that flag is set — so using it as a background probe unmounts the
   * whole app on every tab return. Open dialogs, scroll position and uploads in
   * flight all go with it, several times a day, to learn the session was fine.
   */
  it("never raises isLoading, so a returning tab does not remount the app", async () => {
    const account = fakeUser({ id: "user-a", teamId: "team-a" });
    useAuthStore.setState({ user: account, token: "live-token", isLoading: false });
    const before = useAuthStore.getState();
    let loadingDuringCall: boolean | undefined;
    const spy = spyOn(authApi, "getMeApi").mockImplementation(async () => {
      loadingDuringCall = useAuthStore.getState().isLoading;
      return { user: account };
    });

    try {
      await useAuthStore.getState().revalidateSession();
    } finally {
      spy.mockRestore();
    }

    expect(loadingDuringCall).toBe(false);
    expect(useAuthStore.getState().isLoading).toBe(false);
    // A live session is the expected case: nothing about the mounted app moves.
    expect(useAuthStore.getState().user?.id).toBe(account.id);
    expect(useAuthStore.getState().token).toBe("live-token");
    expect(useAuthStore.getState().accessGeneration).toBe(before.accessGeneration);
  });

  it("retires the session when the server rejects it, so the user is sent to sign-in", async () => {
    const account = fakeUser({ id: "user-a", teamId: "team-a" });
    useAuthStore.setState({ user: account, token: "expired-token" });
    const spy = spyOn(authApi, "getMeApi").mockRejectedValue(
      new apiClient.ApiError({ status: 401, body: { message: "Authentication required" } }),
    );

    try {
      await useAuthStore.getState().revalidateSession();
    } finally {
      spy.mockRestore();
    }

    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().token).toBeNull();
  });

  it("keeps the whole session when the probe fails for a reason that is not the session", async () => {
    const account = fakeUser({ id: "user-a", teamId: "team-a" });
    useAuthStore.setState({ user: account, token: "live-token" });
    const spy = spyOn(authApi, "getMeApi").mockRejectedValue(new Error("network down"));

    try {
      await useAuthStore.getState().revalidateSession();
    } finally {
      spy.mockRestore();
    }

    expect(useAuthStore.getState().user?.id).toBe(account.id);
    expect(useAuthStore.getState().token).toBe("live-token");
  });
});

describe("auth-store adoptLoginResponse (password and QR sign-in share it)", () => {
  let timezoneSync: ReturnType<typeof spyOn>;
  beforeEach(() => {
    resetStore();
    timezoneSync = spyOn(memoryApi, "syncMemoryRefreshTimezone").mockResolvedValue();
  });
  afterEach(() => {
    timezoneSync.mockRestore();
    resetStore();
  });

  it("leaves the store exactly as a password sign-in does", async () => {
    const user = fakeUser({ id: "user-q", teamId: "team-q" });
    const spy = spyOn(authApi, "loginApi").mockResolvedValue({ token: "pw-token", user });
    await useAuthStore.getState().login("a@b.com", "pw");
    const viaPassword = { ...useAuthStore.getState() };
    spy.mockRestore();

    resetStore();
    await useAuthStore.getState().adoptLoginResponse({ token: "pw-token", user });
    const viaQr = useAuthStore.getState();

    expect(viaQr.user).toEqual(viaPassword.user);
    expect(viaQr.token).toBe(viaPassword.token);
    expect(viaQr.error).toBeNull();
    expect(viaQr.isLoading).toBe(false);
    expect(viaQr.accessGeneration).toBe(viaPassword.accessGeneration);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("pw-token");
    expect(JSON.parse(globalThis.localStorage.getItem(STORAGE_KEYS.cachedUser) ?? "null")).toEqual(user);
  });

  it("retires the previous account's warm state when a QR sign-in switches accounts", async () => {
    const previous = fakeUser({ id: "user-a", teamId: "team-a" });
    const next = fakeUser({ id: "user-b", teamId: "team-b", email: "b@b.com" });
    useAuthStore.setState({ user: previous, token: "a-token", accessGeneration: 3 });
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "Account A's unsent prompt");

    await useAuthStore.getState().adoptLoginResponse({ token: "b-token", user: next });

    expect(useAuthStore.getState().user?.id).toBe("user-b");
    expect(useAuthStore.getState().accessGeneration).toBe(4);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("b-token");
  });

  it("ends a session it could not keep instead of leaving the browser half-signed-in", async () => {
    const setItem = spyOn(globalThis.localStorage, "setItem").mockImplementation(() => {
      throw new Error("Storage is full");
    });
    try {
      await expect(useAuthStore.getState().adoptLoginResponse({ token: "t", user: fakeUser() })).rejects.toThrow(
        "Storage is full",
      );
    } finally {
      setItem.mockRestore();
    }
    const state = useAuthStore.getState();
    expect(state.user).toBeNull();
    expect(state.token).toBeNull();
    expect(state.error).toBe("Storage is full");
  });

  it("a rejected password keeps the signed-out state untouched", async () => {
    const spy = spyOn(authApi, "loginApi").mockRejectedValue(new Error("Invalid email or password"));
    await expect(useAuthStore.getState().login("a@b.com", "bad")).rejects.toThrow("Invalid email or password");
    spy.mockRestore();
    expect(useAuthStore.getState().error).toBe("Invalid email or password");
    expect(useAuthStore.getState().accessGeneration).toBe(0);
  });
});

describe("auth-store adoptVerifiedSession", () => {
  beforeEach(resetStore);
  /**
   * An email verification link signs a person in with no password prompt, so
   * this page used to call `setState` directly. That skipped
   * `retireForPrincipalChange` and with it the draft handoff: Account A's
   * session expires, Account B opens a verification link in the same browser,
   * and B lands in the app holding A's unsent prompt — which the redirect that
   * follows then navigates by.
   */
  it("does not hand one account's surviving drafts to a different account", () => {
    const previous = fakeUser({ id: "user-a", teamId: "team-a" });
    const stranger = fakeUser({ id: "user-b", teamId: "team-b" });
    useAuthStore.setState({ user: null, token: null });
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "Account A's unsent prompt");
    globalThis.localStorage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, previous.id);

    useAuthStore.getState().adoptVerifiedSession(stranger, "b-token");

    expect(useAuthStore.getState().user?.id).toBe(stranger.id);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBeNull();
    expect(parkedDrafts(previous.id)[STORAGE_KEYS.newTaskDraftText]).toBe("Account A's unsent prompt");
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.expiredSessionDraftOwner)).toBe(stranger.id);
  });

  it("persists the token after the wipe, so the session survives the next reload", () => {
    // `retireForPrincipalChange` clears every user-data key, and the auth token is
    // one of them. Writing the token before the handoff signs the user in until
    // the page reloads and then silently loses the bearer — which is how this
    // looked like a successful sign-in and was not one.
    const stranger = fakeUser({ id: "user-b", teamId: "team-b" });
    useAuthStore.setState({ user: null, token: null });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "stale-token-from-a");

    useAuthStore.getState().adoptVerifiedSession(stranger, "b-token");

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("b-token");
  });

  it("persists the token on the same-account path too, which skips the wipe", () => {
    const account = fakeUser({ id: "user-a", teamId: "team-a" });
    useAuthStore.setState({ user: account, token: null });

    useAuthStore.getState().adoptVerifiedSession(account, "a-token");

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("a-token");
  });

  /**
   * A visitor who pressed Remix or Start creating while signed out carries that
   * choice through sign-up. The choice is a public gallery item or the visitor's
   * own first prompt, stashed for one hour and consumed once: nothing of any
   * account, so the sign-in wipe must not take it — it ran before the redirect
   * that reads it, and the visitor landed on an empty page instead.
   */
  it("keeps a signed-out visitor's Remix intent through the sign-in wipe", () => {
    const newcomer = fakeUser({ id: "user-new", teamId: "team-new" });
    useAuthStore.setState({ user: null, token: null });
    const intent = JSON.stringify({ itemId: "trend-1", expiresAt: Date.now() + 60_000 });
    globalThis.localStorage.setItem(STORAGE_KEYS.trendsCloneIntent, intent);

    useAuthStore.getState().adoptVerifiedSession(newcomer, "new-token");

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.trendsCloneIntent)).toBe(intent);
  });

  it("keeps a signed-out visitor's Start creating prompt through the sign-in wipe", () => {
    const newcomer = fakeUser({ id: "user-new", teamId: "team-new" });
    useAuthStore.setState({ user: null, token: null });
    const stash = JSON.stringify({ prompt: "Landing page for my app", expiresAt: Date.now() + 60_000 });
    globalThis.localStorage.setItem(STORAGE_KEYS.pendingStartPrompt, stash);

    useAuthStore.getState().adoptVerifiedSession(newcomer, "new-token");

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.pendingStartPrompt)).toBe(stash);
  });

  it("returns the drafts to the same account, which is the case this PR promised", () => {
    const account = fakeUser({ id: "user-a", teamId: "team-a" });
    const draft = "Landing page for the coffee launch";
    useAuthStore.setState({ user: null, token: null });
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, draft);
    globalThis.localStorage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, account.id);

    useAuthStore.getState().adoptVerifiedSession(account, "a-token");

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBe(draft);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.expiredSessionDraftOwner)).toBe(account.id);
  });
});

describe("auth-store signing in from a signed-out visit", () => {
  beforeEach(resetStore);

  it("keeps the Remix intent and the Start creating prompt through the principal change a login makes", async () => {
    const newcomer = fakeUser({ id: "user-new", teamId: "team-new" });
    useAuthStore.setState({ user: null, token: null });
    const intent = JSON.stringify({ itemId: "trend-1", expiresAt: Date.now() + 60_000 });
    const stash = JSON.stringify({ prompt: "Landing page for my app", expiresAt: Date.now() + 60_000 });
    globalThis.localStorage.setItem(STORAGE_KEYS.trendsCloneIntent, intent);
    globalThis.localStorage.setItem(STORAGE_KEYS.pendingStartPrompt, stash);

    await useAuthStore.getState().adoptLoginResponse({ token: "new-token", user: newcomer });

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.trendsCloneIntent)).toBe(intent);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.pendingStartPrompt)).toBe(stash);
  });
});

describe("auth-store impersonation in every tab", () => {
  // Cases that start an impersonation (the admin-users API) are in auth-store-impersonation.test.ts.
  const admin = fakeUser({ id: "admin", email: "admin@example.test", name: "Admin", role: "admin" });
  const client = fakeUser({ id: "client", email: "client@example.test", name: "Client", role: "user" });
  const byAdmin = { id: admin.id, email: admin.email, name: admin.name };

  function storeAdminWayBack(id = admin.id): void {
    globalThis.sessionStorage.setItem(STORAGE_KEYS.impersonationAdminToken, "admin-token");
    globalThis.sessionStorage.setItem(
      STORAGE_KEYS.impersonationAdminUser,
      JSON.stringify({ id, email: `${id}@example.test`, name: "Admin", role: "admin" }),
    );
  }

  beforeEach(() => {
    resetStore();
    replaceSpy.mockClear();
    clearNativePush();
  });
  afterEach(() => {
    resetStore();
    clearNativePush();
  });

  it("shows the impersonation in a fresh tab from the server, with no stored admin token", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: client, impersonation: byAdmin });

    await useAuthStore.getState().checkSession();

    expect(useAuthStore.getState()).toMatchObject({ user: client, isImpersonating: true, impersonator: byAdmin });
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken)).toBeNull();
    me.mockRestore();
  });

  it("keeps account deletion unavailable in a fresh impersonated tab", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: client, impersonation: byAdmin });
    await useAuthStore.getState().checkSession();

    await expect(useAuthStore.getState().deleteAccount("preview", "password")).rejects.toThrow(
      "Account deletion is unavailable in this session.",
    );
    me.mockRestore();
  });

  it("shows no banner for a normal session, even with a stale admin token left in this tab", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    storeAdminWayBack();
    useAuthStore.setState({ isImpersonating: true, impersonator: byAdmin });
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: client, impersonation: null });

    await useAuthStore.getState().checkSession();

    expect(useAuthStore.getState()).toMatchObject({ isImpersonating: false, impersonator: null });
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken)).toBeNull();
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminUser)).toBeNull();
    me.mockRestore();
  });

  it("drops a stored admin token that belongs to another admin's impersonation", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    storeAdminWayBack("other-admin");
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: client, impersonation: byAdmin });

    await useAuthStore.getState().checkSession();

    expect(useAuthStore.getState()).toMatchObject({ isImpersonating: true, impersonator: byAdmin });
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken)).toBeNull();
    me.mockRestore();
  });

  it("Exit in a tab without the admin token ends the session and asks the admin to sign in again", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "typed by support");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    const me = spyOn(authApi, "getMeApi");

    await useAuthStore.getState().stopImpersonating();

    expect(logout).toHaveBeenCalledTimes(1);
    expect(logout).toHaveBeenCalledWith("client-token", { singleAttempt: true });
    expect(me).not.toHaveBeenCalled();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBeNull();
    // The draft on screen is the support agent's: it waits under the client's
    // id, so it goes back to the client and not to whoever signs in next.
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBeNull();
    expect(parkedDrafts(client.id)[STORAGE_KEYS.newTaskDraftText]).toBe("typed by support");
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.expiredSessionDraftOwner)).toBeNull();
    expect(useAuthStore.getState()).toMatchObject({ user: null, token: null, isImpersonating: false });
    expect(replaceSpy).toHaveBeenCalledWith(IMPERSONATION_ENDED_LOGIN_PATH);
    expect(IMPERSONATION_ENDED_LOGIN_PATH).toBe("/login?return_to=%2Fadmin%2Fusers&notice=impersonation_ended");
    logout.mockRestore();
    me.mockRestore();
  });

  it("Exit without the admin token stays put and can be retried when the session could not be ended", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockRejectedValue(new Error("network down"));

    await useAuthStore.getState().stopImpersonating();

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("client-token");
    expect(useAuthStore.getState()).toMatchObject({ user: client, isImpersonating: true, error: "network down" });
    expect(replaceSpy).not.toHaveBeenCalled();
    logout.mockRestore();
  });

  it("Exit without the admin token treats an already-ended session as ended", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockRejectedValue(
      new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } }),
    );

    await useAuthStore.getState().stopImpersonating();

    expect(useAuthStore.getState().user).toBeNull();
    expect(replaceSpy).toHaveBeenCalledWith(IMPERSONATION_ENDED_LOGIN_PATH);
    logout.mockRestore();
  });

  it("Exit in the original tab still switches straight back to the admin", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: admin, impersonation: null });

    await useAuthStore.getState().stopImpersonating();

    expect(logout).toHaveBeenCalledTimes(1);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("admin-token");
    expect(useAuthStore.getState()).toMatchObject({ user: admin, token: "admin-token", isImpersonating: false });
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");
    logout.mockRestore();
    me.mockRestore();
  });

  it("the admin's own exit keeps the support agent's draft, stamped for the client", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "typed by support");
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: admin, impersonation: null });

    await useAuthStore.getState().stopImpersonating();

    // The exit the admin performs wipes the account's warm data, and the draft
    // on screen belongs to the client: it waits under the client's id, so it
    // goes back to the client and not to whoever signs in next. The ordinary
    // key is free, so the admin's own composer starts empty.
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBeNull();
    expect(parkedDrafts(client.id)[STORAGE_KEYS.newTaskDraftText]).toBe("typed by support");
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.expiredSessionDraftOwner)).toBe(admin.id);
    logout.mockRestore();
    me.mockRestore();
  });

  it("the admin who returns from the impersonation opens an empty composer, and the client still owns the draft", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "typed by support");
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: admin, impersonation: null });

    await useAuthStore.getState().stopImpersonating();

    // The composer the admin lands on is empty: the draft on screen belongs to
    // the client, and it is not in the ordinary key at all.
    expect(readStoredPromptDraft(admin.id)).toBe("");
    expect(readStoredPromptDraft(client.id)).toBe("");
    // The client still has it, waiting under their own id.
    expect(parkedDrafts(client.id)[STORAGE_KEYS.newTaskDraftText]).toBe("typed by support");
    logout.mockRestore();
    me.mockRestore();
  });

  it("the client's draft comes back when the client signs in again", async () => {
    // The promise this branch made: the client's unsent prompt goes back to the
    // client. It waits under the client's id while another account is signed
    // in, and the sign-in that brings the client back restores it.
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "typed by support");
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: admin, impersonation: null });

    await useAuthStore.getState().stopImpersonating();

    expect(parkedDrafts(client.id)[STORAGE_KEYS.newTaskDraftText]).toBe("typed by support");

    // The client signs back in: the sign-in is an account change, and the parked
    // draft is the client's.
    useAuthStore.setState({ user: null, token: null });
    const signIn = spyOn(authApi, "getMeApi").mockResolvedValue({ user: client });
    try {
      await useAuthStore.getState().checkSession();
    } finally {
      signIn.mockRestore();
    }

    expect(useAuthStore.getState().user?.id).toBe(client.id);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBe("typed by support");
    expect(parkedDrafts(client.id)).toEqual({});
    logout.mockRestore();
    me.mockRestore();
  });

  it("the draft parked for the account that signs back in comes back, whoever left a draft of their own", async () => {
    // The client's session ends with a draft of their own: it waits under the
    // client's id, where nobody else can read it.
    const timezoneSync = spyOn(memoryApi, "syncMemoryRefreshTimezone").mockResolvedValue();
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "the client's prompt");
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: client, token: "client-token" });
    retireSessionAfterExpiry(client.id);
    expect(parkedDrafts(client.id)[STORAGE_KEYS.newTaskDraftText]).toBe("the client's prompt");

    // The admin signs in and writes a draft of their own.
    useAuthStore.setState({ user: null, token: null });
    const signInAsAdmin = spyOn(authApi, "getMeApi").mockResolvedValue({ user: admin });
    await useAuthStore.getState().checkSession();
    signInAsAdmin.mockRestore();
    persistPromptDraft("the admin's prompt", admin.id);
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBe("the admin's prompt");

    // The client signs back in: their draft is theirs, and it comes back. The
    // admin's draft is the outgoing account's, so it waits under the admin's id
    // instead of standing in the client's way.
    useAuthStore.setState({ user: null, token: null });
    const signInAsClient = spyOn(authApi, "getMeApi").mockResolvedValue({ user: client });
    await useAuthStore.getState().checkSession();
    signInAsClient.mockRestore();
    timezoneSync.mockRestore();

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBe("the client's prompt");
    expect(parkedDrafts(admin.id)[STORAGE_KEYS.newTaskDraftText]).toBe("the admin's prompt");
  });

  it("the admin who returns from the impersonation cannot read or overwrite the client's drafts", async () => {
    // The client's unsent work — the new-task prompt and the chat composer's
    // text — belongs to the client. When the admin takes the session back,
    // those drafts wait under the client's id instead of sitting in the keys
    // the admin's own composer reads and writes, so the admin cannot read them
    // and cannot overwrite them with their own.
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "the client's prompt");
    globalThis.localStorage.setItem(
      STORAGE_KEYS.agentDraftText,
      JSON.stringify({
        state: { draftByTask: { "task-1": { text: "the client's chat draft", savedAt: Date.now() } } },
        version: 0,
      }),
    );
    globalThis.localStorage.setItem(STORAGE_KEYS.expiredSessionDraftOwner, client.id);
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: admin, impersonation: null });

    await useAuthStore.getState().stopImpersonating();

    // Neither of the client's drafts is in the ordinary keys any more.
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.agentDraftText)).toBeNull();
    expect(parkedDrafts(client.id)[STORAGE_KEYS.newTaskDraftText]).toBe("the client's prompt");
    expect(parkedDrafts(client.id)[STORAGE_KEYS.agentDraftText]).toContain("the client's chat draft");

    // The admin writes their own prompt: it lands in the ordinary key, and the
    // client's parked drafts are untouched.
    persistPromptDraft("the admin's prompt", admin.id);

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBe("the admin's prompt");
    expect(parkedDrafts(client.id)[STORAGE_KEYS.newTaskDraftText]).toBe("the client's prompt");
    expect(parkedDrafts(client.id)[STORAGE_KEYS.agentDraftText]).toContain("the client's chat draft");
    logout.mockRestore();
    me.mockRestore();
  });

  it("a draft nobody owns is not handed to the account that signs in next", async () => {
    // A draft written while no account was signed in belongs to nobody.
    const timezoneSync = spyOn(memoryApi, "syncMemoryRefreshTimezone").mockResolvedValue();
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "a draft with no owner");
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "admin-token");
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: admin, impersonation: null });

    await useAuthStore.getState().checkSession();

    // The draft is dropped with the wipe: no account inherits a draft that
    // belongs to nobody.
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.newTaskDraftText)).toBeNull();
    timezoneSync.mockRestore();
    me.mockRestore();
  });

  it("the exit failure does not outlive the impersonation that produced it", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockRejectedValue(new Error("network down"));
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: client, impersonation: byAdmin });

    await useAuthStore.getState().stopImpersonating();
    expect(useAuthStore.getState().impersonationError).toBe("network down");

    // The account behind this tab changed: another client, in another tab. The
    // reason belonged to the previous impersonation, and showing it under this
    // one would blame a session that never failed.
    const other = fakeUser({ id: "client-2", email: "other@example.test" });
    me.mockResolvedValue({ user: other, impersonation: byAdmin });
    useAuthStore.setState({ user: admin, token: "admin-token", isImpersonating: false, impersonator: null });
    await useAuthStore.getState().checkSession({ onlyIfImpersonation: true });

    expect(useAuthStore.getState()).toMatchObject({ user: other, isImpersonating: true });
    expect(useAuthStore.getState().impersonationError).toBeNull();
    logout.mockRestore();
    me.mockRestore();
  });

  it("the sign-out ends the session this tab is acting as, named in the bearer", async () => {
    // Another tab put its own session in shared storage. The sign-out must end
    // the session this tab holds, not the one the shared storage now carries.
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "other-tab-token");
    useAuthStore.setState({ user: admin, token: "admin-token", isLoading: false });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);

    await useAuthStore.getState().logout();

    expect(logout).toHaveBeenCalledWith("admin-token");
    logout.mockRestore();
  });

  it("a sign-out with no token of its own does not name another tab's session", async () => {
    // This tab holds no session of its own: the browser's cookie is its
    // session, while shared storage carries another tab's. The sign-out must
    // end the cookie's session and leave the other one alone.
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "other-tab-token");
    useAuthStore.setState({ user: admin, token: null, isLoading: false });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);

    await useAuthStore.getState().logout();

    expect(logout).toHaveBeenCalledWith(null);
    logout.mockRestore();
  });

  it("the switch-back does not claim the admin identity when another tab took over while the answer was in flight", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    // Another tab put its own session in shared storage while the admin's
    // identity was being fetched. Claiming the admin now would show the admin
    // while the requests carry that other session.
    const me = spyOn(authApi, "getMeApi").mockImplementation(async () => {
      globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "other-tab-token");
      return { user: admin, impersonation: null };
    });

    await useAuthStore.getState().stopImpersonating();

    expect(useAuthStore.getState().user).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("other-tab-token");
    logout.mockRestore();
    me.mockRestore();
  });

  it("the impersonation probe never raises isLoading, so a mounted tab is not torn down", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: admin, token: "admin-token", isImpersonating: false, impersonator: null });
    let loadingDuringProbe: boolean | null = null;
    const me = spyOn(authApi, "getMeApi").mockImplementation(async () => {
      loadingDuringProbe = useAuthStore.getState().isLoading;
      return { user: client, impersonation: byAdmin };
    });

    await useAuthStore.getState().checkSession({ onlyIfImpersonation: true });

    // The probe runs under a mounted app: raising isLoading would swap the whole
    // shell for a spinner and unmount what the user is doing.
    expect(loadingDuringProbe).toBe(false);
    expect(useAuthStore.getState().isLoading).toBe(false);
    me.mockRestore();
  });

  it("the exit failure stays visible after a session check that succeeds", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockRejectedValue(new Error("network down"));
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: client, impersonation: byAdmin });

    await useAuthStore.getState().stopImpersonating();

    expect(useAuthStore.getState().impersonationError).toBe("network down");

    // A session check that succeeds clears the store's generic error — and with
    // it, if the exit failure rode on it, the failure that is still true (the
    // impersonated session is still live) would stop being shown.
    await useAuthStore.getState().checkSession({ onlyIfImpersonation: true });

    expect(useAuthStore.getState().error).toBeNull();
    expect(useAuthStore.getState().impersonationError).toBe("network down");
    logout.mockRestore();
    me.mockRestore();
  });

  it("Exit with the admin token surfaces a logout failure instead of switching back as if it had ended", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockRejectedValue(new Error("network down"));
    const me = spyOn(authApi, "getMeApi");

    await useAuthStore.getState().stopImpersonating();

    // The impersonated session row survives a logout that failed, so the exit
    // has to say so instead of switching back as if the session had ended.
    expect(useAuthStore.getState()).toMatchObject({ user: client, isImpersonating: true, error: "network down" });
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("client-token");
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(me).not.toHaveBeenCalled();
    logout.mockRestore();
    me.mockRestore();
  });

  it("Exit with the admin token treats an already-ended session as ended", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockRejectedValue(
      new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } }),
    );
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: admin, impersonation: null });

    await useAuthStore.getState().stopImpersonating();

    expect(useAuthStore.getState()).toMatchObject({ user: admin, token: "admin-token", isImpersonating: false });
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");
    logout.mockRestore();
    me.mockRestore();
  });

  it("a failed switch-back does not wipe the session another tab installed meanwhile", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    // While the switch-back was in flight, another tab put its own session in
    // shared storage, and the stored admin token no longer signs the admin in.
    const me = spyOn(authApi, "getMeApi").mockImplementation(async () => {
      globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "other-tab-token");
      throw new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } });
    });

    await useAuthStore.getState().stopImpersonating();

    // That session belongs to the other tab; this one does not end it.
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("other-tab-token");
    logout.mockRestore();
    me.mockRestore();
  });

  it("a tab that was already open when another tab started the impersonation adopts it and shows the banner", async () => {
    // This tab was showing the admin; another tab replaced the shared session
    // with the client's, so its requests already run as the client.
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: admin, token: "admin-token", isLoading: false });
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: client, impersonation: byAdmin });

    await useAuthStore.getState().checkSession({ onlyIfImpersonation: true });

    expect(useAuthStore.getState()).toMatchObject({
      user: client,
      token: "client-token",
      isImpersonating: true,
      impersonator: byAdmin,
    });
    me.mockRestore();
  });

  it("an ordinary account switch under a working tab stays out of the impersonation path", async () => {
    const stranger = fakeUser({ id: "user-b", teamId: "team-b" });
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "other-token");
    useAuthStore.setState({ user: admin, token: "admin-token", isLoading: false });
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: stranger, impersonation: null });

    await useAuthStore.getState().checkSession({ onlyIfImpersonation: true });

    // Switching the account under a working tab is a different decision: that
    // tab keeps what it has.
    expect(useAuthStore.getState()).toMatchObject({ user: admin, token: "admin-token" });
    me.mockRestore();
  });

  it("a background session check adopts an impersonation that replaced the session under this tab", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: admin, token: "admin-token", isLoading: false });
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: client, impersonation: byAdmin });

    await useAuthStore.getState().revalidateSession();

    expect(useAuthStore.getState()).toMatchObject({
      user: client,
      token: "client-token",
      isImpersonating: true,
      impersonator: byAdmin,
    });
    me.mockRestore();
  });

  it("the original tab returns to the admin when its session check finds the impersonation ended", async () => {
    // The other tab's exit removed the shared token; this tab still holds the admin's.
    storeAdminWayBack();
    useAuthStore.setState({ user: client, isImpersonating: true, impersonator: byAdmin });
    const me = spyOn(authApi, "getMeApi")
      .mockRejectedValueOnce(new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } }))
      .mockResolvedValueOnce({ user: admin, impersonation: null });

    await useAuthStore.getState().checkSession();

    expect(useAuthStore.getState()).toMatchObject({ user: admin, token: "admin-token", isImpersonating: false });
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("admin-token");
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken)).toBeNull();
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");
    me.mockRestore();
  });

  it("Exit does not log out a session another tab put in place of this one", async () => {
    // The original tab already switched back: the shared token is now the admin's.
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "admin-token");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);

    await useAuthStore.getState().stopImpersonating();

    expect(logout).not.toHaveBeenCalled();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("admin-token");
    expect(useAuthStore.getState()).toMatchObject({ user: null, isImpersonating: false });
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");
    logout.mockRestore();
  });

  it("Exit after another tab already ended the impersonation goes straight to the sign-in notice", async () => {
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);

    await useAuthStore.getState().stopImpersonating();

    expect(logout).not.toHaveBeenCalled();
    expect(replaceSpy).toHaveBeenCalledWith(IMPERSONATION_ENDED_LOGIN_PATH);
    logout.mockRestore();
  });

  it("Exit leaves a session another tab installed while the logout was in flight untouched", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    // The original tab switches back to the admin before this tab's logout answers.
    const logout = spyOn(authApi, "logoutApi").mockImplementation(async () => {
      globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "admin-token");
    });

    await useAuthStore.getState().stopImpersonating();

    expect(logout).toHaveBeenCalledWith("client-token", { singleAttempt: true });
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("admin-token");
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");
    expect(replaceSpy).not.toHaveBeenCalledWith(IMPERSONATION_ENDED_LOGIN_PATH);
    logout.mockRestore();
  });

  it("a reload of the original tab after the impersonation ended asks the admin to sign in again", async () => {
    // Boot: the server has not confirmed any impersonation, and the session is gone.
    storeAdminWayBack();
    const me = spyOn(authApi, "getMeApi").mockRejectedValue(
      new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } }),
    );

    await useAuthStore.getState().checkSession();

    expect(me).toHaveBeenCalledTimes(1);
    expect(globalThis.sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken)).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBeNull();
    expect(useAuthStore.getState()).toMatchObject({ user: null, isImpersonating: false });
    expect(replaceSpy).toHaveBeenCalledWith(IMPERSONATION_ENDED_LOGIN_PATH);
    me.mockRestore();
  });

  it("follows the session in shared storage now, not a removal that was queued before it", async () => {
    storeAdminWayBack();
    // The removal event arrives after another admin's sign-in already wrote its token.
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "other-admin-token");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const me = spyOn(authApi, "getMeApi");

    await followImpersonationChangedElsewhere();

    expect(me).not.toHaveBeenCalled();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("other-admin-token");
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");
    me.mockRestore();
  });

  it("a background session check brings the banner back after a boot that could not reach the server", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: false, impersonator: null });
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: client, impersonation: byAdmin });

    await useAuthStore.getState().revalidateSession();

    expect(useAuthStore.getState()).toMatchObject({ user: client, isImpersonating: true, impersonator: byAdmin });
    me.mockRestore();
  });

  it("follows a session another tab installs while this tab's switch-back is in flight", async () => {
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    globalThis.localStorage.setItem(STORAGE_KEYS.newTaskDraftText, "the other session's draft");
    // The stored admin token no longer works, and meanwhile another tab signs in.
    const me = spyOn(authApi, "getMeApi")
      .mockRejectedValueOnce(new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } }))
      .mockImplementationOnce(async () => {
        globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "other-session-token");
        throw new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } });
      });
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    await useAuthStore.getState().revalidateSession();

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("other-session-token");
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");
    expect(replaceSpy).not.toHaveBeenCalledWith(IMPERSONATION_ENDED_LOGIN_PATH);
    me.mockRestore();
    warn.mockRestore();
  });

  it("keeps the admin token it installed when the check merely could not reach the server", async () => {
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const me = spyOn(authApi, "getMeApi")
      .mockRejectedValueOnce(new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } }))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    await useAuthStore.getState().revalidateSession();

    // Nothing proved the admin token wrong, and another tab may be using it: the
    // tab reloads onto it instead of removing it.
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("admin-token");
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");
    me.mockRestore();
    warn.mockRestore();
  });

  it("a background check answered after a newer session took over leaves the newer state alone", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: false, impersonator: null });
    let answer: (value: { user: typeof client; impersonation: null }) => void = () => {};
    const me = spyOn(authApi, "getMeApi").mockImplementation(() => new Promise((resolve) => (answer = resolve)));

    const probe = useAuthStore.getState().revalidateSession();
    useAuthStore.setState((state) => ({
      token: "impersonated-token",
      isImpersonating: true,
      impersonator: byAdmin,
      accessGeneration: state.accessGeneration + 1,
    }));
    answer({ user: client, impersonation: null });
    await probe;

    expect(useAuthStore.getState()).toMatchObject({ isImpersonating: true, impersonator: byAdmin });
    me.mockRestore();
  });

  it("Exit still works for an impersonation the browser's cookie carries with no stored token", async () => {
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: null, isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: admin, impersonation: null });

    await useAuthStore.getState().stopImpersonating();

    // No bearer goes out: this tab holds no token, and the shared one belongs
    // to another tab.
    expect(logout).toHaveBeenCalledWith(null, { singleAttempt: true });
    expect(useAuthStore.getState()).toMatchObject({ user: admin, token: "admin-token", isImpersonating: false });
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");
    logout.mockRestore();
    me.mockRestore();
  });

  it("ignores a token removed and written straight back by another tab", async () => {
    storeAdminWayBack();
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });

    await followImpersonationChangedElsewhere();

    expect(useAuthStore.getState()).toMatchObject({ user: client, isImpersonating: true });
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it("an ended impersonation seen from another tab switches the original tab back to the admin", async () => {
    storeAdminWayBack();
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: admin, impersonation: null });

    await followImpersonationChangedElsewhere();

    expect(useAuthStore.getState()).toMatchObject({ user: admin, token: "admin-token", isImpersonating: false });
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");
    me.mockRestore();
  });

  it("a session another tab put in place follows it without touching the shared credentials", async () => {
    storeAdminWayBack();
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "new-session-token");
    globalThis.localStorage.setItem(STORAGE_KEYS.activeTask, "new-session-task");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const me = spyOn(authApi, "getMeApi");

    await followImpersonationChangedElsewhere();

    // The new session is not this tab's to answer for: no admin switch, no wipe.
    expect(me).not.toHaveBeenCalled();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("new-session-token");
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.activeTask)).toBe("new-session-task");
    expect(useAuthStore.getState()).toMatchObject({ user: null, isImpersonating: false });
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");
    me.mockRestore();
  });

  it("retires the client's identity before the admin's token is installed", async () => {
    storeAdminWayBack();
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "client-token");
    useAuthStore.setState({ user: client, token: "client-token", isImpersonating: true, impersonator: byAdmin });
    const logout = spyOn(authApi, "logoutApi").mockResolvedValue(undefined);
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: admin, impersonation: null });
    const seen: Array<string | null> = [];
    const setItem = globalThis.localStorage.setItem.bind(globalThis.localStorage);
    const write = spyOn(globalThis.localStorage, "setItem").mockImplementation((key: string, value: string) => {
      if (key === STORAGE_KEYS.authToken && value === "admin-token")
        seen.push(useAuthStore.getState().user?.id ?? null);
      setItem(key, value);
    });

    await useAuthStore.getState().stopImpersonating();

    expect(seen).toEqual([null]);
    write.mockRestore();
    logout.mockRestore();
    me.mockRestore();
  });

  it("a stored admin token that no longer signs in the admin ends on the sign-in notice instead", async () => {
    storeAdminWayBack();
    useAuthStore.setState({ user: client, isImpersonating: true, impersonator: byAdmin });
    const me = spyOn(authApi, "getMeApi").mockRejectedValue(
      new apiClient.ApiError({ status: 401, body: { error: "Invalid or expired session" } }),
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    await useAuthStore.getState().revalidateSession();

    expect(useAuthStore.getState()).toMatchObject({ user: null, token: null, isImpersonating: false });
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBeNull();
    expect(replaceSpy).toHaveBeenCalledWith(IMPERSONATION_ENDED_LOGIN_PATH);
    me.mockRestore();
    warn.mockRestore();
  });
});

describe("auth-store after a request outside /auth answers 401", () => {
  let restoreFetch: () => void = () => {};
  // The newest module copy owns the transport's 401 handler, and earlier cases in
  // this file import copies of their own, so each case registers a fresh one.
  let store: typeof useAuthStore;

  beforeEach(async () => {
    resetStore();
    ({ useAuthStore: store } = await import(`../auth-store.ts?unauthorized-${cacheModuleSequence++}`));
    replaceSpy.mockClear();
    (globalThis.window as unknown as { location: Record<string, unknown> }).location = {
      replace: replaceSpy,
      pathname: "/tasks/task-a",
      search: "",
      hash: "",
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: "Authentication required" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = originalFetch;
    };
  });

  afterEach(() => restoreFetch());

  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  /**
   * The mobile reload loop. One chat request answered 401 while the session was
   * alive; the app went to /login, sign-in found the session alive and sent the
   * user straight back, and the chat fired the same request again — a full page
   * reload every second or two. A live session must keep the user where they are.
   */
  it("keeps the user on the screen when /auth/me says the session is alive", async () => {
    const account = fakeUser({ id: "user-a", teamId: "team-a" });
    store.setState({ user: account, token: "live-token" });
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: account });

    try {
      for (let i = 0; i < 3; i += 1) {
        await expect(apiClient.request("/apps/connections")).rejects.toThrow();
      }
      await settle();
    } finally {
      me.mockRestore();
    }

    expect(replaceSpy).not.toHaveBeenCalled();
    expect(store.getState().user?.id).toBe(account.id);
    expect(store.getState().token).toBe("live-token");
  });

  it("asks /auth/me once for a burst of concurrent 401s, and not again for a retry right after", async () => {
    const account = fakeUser({ id: "user-a", teamId: "team-a" });
    store.setState({ user: account, token: "live-token" });
    let release: () => void = () => {};
    const me = spyOn(authApi, "getMeApi").mockImplementation(
      () => new Promise((resolve) => (release = () => resolve({ user: account }))),
    );

    try {
      const burst = Promise.all(
        ["/projects", "/billing/account", "/apps/connections"].map((path) =>
          apiClient.request(path).catch((error: unknown) => error),
        ),
      );
      await settle();
      expect(me).toHaveBeenCalledTimes(1);
      release();
      const errors = await burst;
      for (const error of errors) expect((error as Error).message).toBe("You don't have access to this right now.");
      // The screen retries the failing request: the session was just confirmed.
      await apiClient.request("/apps/connections").catch(() => null);
      expect(me).toHaveBeenCalledTimes(1);
    } finally {
      me.mockRestore();
    }

    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it("asks again once the alive verdict is older than 30 s, with one short check and no retries", async () => {
    const account = fakeUser({ id: "user-a", teamId: "team-a" });
    store.setState({ user: account, token: "live-token" });
    const me = spyOn(authApi, "getMeApi").mockResolvedValue({ user: account });
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;

    try {
      await apiClient.request("/apps/connections").catch(() => null);
      expect(me).toHaveBeenCalledTimes(1);
      expect(me.mock.calls[0]?.[0]).toEqual({ retry: false, timeout: 10_000 });
      now += 29_000;
      await apiClient.request("/apps/connections").catch(() => null);
      expect(me).toHaveBeenCalledTimes(1);
      now += 2_000;
      await apiClient.request("/apps/connections").catch(() => null);
      expect(me).toHaveBeenCalledTimes(2);
    } finally {
      Date.now = realNow;
      me.mockRestore();
    }

    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it("leaves a session signed in meanwhile alone when the old one's check comes back rejected", async () => {
    const accountA = fakeUser({ id: "user-a", teamId: "team-a" });
    const accountB = fakeUser({ id: "user-b", teamId: "team-b", email: "b@b.com" });
    store.setState({ user: accountA, token: "token-a", accessGeneration: 1 });
    let reject: () => void = () => {};
    const me = spyOn(authApi, "getMeApi").mockImplementation(
      () =>
        new Promise((_resolve, rejectMe) => {
          reject = () =>
            rejectMe(new apiClient.ApiError({ status: 401, body: { message: "Authentication required" } }));
        }),
    );

    try {
      const failed = apiClient.request("/projects").catch(() => null);
      await settle();
      store.setState({ user: accountB, token: "token-b", accessGeneration: 2 });
      reject();
      await failed;
      await settle();
    } finally {
      me.mockRestore();
    }

    expect(replaceSpy).not.toHaveBeenCalled();
    expect(store.getState().user?.id).toBe("user-b");
    expect(store.getState().token).toBe("token-b");
  });

  it("still sends the user to sign-in, once, when /auth/me confirms the session ended", async () => {
    const account = fakeUser({ id: "user-a", teamId: "team-a" });
    store.setState({ user: account, token: "expired-token" });
    const me = spyOn(authApi, "getMeApi").mockRejectedValue(
      new apiClient.ApiError({ status: 401, body: { message: "Authentication required" } }),
    );

    try {
      const errors = await Promise.all(
        ["/projects", "/billing/account"].map((path) => apiClient.request(path).catch((error: unknown) => error)),
      );
      for (const error of errors) expect((error as Error).message).toBe("Your session ended. Sign in to continue.");
      await settle();
    } finally {
      me.mockRestore();
    }

    expect(store.getState().user).toBeNull();
    expect(store.getState().token).toBeNull();
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(replaceSpy.mock.calls[0]?.[0]).toBe(`/login?${new URLSearchParams({ return_to: "/tasks/task-a" })}`);
  });

  it("switches the original tab back to the admin when another tab ended the impersonation", async () => {
    const admin = fakeUser({ id: "admin", email: "admin@example.test", name: "Admin", role: "admin" });
    const client = fakeUser({ id: "client", email: "client@example.test", role: "user" });
    globalThis.sessionStorage.setItem(STORAGE_KEYS.impersonationAdminToken, "admin-token");
    globalThis.sessionStorage.setItem(
      STORAGE_KEYS.impersonationAdminUser,
      JSON.stringify({ id: admin.id, email: admin.email, name: admin.name, role: "admin" }),
    );
    store.setState({
      user: client,
      token: "client-token",
      isImpersonating: true,
      impersonator: { id: admin.id, email: admin.email, name: admin.name },
    });
    const me = spyOn(authApi, "getMeApi")
      .mockRejectedValueOnce(new apiClient.ApiError({ status: 401, body: { message: "Authentication required" } }))
      .mockResolvedValueOnce({ user: admin, impersonation: null });

    try {
      await apiClient.request("/projects").catch(() => null);
      await settle();
    } finally {
      me.mockRestore();
    }

    expect(store.getState()).toMatchObject({ user: admin, token: "admin-token", isImpersonating: false });
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.authToken)).toBe("admin-token");
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(replaceSpy).toHaveBeenCalledWith("/admin/users");
  });

  it("never answers another session's rejection with this tab's stored admin token", async () => {
    const client = fakeUser({ id: "client", email: "client@example.test", role: "user" });
    globalThis.sessionStorage.setItem(STORAGE_KEYS.impersonationAdminToken, "admin-token");
    globalThis.sessionStorage.setItem(
      STORAGE_KEYS.impersonationAdminUser,
      JSON.stringify({ id: "admin", email: "admin@example.test", name: "Admin", role: "admin" }),
    );
    // Another tab signed a different account in; its session is the one that ended.
    globalThis.localStorage.setItem(STORAGE_KEYS.authToken, "other-account-token");
    store.setState({
      user: client,
      token: "client-token",
      isImpersonating: true,
      impersonator: { id: "admin", email: "admin@example.test", name: "Admin" },
    });
    const me = spyOn(authApi, "getMeApi").mockRejectedValue(
      new apiClient.ApiError({ status: 401, body: { message: "Authentication required" } }),
    );

    let checks = 0;
    try {
      await apiClient.request("/projects").catch(() => null);
      await settle();
      checks = me.mock.calls.length;
    } finally {
      me.mockRestore();
    }

    // One confirmation of the rejection, and no second /auth/me to adopt the admin's token.
    expect(checks).toBe(1);
    expect(store.getState().user).toBeNull();
    expect(replaceSpy).not.toHaveBeenCalledWith("/admin/users");
    expect(replaceSpy).not.toHaveBeenCalledWith(IMPERSONATION_ENDED_LOGIN_PATH);
  });

  it("sends any other impersonated tab to the sign-in notice when the impersonation ended", async () => {
    const client = fakeUser({ id: "client", email: "client@example.test", role: "user" });
    store.setState({
      user: client,
      token: "client-token",
      isImpersonating: true,
      impersonator: { id: "admin", email: "admin@example.test", name: "Admin" },
    });
    const me = spyOn(authApi, "getMeApi").mockRejectedValue(
      new apiClient.ApiError({ status: 401, body: { message: "Authentication required" } }),
    );

    try {
      await apiClient.request("/projects").catch(() => null);
      await settle();
    } finally {
      me.mockRestore();
    }

    expect(store.getState()).toMatchObject({ user: null, token: null, isImpersonating: false });
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(replaceSpy).toHaveBeenCalledWith(IMPERSONATION_ENDED_LOGIN_PATH);
  });

  it("keeps the session when the confirmation itself cannot reach the server", async () => {
    const account = fakeUser({ id: "user-a", teamId: "team-a" });
    store.setState({ user: account, token: "live-token" });
    const me = spyOn(authApi, "getMeApi").mockRejectedValue(new Error("network down"));

    try {
      await apiClient.request("/projects").catch(() => null);
      await settle();
    } finally {
      me.mockRestore();
    }

    expect(replaceSpy).not.toHaveBeenCalled();
    expect(store.getState().user?.id).toBe(account.id);
  });
});
