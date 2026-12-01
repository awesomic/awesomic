import { capabilityRow } from "@/agent/model-capabilities/catalog.ts";

/**
 * Raw `effort` with adaptive thinking (Opus, Fable, Sonnet/Haiku 5.5) versus a
 * manual thinking budget (Sonnet 5 and older). A catalog row decides; an id
 * the catalog does not know keeps the Opus/Fable family rule.
 */
export function supportsClaudeEffortModel(model: string | undefined): boolean {
  const row = model ? capabilityRow(model) : null;
  if (row?.provider === "claude") return row.effort.expression === "sdk_field";
  const normalized = model?.toLowerCase() ?? "";
  return normalized.includes("opus") || normalized.includes("fable");
}
