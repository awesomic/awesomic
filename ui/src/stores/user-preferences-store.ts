import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  type AgentModelToggles,
  DEFAULT_AGENT_MODEL_TOGGLES,
  hasEnabledAgentModel,
  normalizeAgentModelToggles,
  resolveEnabledAgentModel,
  togglesWithModel,
  togglesWithProvider,
} from "../lib/agent-model-toggles";
import {
  AGENT_REASONING_EFFORTS,
  type AgentModelId,
  type AgentReasoningEffort,
  DEFAULT_AGENT_MODEL_ID,
  DEFAULT_AGENT_REASONING_EFFORT,
  getAgentProviderForModel,
  normalizeAgentModelId,
} from "../lib/agent-models";
import { closeDesktopTaskNotifications } from "../lib/desktop-native-notifications";
import { DEFAULT_IMAGE_MODEL_ID, type ImageModelId, normalizeImageModelId } from "../lib/image-models";
import { forgetPushDeviceOwner, rememberPushDeviceOwner } from "../lib/push-device-owner";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";
import { DEFAULT_VIDEO_MODEL_ID, normalizeVideoModelId, type VideoModelId } from "../lib/video-models";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

export type { AgentProvider } from "../api/agent-session";

import type { AgentProvider } from "../api/agent-session";

export interface PushPreference {
  hidePreview: boolean;
  optedIn: boolean;
}

interface LegacyPushPreferenceState {
  pushHidePreview?: unknown;
  pushSubscriptionOwnerUserId?: unknown;
}

const DEFAULT_PUSH_PREFERENCE: PushPreference = { hidePreview: false, optedIn: false };

function normalizePushPreferences(value: unknown): Record<string, PushPreference> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const preferences: Record<string, PushPreference> = {};
  for (const [userId, preference] of Object.entries(value)) {
    if (!userId || !preference || typeof preference !== "object" || Array.isArray(preference)) continue;
    const candidate = preference as Partial<PushPreference>;
    preferences[userId] = {
      hidePreview: candidate.hidePreview === true,
      optedIn: candidate.optedIn === true,
    };
  }
  return preferences;
}

export function pushPreferenceForUser(
  preferences: Record<string, PushPreference>,
  userId: string | undefined,
): PushPreference {
  return userId ? (preferences[userId] ?? DEFAULT_PUSH_PREFERENCE) : DEFAULT_PUSH_PREFERENCE;
}

function normalizeReasoningEffort(effort: unknown): AgentReasoningEffort {
  return typeof effort === "string" && AGENT_REASONING_EFFORTS.includes(effort as AgentReasoningEffort)
    ? (effort as AgentReasoningEffort)
    : DEFAULT_AGENT_REASONING_EFFORT;
}

function isRecognizedStoredAgentModel(model: unknown): model is string {
  return (
    typeof model === "string" &&
    (normalizeAgentModelId(model) !== DEFAULT_AGENT_MODEL_ID || model === DEFAULT_AGENT_MODEL_ID)
  );
}

function normalizeTaskAgentModelMap(raw: unknown): Record<string, AgentModelId> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries: Record<string, AgentModelId> = {};
  for (const [taskId, model] of Object.entries(raw)) {
    if (typeof taskId !== "string" || taskId.length === 0 || !isRecognizedStoredAgentModel(model)) continue;
    entries[taskId] = normalizeAgentModelId(model);
  }
  return entries;
}

function normalizeTaskReasoningEffortMap(raw: unknown): Record<string, AgentReasoningEffort> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries: Record<string, AgentReasoningEffort> = {};
  for (const [taskId, effort] of Object.entries(raw)) {
    if (taskId.length === 0 || typeof effort !== "string") continue;
    if (!AGENT_REASONING_EFFORTS.includes(effort as AgentReasoningEffort)) continue;
    entries[taskId] = effort as AgentReasoningEffort;
  }
  return entries;
}

