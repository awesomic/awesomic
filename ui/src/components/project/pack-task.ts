/**
 * A pack the person already paid for, handed to the new-task composer (Black Friday, somic#5186).
 * The composer sends Human text through `send` instead of the usual talent create, so the task takes
 * the pack's own type and no talent-plan lock applies. The page that owns the pack builds it.
 */
export interface PackTask {
  /** The pack's own task type: the Planner is pinned to it and asks no type question. */
  taskTypeSlug: string | null;
  label: string;
  /** Sends the pack's task; resolves with the Studio task id to open. */
  send: (input: { projectId: string; brief: string }) => Promise<string>;
}

/**
 * The pack a New task send spends (core: the composer calls it on every render, pack or not): only a Human task for the vetted expert. A task assigned to a
 * teammate stays in Studio and never uses the pack.
 */
export function packForSend<P>(responsibility: string, teammatePicked: boolean, pack: P | null): P | null {
  return responsibility === "human" && !teammatePicked ? pack : null;
}
