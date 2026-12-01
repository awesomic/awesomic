import { ConflictError } from "@/shared/errors.ts";

export type TaskSource = "agent" | "human";

export function assertAgentTaskSource(
  source: TaskSource,
  action: "start an AI agent session" | "attach to an AI schedule",
): void {
  if (source === "human") {
    throw new ConflictError(`Talent tasks cannot ${action}`);
  }
}