function normalizePersistedPreferences(
  state: Partial<UserPreferencesState>,
  fallback: UserPreferencesState,
): UserPreferencesState {
  const modelToggles = normalizeAgentModelToggles(state.modelToggles);
  // Keep the invariant "current selection is enabled" at the rehydrate boundary too.
  const agentModel = resolveEnabledAgentModel(modelToggles, normalizeAgentModelId(state.agentModel));
  const favoriteAgentModel = resolveEnabledAgentModel(modelToggles, normalizeAgentModelId(state.favoriteAgentModel));
  const agentModelByTask = normalizeTaskAgentModelMap(state.agentModelByTask);
  const agentReasoningEffort = normalizeReasoningEffort(state.agentReasoningEffort);
  const agentReasoningEffortByTask = normalizeTaskReasoningEffortMap(state.agentReasoningEffortByTask);
  const defaultImageModel = normalizeImageModelId(state.defaultImageModel);
  const defaultVideoModel = normalizeVideoModelId(state.defaultVideoModel);
  // Sound defaults on for sessions persisted before v3 introduced it.
  const soundEnabled = typeof state.soundEnabled === "boolean" ? state.soundEnabled : true;
  const pushPreferencesByUserId = normalizePushPreferences(state.pushPreferencesByUserId);
  // Version 9 was single-owner. Preserve only that owner's consent when
  // migrating into the user-keyed state; no other account inherits it.
  const legacy = state as LegacyPushPreferenceState;
  if (typeof legacy.pushSubscriptionOwnerUserId === "string") {
    pushPreferencesByUserId[legacy.pushSubscriptionOwnerUserId] = {
      hidePreview: legacy.pushHidePreview === true,
      optedIn: true,
    };
  }
  return {
    ...fallback,
    agentProvider: getAgentProviderForModel(agentModel),
    agentModel,
    favoriteAgentModel,
    agentModelByTask,
    agentReasoningEffort,
    agentReasoningEffortByTask,
    defaultImageModel,
    defaultVideoModel,
    modelToggles,
    soundEnabled,
    pushPreferencesByUserId,
  };
}

interface UserPreferencesState {
  agentProvider: AgentProvider;
  agentModel: AgentModelId;
  favoriteAgentModel: AgentModelId;
  agentModelByTask: Record<string, AgentModelId>;
  agentReasoningEffort: AgentReasoningEffort;
  /**
   * Effort a person picked in one chat whose agent-chosen effort would
   * otherwise apply (a chat another chat's agent created). Other chats follow
   * the global `agentReasoningEffort`.
   */
  agentReasoningEffortByTask: Record<string, AgentReasoningEffort>;
  defaultImageModel: ImageModelId;
  defaultVideoModel: VideoModelId;
  /** Per-user picker visibility for providers/models. Missing key = enabled. */
  modelToggles: AgentModelToggles;
  /** Play a soft chime when the agent finishes a turn. On by default. */
  soundEnabled: boolean;
  /** Browser-local opt-in and privacy state keyed by authenticated principal. */
  pushPreferencesByUserId: Record<string, PushPreference>;
  setAgentProvider: (provider: AgentProvider) => void;
  setAgentModel: (model: AgentModelId) => void;
  setFavoriteAgentModel: (model: AgentModelId) => void;
  setTaskAgentModel: (taskId: string, model: AgentModelId) => void;
  setAgentReasoningEffort: (effort: AgentReasoningEffort) => void;
  setTaskAgentReasoningEffort: (taskId: string, effort: AgentReasoningEffort) => void;
  setDefaultImageModel: (model: ImageModelId) => void;
  setDefaultVideoModel: (model: VideoModelId) => void;
  setAgentProviderEnabled: (provider: AgentProvider, enabled: boolean) => void;
  setAgentModelEnabled: (model: AgentModelId, enabled: boolean) => void;
  setModelToggles: (toggles: unknown) => void;
  restoreModelAvailability: (snapshot: ModelAvailabilitySnapshot) => void;
  setSoundEnabled: (enabled: boolean) => void;
  setPushHidePreview: (userId: string, enabled: boolean) => void;
  claimPushSubscriptionForUser: (userId: string) => void;
  clearPushSubscriptionRuntime: () => void;
  resetAuthenticatedPreferences: () => void;
}

