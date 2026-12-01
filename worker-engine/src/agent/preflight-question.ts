import type { AgentReasoningEffort } from "./providers/provider.ts";

/** Compatibility allowance for a pending question created by an older worker. */
export const BUILD_PREFLIGHT_SESSION_BUDGET_USD = 30;
export const BUILD_PREFLIGHT_CONFIRM_OPTION_ID = "start_build";
export const BUILD_PREFLIGHT_DECLINE_OPTION_ID = "not_now";
export const BUILD_PREFLIGHT_QUESTION_SOURCE_PREFIX = "studio:build-preflight:";

export interface BuildPreflightResumePayload {
  messageId: string;
  model?: string;
  imageModel?: string;
  videoModel?: string;
  reasoningEffort?: AgentReasoningEffort;
}

export type BuildPreflightDecision = "confirm" | "decline";

export function buildPreflightResumePayload(input: BuildPreflightResumePayload): BuildPreflightResumePayload {
  return {
    messageId: input.messageId,
    ...(input.model ? { model: input.model } : {}),
    ...(input.imageModel ? { imageModel: input.imageModel } : {}),
    ...(input.videoModel ? { videoModel: input.videoModel } : {}),
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
  };
}

export function parseBuildPreflightQuestionSource(
  source: string | null | undefined,
): BuildPreflightResumePayload | null {
  if (!source?.startsWith(BUILD_PREFLIGHT_QUESTION_SOURCE_PREFIX)) return null;
  try {
    const raw = JSON.parse(
      Buffer.from(source.slice(BUILD_PREFLIGHT_QUESTION_SOURCE_PREFIX.length), "base64url").toString("utf8"),
    ) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const value = raw as Record<string, unknown>;
    if (typeof value.messageId !== "string" || value.messageId.length < 1 || value.messageId.length > 128) return null;
    if (
      !optionalSafeString(value.model) ||
      !optionalSafeString(value.imageModel) ||
      !optionalSafeString(value.videoModel)
    ) {
      return null;
    }
    if (
      value.reasoningEffort !== undefined &&
      value.reasoningEffort !== "low" &&
      value.reasoningEffort !== "medium" &&
      value.reasoningEffort !== "high" &&
      value.reasoningEffort !== "xhigh"
    ) {
      return null;
    }
    return buildPreflightResumePayload({
      messageId: value.messageId,
      ...(typeof value.model === "string" ? { model: value.model } : {}),
      ...(typeof value.imageModel === "string" ? { imageModel: value.imageModel } : {}),
      ...(typeof value.videoModel === "string" ? { videoModel: value.videoModel } : {}),
      ...(typeof value.reasoningEffort === "string"
        ? { reasoningEffort: value.reasoningEffort as AgentReasoningEffort }
        : {}),
    });
  } catch {
    return null;
  }
}

export function preflightDecision(selectedOptionIds: readonly string[]): BuildPreflightDecision {
  if (selectedOptionIds.length !== 1) throw new Error("Expected exactly one build preflight decision");
  if (selectedOptionIds[0] === BUILD_PREFLIGHT_CONFIRM_OPTION_ID) return "confirm";
  if (selectedOptionIds[0] === BUILD_PREFLIGHT_DECLINE_OPTION_ID) return "decline";
  throw new Error("Expected exactly one build preflight decision");
}

function optionalSafeString(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.length > 0 && value.length <= 128);
}
