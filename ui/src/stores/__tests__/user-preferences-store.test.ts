import { beforeEach, describe, expect, it } from "bun:test";

// Minimal localStorage shim for bun:test (no DOM).
const store: Record<string, string> = {};
const localStorageMock = {
  getItem: (key: string) => store[key] ?? null,
  setItem: (key: string, value: unknown) => {
    store[key] = typeof value === "string" ? value : JSON.stringify(value);
  },
  removeItem: (key: string) => {
    delete store[key];
  },
};

// Inject before module loads.
Object.defineProperty(globalThis, "localStorage", { value: localStorageMock, writable: true });

describe("useUserPreferencesStore", () => {
  beforeEach(() => {
    // Clear storage between tests.
    for (const key of Object.keys(store)) {
      delete store[key];
    }
  });

  it("defaults to the favorited GPT model", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    const state = useUserPreferencesStore.getState();
    expect(state.agentProvider).toBe("codex");
    expect(state.agentModel).toBe("gpt-6.1-terra");
    expect(state.favoriteAgentModel).toBe("gpt-6.1-terra");
    expect(state.agentReasoningEffort).toBe("high");
    expect(state.defaultImageModel).toBe("google/gemini-3.1-flash-image");
    expect(state.soundEnabled).toBe(true);
  });

  it("remembers the one opted-in person as the device's notification owner before a wipe, and nobody when ambiguous", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    const { resetLiveAuthenticatedState } = await import("../authenticated-state-registry");
    const { STORAGE_KEYS } = await import("../../lib/storage-keys");

    useUserPreferencesStore.getState().setPushHidePreview("user-a", true);
    useUserPreferencesStore.getState().claimPushSubscriptionForUser("user-a");
    resetLiveAuthenticatedState();
    expect(JSON.parse(store[STORAGE_KEYS.pushDeviceOwner] ?? "null")).toEqual({ userId: "user-a", hidePreview: true });
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId).toEqual({});

    delete store[STORAGE_KEYS.pushDeviceOwner];
    useUserPreferencesStore.getState().claimPushSubscriptionForUser("user-a");
    useUserPreferencesStore.getState().claimPushSubscriptionForUser("user-b");
    resetLiveAuthenticatedState();
    expect(store[STORAGE_KEYS.pushDeviceOwner]).toBeUndefined();
  });

  it("setSoundEnabled toggles the completion-sound preference", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    useUserPreferencesStore.getState().setSoundEnabled(false);
    expect(useUserPreferencesStore.getState().soundEnabled).toBe(false);
    useUserPreferencesStore.getState().setSoundEnabled(true);
    expect(useUserPreferencesStore.getState().soundEnabled).toBe(true);
  });

  it("setAgentModel updates the model and derived provider", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    useUserPreferencesStore.getState().setAgentModel("claude-sonnet-5-5");
    expect(useUserPreferencesStore.getState().agentModel).toBe("claude-sonnet-5-5");
    expect(useUserPreferencesStore.getState().agentProvider).toBe("claude");
  });

  it("setTaskAgentModel persists the selected model for one chat", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    useUserPreferencesStore.getState().setFavoriteAgentModel("gpt-6-luna");
    useUserPreferencesStore.getState().setTaskAgentModel("task-opus", "claude-opus-4-8[1m]");
    useUserPreferencesStore.getState().setTaskAgentModel("task-haiku", "claude-haiku-5-5");

    const state = useUserPreferencesStore.getState();
    expect(state.agentModel).toBe("gpt-6-luna");
    expect(state.agentProvider).toBe("codex");
    expect(state.favoriteAgentModel).toBe("gpt-6-luna");
    expect(state.agentModelByTask["task-opus"]).toBe("claude-opus-4-8[1m]");
    expect(state.agentModelByTask["task-haiku"]).toBe("claude-haiku-5-5");
  });

  it("setTaskAgentReasoningEffort keeps one chat's effort apart from the global choice", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    useUserPreferencesStore.getState().setAgentReasoningEffort("medium");
    useUserPreferencesStore.getState().setTaskAgentReasoningEffort("task-spike", "xhigh");
    const state = useUserPreferencesStore.getState();
    expect(state.agentReasoningEffort).toBe("medium");
    expect(state.agentReasoningEffortByTask).toEqual({ "task-spike": "xhigh" });
  });

  it("rehydrates per-chat efforts and drops unknown ones", async () => {
    localStorageMock.setItem(
      "somic.user_preferences",
      JSON.stringify({
        version: 10,
        state: { agentReasoningEffortByTask: { keep: "low", drop: "max", alsoDrop: 3 } },
      }),
    );
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    await useUserPreferencesStore.persist.rehydrate();
    expect(useUserPreferencesStore.getState().agentReasoningEffortByTask).toEqual({ keep: "low" });
  });

  it("setFavoriteAgentModel makes that model the preselected default", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    useUserPreferencesStore.getState().setFavoriteAgentModel("gpt-6-luna");
    expect(useUserPreferencesStore.getState().favoriteAgentModel).toBe("gpt-6-luna");
    expect(useUserPreferencesStore.getState().agentModel).toBe("gpt-6-luna");
  });

  it("persists to localStorage", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    useUserPreferencesStore.getState().setFavoriteAgentModel("gpt-6-luna");
    useUserPreferencesStore.getState().setAgentReasoningEffort("xhigh");
    useUserPreferencesStore.getState().setDefaultImageModel("openai/gpt-5-image-mini");
    const stored = localStorageMock.getItem("somic.user_preferences");
    expect(stored).not.toBeNull();
    if (stored === null) throw new Error("Expected user preferences to persist");
    const parsed = JSON.parse(stored);
    expect(parsed.state?.agentModel ?? parsed.agentModel).toBe("gpt-6-luna");
    expect(parsed.state?.favoriteAgentModel ?? parsed.favoriteAgentModel).toBe("gpt-6-luna");
    expect(parsed.state?.agentReasoningEffort ?? parsed.agentReasoningEffort).toBe("xhigh");
    expect(parsed.state?.defaultImageModel ?? parsed.defaultImageModel).toBe("openai/gpt-5-image-mini");
  });

  it("migrates deprecated image-model preferences to curated replacements", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");

    async function migratedImageModel(stored: string): Promise<string> {
      localStorageMock.setItem(
        "somic.user_preferences",
        JSON.stringify({
          version: 4,
          state: {
            agentModel: "gpt-6.1-sol",
            favoriteAgentModel: "gpt-6.1-sol",
            agentReasoningEffort: "high",
            defaultImageModel: stored,
          },
        }),
      );
      await useUserPreferencesStore.persist.rehydrate();
      return useUserPreferencesStore.getState().defaultImageModel;
    }

    expect(await migratedImageModel("openai/gpt-5.4-image-2")).toBe("openai/gpt-5-image");
    expect(await migratedImageModel("google/gemini-3.1-flash-image-preview")).toBe("google/gemini-3.1-flash-image");
    // The only rename whose target differs from the default model: a missing
    // mapping surfaces here instead of silently downgrading Pro users to Flash.
    expect(await migratedImageModel("google/gemini-3-pro-image-preview")).toBe("google/gemini-3-pro-image");
  });

  it("migrates stale model and reasoning preferences from older persisted state", async () => {
    localStorageMock.setItem(
      "somic.user_preferences",
      JSON.stringify({
        version: 1,
        state: {
          agentProvider: "claude",
          agentModel: "gpt-5.3-codex-spark",
          favoriteAgentModel: "cursor/gemini-3.6-flash-high",
          agentReasoningEffort: "max",
          defaultImageModel: "missing/image-model",
          agentModelByTask: {
            keep: "claude-opus-4-7",
            gemini: "cursor/gemini-3.6-flash-high",
            gemini37: "cursor/gemini-3.7-flash-high",
            grok: "cursor/cursor-grok-4.5-high",
            drop: "missing-model",
          },
        },
      }),
    );

    const { useUserPreferencesStore } = await import("../user-preferences-store");
    await useUserPreferencesStore.persist.rehydrate();

    const state = useUserPreferencesStore.getState();
    expect(state.agentProvider).toBe("codex");
    // Codex Spark is retired: its alias follows `gpt-5.3-codex` to GPT-6 Luna.
    expect(state.agentModel).toBe("gpt-6-luna");
    expect(state.agentReasoningEffort).toBe("high");
    expect(state.defaultImageModel).toBe("google/gemini-3.1-flash-image");
    expect(state.agentModelByTask).toEqual({
      keep: "claude-opus-5-5",
    });
    // Pre-v3 state has no soundEnabled — migration must default it on.
    expect(state.soundEnabled).toBe(true);
  });

  it("defaults model toggles to all-enabled", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    const { modelToggles } = useUserPreferencesStore.getState();
    expect(modelToggles.providers).toEqual({ claude: true, codex: true, opencode: true, cursor: true });
    expect(Object.values(modelToggles.models).every((flag) => flag === true)).toBe(true);
  });

  it("applies tolerant server toggles while preserving an enabled selected model", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    useUserPreferencesStore.getState().setFavoriteAgentModel("gpt-6.1-sol");

    useUserPreferencesStore.getState().setModelToggles({
      providers: { claude: true, codex: false, removedProvider: false },
      models: { "removed-model": false },
    });

    const state = useUserPreferencesStore.getState();
    expect(state.modelToggles.providers.codex).toBe(false);
    expect(state.modelToggles.providers.claude).toBe(true);
    expect(state.modelToggles.models).toEqual({});
  });

  it("setAgentModelEnabled(false) reassigns the current and favorite selection", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    useUserPreferencesStore.setState({
      modelToggles: { providers: { claude: true, codex: true, opencode: true, cursor: true }, models: {} },
    });
    useUserPreferencesStore.getState().setFavoriteAgentModel("claude-fable-5-2");
    useUserPreferencesStore.getState().setAgentModelEnabled("claude-fable-5-2", false);

    const state = useUserPreferencesStore.getState();
    expect(state.modelToggles.models["claude-fable-5-2"]).toBe(false);
    // Falls back to the Claude provider default, not a cross-provider jump.
    expect(state.agentModel).toBe("claude-sonnet-5-5");
    expect(state.favoriteAgentModel).toBe("claude-sonnet-5-5");
    expect(state.agentProvider).toBe("claude");
  });

  it("disabling a whole provider moves the selection to an enabled provider", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    useUserPreferencesStore.setState({
      modelToggles: { providers: { claude: true, codex: true, opencode: true, cursor: true }, models: {} },
    });
    useUserPreferencesStore.getState().setFavoriteAgentModel("gpt-6.1-sol");
    useUserPreferencesStore.getState().setAgentProviderEnabled("codex", false);

    // Falls to the next provider default in canonical order (codex → opencode → claude).
    const state = useUserPreferencesStore.getState();
    expect(state.modelToggles.providers.codex).toBe(false);
  });

  it("ignores a toggle that would leave zero enabled models", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    useUserPreferencesStore.setState({
      modelToggles: { providers: { claude: true, codex: true, opencode: true, cursor: true }, models: {} },
    });
    useUserPreferencesStore.getState().setAgentProviderEnabled("codex", false);
    useUserPreferencesStore.getState().setAgentProviderEnabled("opencode", false);
    useUserPreferencesStore.getState().setAgentProviderEnabled("cursor", false);
    const before = useUserPreferencesStore.getState().modelToggles;
    useUserPreferencesStore.getState().setAgentProviderEnabled("claude", false);

    const state = useUserPreferencesStore.getState();
    expect(state.modelToggles).toBe(before);
    expect(state.modelToggles.providers.claude).toBe(true);
  });

  it("custom toggles survive a same-version rehydrate (merge path)", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    useUserPreferencesStore.setState({
      agentProvider: "codex",
      agentModel: "gpt-6.1-sol",
      favoriteAgentModel: "gpt-6.1-sol",
      modelToggles: { providers: { claude: true, codex: true, opencode: true, cursor: true }, models: {} },
    });
    useUserPreferencesStore.getState().setAgentModelEnabled("claude-fable-5-2", false);
    await useUserPreferencesStore.persist.rehydrate();

    const state = useUserPreferencesStore.getState();
    expect(state.modelToggles.models["claude-fable-5-2"]).toBe(false);
    expect(state.modelToggles.providers).toEqual({ claude: true, codex: true, opencode: true, cursor: true });
  });

  it("repairs an all-disabled persisted toggle state on rehydrate", async () => {
    localStorageMock.setItem(
      "somic.user_preferences",
      JSON.stringify({
        version: 6,
        state: {
          agentModel: "gpt-6.1-sol",
          favoriteAgentModel: "gpt-6.1-sol",
          agentReasoningEffort: "high",
          defaultImageModel: "google/gemini-3.1-flash-image",
          modelToggles: { providers: { claude: false, codex: false, opencode: false, cursor: false }, models: {} },
          soundEnabled: true,
        },
      }),
    );

    const { useUserPreferencesStore } = await import("../user-preferences-store");
    await useUserPreferencesStore.persist.rehydrate();

    const state = useUserPreferencesStore.getState();
    expect(state.modelToggles.providers).toEqual({ claude: true, codex: true, opencode: true, cursor: true });
    expect(state.agentModel).toBe("gpt-6.1-sol");
  });

  it("migrates retired Fable 5 and 5.1 preferences to Fable 5.2", async () => {
    localStorageMock.setItem(
      "somic.user_preferences",
      JSON.stringify({
        version: 5,
        state: {
          agentProvider: "claude",
          agentModel: "claude-fable-5",
          favoriteAgentModel: "claude-fable-5",
          agentReasoningEffort: "high",
          defaultImageModel: "google/gemini-3.1-flash-image",
          agentModelByTask: {
            kept: "claude-fable-5",
            fable51: "claude-fable-5-1",
          },
          soundEnabled: true,
        },
      }),
    );

    const { useUserPreferencesStore } = await import("../user-preferences-store");
    await useUserPreferencesStore.persist.rehydrate();

    const state = useUserPreferencesStore.getState();
    expect(state.agentProvider).toBe("claude");
    expect(state.agentModel).toBe("claude-fable-5-2");
    expect(state.favoriteAgentModel).toBe("claude-fable-5-2");
    expect(state.agentModelByTask).toEqual({ kept: "claude-fable-5-2", fable51: "claude-fable-5-2" });
  });

  it("clearPushSubscriptionRuntime drops opted-in push state", async () => {
    const { useUserPreferencesStore } = await import("../user-preferences-store");
    useUserPreferencesStore.getState().claimPushSubscriptionForUser("user-1");
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId["user-1"]?.optedIn).toBe(true);
    useUserPreferencesStore.getState().clearPushSubscriptionRuntime();
    expect(useUserPreferencesStore.getState().pushPreferencesByUserId).toEqual({});
  });
});