export interface ModelAvailabilitySnapshot {
  agentProvider: AgentProvider;
  agentModel: AgentModelId;
  favoriteAgentModel: AgentModelId;
  modelToggles: AgentModelToggles;
}

export function modelAvailabilitySnapshot(state: UserPreferencesState): ModelAvailabilitySnapshot {
  return {
    agentProvider: state.agentProvider,
    agentModel: state.agentModel,
    favoriteAgentModel: state.favoriteAgentModel,
    modelToggles: state.modelToggles,
  };
}

/**
 * Apply new toggles while keeping the current/favorite selection enabled.
 * No-ops (returns an empty patch) when the change would leave zero enabled
 * models — the settings UI disables those switches, this is the backstop.
 */
function applyModelToggles(
  state: UserPreferencesState,
  modelToggles: AgentModelToggles,
): Partial<UserPreferencesState> {
  if (!hasEnabledAgentModel(modelToggles)) return {};
  const agentModel = resolveEnabledAgentModel(modelToggles, state.agentModel);
  const favoriteAgentModel = resolveEnabledAgentModel(modelToggles, state.favoriteAgentModel);
  return {
    modelToggles,
    agentModel,
    favoriteAgentModel,
    agentProvider: getAgentProviderForModel(agentModel),
  };
}

export const useUserPreferencesStore = create<UserPreferencesState>()(
  persist(
    (set) => ({
      agentProvider: getAgentProviderForModel(DEFAULT_AGENT_MODEL_ID),
      agentModel: DEFAULT_AGENT_MODEL_ID,
      favoriteAgentModel: DEFAULT_AGENT_MODEL_ID,
      agentModelByTask: {},
      agentReasoningEffort: DEFAULT_AGENT_REASONING_EFFORT,
      agentReasoningEffortByTask: {},
      defaultImageModel: DEFAULT_IMAGE_MODEL_ID,
      defaultVideoModel: DEFAULT_VIDEO_MODEL_ID,
      modelToggles: DEFAULT_AGENT_MODEL_TOGGLES,
      soundEnabled: true,
      pushPreferencesByUserId: {},
      setAgentProvider: (agentProvider) => set({ agentProvider }),
      setAgentModel: (agentModel) => set({ agentModel, agentProvider: getAgentProviderForModel(agentModel) }),
      setFavoriteAgentModel: (favoriteAgentModel) =>
        set({
          favoriteAgentModel,
          agentModel: favoriteAgentModel,
          agentProvider: getAgentProviderForModel(favoriteAgentModel),
        }),
      setTaskAgentModel: (taskId, agentModel) =>
        set((state) => ({
          agentModelByTask: { ...state.agentModelByTask, [taskId]: agentModel },
        })),
      setAgentReasoningEffort: (agentReasoningEffort) => set({ agentReasoningEffort }),
      setTaskAgentReasoningEffort: (taskId, agentReasoningEffort) =>
        set((state) => ({
          agentReasoningEffortByTask: { ...state.agentReasoningEffortByTask, [taskId]: agentReasoningEffort },
        })),
      setDefaultImageModel: (defaultImageModel) => set({ defaultImageModel }),
      setDefaultVideoModel: (defaultVideoModel) => set({ defaultVideoModel }),
      setAgentProviderEnabled: (provider, enabled) =>
        set((state) => applyModelToggles(state, togglesWithProvider(state.modelToggles, provider, enabled))),
      setAgentModelEnabled: (model, enabled) =>
        set((state) => applyModelToggles(state, togglesWithModel(state.modelToggles, model, enabled))),
      setModelToggles: (toggles) => set((state) => applyModelToggles(state, normalizeAgentModelToggles(toggles))),
      restoreModelAvailability: (snapshot) => set(snapshot),
      setSoundEnabled: (soundEnabled) => set({ soundEnabled }),
      setPushHidePreview: (userId, hidePreview) =>
        set((state) => ({
          pushPreferencesByUserId: {
            ...state.pushPreferencesByUserId,
            [userId]: { ...pushPreferenceForUser(state.pushPreferencesByUserId, userId), hidePreview },
          },
        })),
      claimPushSubscriptionForUser: (userId) =>
        set((state) => ({
          pushPreferencesByUserId: {
            ...state.pushPreferencesByUserId,
            [userId]: { ...pushPreferenceForUser(state.pushPreferencesByUserId, userId), optedIn: true },
          },
        })),
      clearPushSubscriptionRuntime: () => {
        closeDesktopTaskNotifications();
        forgetPushDeviceOwner();
        set({ pushPreferencesByUserId: {} });
      },
      resetAuthenticatedPreferences: () => {
        closeDesktopTaskNotifications();
        set({
          agentProvider: getAgentProviderForModel(DEFAULT_AGENT_MODEL_ID),
          agentModel: DEFAULT_AGENT_MODEL_ID,
          favoriteAgentModel: DEFAULT_AGENT_MODEL_ID,
          agentModelByTask: {},
          agentReasoningEffort: DEFAULT_AGENT_REASONING_EFFORT,
          agentReasoningEffortByTask: {},
          defaultImageModel: DEFAULT_IMAGE_MODEL_ID,
          defaultVideoModel: DEFAULT_VIDEO_MODEL_ID,
          modelToggles: DEFAULT_AGENT_MODEL_TOGGLES,
          soundEnabled: true,
          pushPreferencesByUserId: {},
        });
      },
    }),
    {
      name: STORAGE_KEYS.userPreferences,
      storage: createJSONStorage(() => localStateStorage),
      version: 10,
      migrate: (persisted) => {
        if (!persisted || typeof persisted !== "object") return persisted;
        const state = persisted as Partial<UserPreferencesState> & LegacyPushPreferenceState;
        return {
          agentModel: normalizeAgentModelId(state.agentModel),
          favoriteAgentModel: normalizeAgentModelId(state.favoriteAgentModel),
          agentModelByTask: normalizeTaskAgentModelMap(state.agentModelByTask),
          agentReasoningEffort: normalizeReasoningEffort(state.agentReasoningEffort),
          agentReasoningEffortByTask: normalizeTaskReasoningEffortMap(state.agentReasoningEffortByTask),
          defaultImageModel: normalizeImageModelId(state.defaultImageModel),
          defaultVideoModel: normalizeVideoModelId(state.defaultVideoModel),
          modelToggles: normalizeAgentModelToggles(state.modelToggles),
          soundEnabled: typeof state.soundEnabled === "boolean" ? state.soundEnabled : true,
          pushPreferencesByUserId: normalizePushPreferences(state.pushPreferencesByUserId),
          ...(typeof state.pushSubscriptionOwnerUserId === "string"
            ? {
                pushPreferencesByUserId: {
                  [state.pushSubscriptionOwnerUserId]: {
                    hidePreview: state.pushHidePreview === true,
                    optedIn: true,
                  },
                },
              }
            : {}),
        };
      },
      merge: (persisted, current) => {
        if (!persisted || typeof persisted !== "object") return current;
        return normalizePersistedPreferences(persisted as Partial<UserPreferencesState>, current);
      },
    },
  ),
);

registerAuthenticatedStateReset("user-preferences-store", () => {
  // Before the wipe forgets it, remember whose notifications were on here and how
  // private they were: only that person gets them back without a first-time ask.
  // This runs ahead of the raw storage wipe, which keeps the owner key on purpose.
  const optedIn = Object.entries(useUserPreferencesStore.getState().pushPreferencesByUserId).filter(
    ([, preference]) => preference.optedIn,
  );
  const [owner] = optedIn;
  if (owner && optedIn.length === 1) rememberPushDeviceOwner({ userId: owner[0], hidePreview: owner[1].hidePreview });
  useUserPreferencesStore.getState().resetAuthenticatedPreferences();
});
