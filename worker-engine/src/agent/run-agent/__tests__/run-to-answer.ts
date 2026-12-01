import type { RunAgentCall, RunAgentOutcome, RunAgentRequest } from "../contract.ts";

type RunAgentFn = (call: RunAgentCall, signal: AbortSignal) => Promise<RunAgentOutcome> | undefined;

/** Start a sub-agent and wait until its answer: the outcome a caller ends up with. */
export async function runToAnswer(
  run: RunAgentFn,
  request: RunAgentRequest,
  signal: AbortSignal = new AbortController().signal,
): Promise<RunAgentOutcome> {
  let outcome = await run(request, signal);
  while (outcome?.ok && outcome.result.status === "running" && outcome.result.agent_id) {
    outcome = await run({ agent_id: outcome.result.agent_id }, signal);
  }
  if (!outcome) throw new Error("no handler answered");
  return outcome;
}
