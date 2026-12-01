import type { AgentEventEnvelope } from "../api/agent-session";

/** What every surface says while a sleeping project wakes. */
export const PROJECT_COMPUTER_STARTING_LABEL = "Starting the project computer…";

/**
 * True while the current user turn waits for the project's computer to wake or
 * boot: the latest lifecycle row since the user's message names
 * `runtimePreparation`, and no assistant output or later lifecycle row has
 * ended that wait.
 */
export function isPreparingProjectComputer(envelopes: readonly AgentEventEnvelope[]): boolean {
  for (let index = envelopes.length - 1; index >= 0; index -= 1) {
    const content = envelopes[index]?.content;
    if (!content) continue;
    if (content.type === "message") return false;
    if (content.type === "lifecycle") return content.runtimePreparation === "project_computer";
  }
  return false;
}
