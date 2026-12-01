import { useCallback } from "react";
import type { AgentProvider } from "@/api/agent-session";
import { type AgentReasoningEffort, type ModelId, resolveTaskScopedAgentModel } from "@/lib/agent-models";
import {
  trialAgentReasoningEffort,
  trialModelSwitchNote,
  trialTaskModel,
  useTrialModelPolicy,
} from "@/lib/trial-model-policy";
import { useUserPreferencesStore } from "@/stores/user-preferences-store";

/**
 * Effort the composer starts on in one chat: the person's own pick in this chat,
 * else the effort another chat's agent created it with, else the global choice.
 */
export function resolveTaskReasoningEffort(input: {
  taskEffort: AgentReasoningEffort | undefined;
  requestedEffort: AgentReasoningEffort | null;
  globalEffort: AgentReasoningEffort;
}): AgentReasoningEffort {
  return input.taskEffort ?? input.requestedEffort ?? input.globalEffort;
}

/**
 * The composer's agent model and reasoning effort for one chat, and how a
 * change is kept. A model pick is always per chat. An effort pick is global,
 * except in a chat that started on an agent-chosen effort: there it is also
 * kept for that chat, so the chosen effort never overrides the person's pick.
 *
 * On a free trial a saved model the trial cannot run opens on a trial model,
 * with a one-line note, and a saved High or Extra High reads as the trial
 * default (`trial-model-policy.ts`).
 */
export function useTaskAgentSelection(input: {
  taskId: string | undefined;
  sessionModel: ModelId | null;
  sessionProvider: AgentProvider | null;
  sessionRequestedEffort: AgentReasoningEffort | null;
}) {
  const { taskId, sessionRequestedEffort } = input;
  const favoriteModel = useUserPreferencesStore((s) => s.favoriteAgentModel);
  const taskModel = useUserPreferencesStore((s) => (taskId ? s.agentModelByTask[taskId] : undefined));
  const trialPolicy = useTrialModelPolicy();
  const { model, switched } = trialTaskModel(
    trialPolicy,
    resolveTaskScopedAgentModel({
      taskModel,
      sessionModel: input.sessionModel,
      favoriteModel,
      sessionProvider: input.sessionProvider,
    }),
  );
  const globalEffort = useUserPreferencesStore((s) => s.agentReasoningEffort);
  const taskEffort = useUserPreferencesStore((s) => (taskId ? s.agentReasoningEffortByTask[taskId] : undefined));
  const reasoning = trialAgentReasoningEffort(
    trialPolicy,
    model,
    resolveTaskReasoningEffort({ taskEffort, requestedEffort: sessionRequestedEffort, globalEffort }),
  );
  const setTaskAgentModel = useUserPreferencesStore((s) => s.setTaskAgentModel);
  const setGlobalEffort = useUserPreferencesStore((s) => s.setAgentReasoningEffort);
  const setTaskEffort = useUserPreferencesStore((s) => s.setTaskAgentReasoningEffort);
  const onModelChange = useCallback(
    (next: ModelId) => {
      if (taskId) setTaskAgentModel(taskId, next);
    },
    [setTaskAgentModel, taskId],
  );
  const onReasoningChange = useCallback(
    (next: AgentReasoningEffort) => {
      setGlobalEffort(next);
      if (taskId && sessionRequestedEffort) setTaskEffort(taskId, next);
    },
    [setGlobalEffort, setTaskEffort, taskId, sessionRequestedEffort],
  );
  return {
    model,
    favoriteModel,
    imageModel: useUserPreferencesStore((s) => s.defaultImageModel),
    videoModel: useUserPreferencesStore((s) => s.defaultVideoModel),
    setFavoriteModel: useUserPreferencesStore((s) => s.setFavoriteAgentModel),
    reasoning,
    onModelChange,
    onReasoningChange,
    /** "Switched to {model} for your free trial." when the saved model is not a trial model. */
    trialModelNote: switched ? trialModelSwitchNote(model) : null,
  };
}
