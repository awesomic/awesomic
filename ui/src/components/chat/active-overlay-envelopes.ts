import type { AgentEventEnvelope } from "../../api/agent-session";
import { buildImageToolResultMap, isImageToolName } from "../../lib/agent-image-previews";
import { isPlanningToolName } from "../../lib/agent-task-plan";
import { isSubagentEnvelope } from "../../lib/agent-transcript-groups";
import { parseImagegenSingleImage, parseImagegenVariants } from "../../lib/imagegen-tool-result";

function isActiveOverlayEnvelope(envelope: AgentEventEnvelope): boolean {
  return (
    envelope.content.type === "thinking" ||
    envelope.content.type === "tool_use" ||
    envelope.content.type === "tool_result" ||
    envelope.content.type === "sub_agent" ||
    envelope.content.type === "tool_summary" ||
    envelope.content.type === "lifecycle" ||
    envelope.content.type === "boot_note" ||
    envelope.content.type === "error"
  );
}

export function filterActiveOverlayEnvelopes(
  envelopes: readonly AgentEventEnvelope[],
  durableEnvelopeIds: ReadonlySet<string>,
): readonly AgentEventEnvelope[] {
  const persistedPlanToolUseIds = new Set<string>();
  const persistedImageToolEnvelopeIds = new Set<string>();
  const persistedImageToolUseIds = new Set<string>();
  const imageToolResults = buildImageToolResultMap(envelopes);
  let pendingImageTools: AgentEventEnvelope[] = [];

  for (const envelope of envelopes) {
    if (
      envelope.content.type === "tool_use" &&
      isPlanningToolName(envelope.content.toolName) &&
      durableEnvelopeIds.has(envelope.id)
    ) {
      persistedPlanToolUseIds.add(envelope.content.toolUseId);
    }

    if (envelope.content.type === "tool_use" && isImageToolName(envelope.content.toolName)) {
      pendingImageTools.push(envelope);
      continue;
    }
    if (envelope.content.type !== "message") continue;
    if (isSubagentEnvelope(envelope)) continue;
    if (envelope.content.role === "assistant" && durableEnvelopeIds.has(envelope.id)) {
      for (const tool of pendingImageTools) {
        const result = imageToolResults.get(tool.id);
        if (
          result &&
          !result.isError &&
          (parseImagegenVariants(result.output) !== null || parseImagegenSingleImage(result.output) !== null)
        ) {
          persistedImageToolEnvelopeIds.add(tool.id);
          if (tool.content.type === "tool_use") persistedImageToolUseIds.add(tool.content.toolUseId);
        }
      }
    }
    pendingImageTools = [];
  }
  return envelopes.filter((envelope) => {
    if (!isActiveOverlayEnvelope(envelope)) return false;
    if (envelope.content.type === "boot_note" && durableEnvelopeIds.has(envelope.id)) {
      return false;
    }
    if (envelope.content.type === "error" && durableEnvelopeIds.has(envelope.id)) {
      return false;
    }
    if (
      envelope.content.type === "tool_use" &&
      isPlanningToolName(envelope.content.toolName) &&
      durableEnvelopeIds.has(envelope.id)
    ) {
      return false;
    }
    if (envelope.content.type === "tool_result" && persistedPlanToolUseIds.has(envelope.content.toolUseId)) {
      return false;
    }
    if (envelope.content.type === "tool_use" && persistedImageToolEnvelopeIds.has(envelope.id)) {
      return false;
    }
    if (envelope.content.type === "tool_result" && persistedImageToolUseIds.has(envelope.content.toolUseId)) {
      return false;
    }
    return true;
  });
}
