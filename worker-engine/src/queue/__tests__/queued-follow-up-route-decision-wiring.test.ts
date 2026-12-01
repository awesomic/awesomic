/**
 * A follow-up queued behind a running turn must carry its route decision.
 *
 * `chat-route-decision-contract.test.ts` proves the decision survives the
 * context round-trip. That is not enough on its own: the busy path persists the
 * message LATER, so the decision has to be put on the queue payload by the
 * producer and written back by the consumer. Delete either half and every
 * behavioural test still passes, because the shape is fine — the field simply
 * never travels. This file is the guard for that seam.
 *
 * The failure it prevents is the one #1797 exists to remove: a message reaching
 * a provider with no durable record of the route it was admitted under, and
 * nothing for the worker to refuse a stale route against. It bites only when a
 * user sends a second message while the first is still streaming.
 *
 * Position and presence are asserted against the source because both seams sit
 * inside long closures with no injectable boundary, the same shape as
 * `agent-worker-runtime-lifecycle-wiring.test.ts`.
 *
 * CI lane: the `queue` area of the "Worker suites" step, which does not exclude
 * this file.
 */

import { describe, expect, test } from "bun:test";

const worker = await Bun.file(new URL("../agent-worker.ts", import.meta.url)).text();
const submit = await Bun.file(new URL("../../api/lib/agent-turn-submit.ts", import.meta.url)).text();

function contains(source: string, needle: string, where: string): void {
  expect({ where, needle, found: source.includes(needle) }).toEqual({ where, needle, found: true });
}

describe("the queued follow-up path carries its route decision end to end", () => {
  test("the producer puts the admitted decision on the queue payload", () => {
    // Without this the decision resolved at admission is dropped on the floor
    // for every follow-up sent while a turn streams.
    contains(submit, "routeDecision: serializeRouteDecision(decision),", "agent-turn-submit.ts queued enqueue");
  });

  test("the consumer binds that decision to the job before persisting it", () => {
    // Structural validity is not provenance. Without this call a decision from
    // another job — valid, parseable, and about a different route — becomes the
    // receipt this turn's revalidation is cut against.
    //
    // `queued-route-decision-binding.test.ts` proves the guard refuses those.
    // It cannot prove the guard is REACHED, which is the half that rots: delete
    // the call and every behavioural test still passes.
    contains(worker, "assertQueuedRouteDecisionBinding(parsedRouteDecision, {", "agent-worker.ts queued persistence");
    contains(worker, "sessionProvider: session.provider,", "agent-worker.ts binding facts");
  });

  test("the producer sends it on the SAME call that queues the turn", () => {
    // Guards against it drifting onto some other enqueue: the decision and the
    // queued user message have to travel together or neither is durable.
    const enqueue = submit.indexOf("queuedUserMessage: turnInput.content,");
    expect(enqueue).toBeGreaterThan(-1);
    const decision = submit.indexOf("routeDecision: serializeRouteDecision(decision),", enqueue);
    expect(decision).toBeGreaterThan(enqueue);
    // Same object literal, not a later unrelated call.
    expect(submit.slice(enqueue, decision)).not.toContain("enqueueAgentTurn(");
  });

  test("the consumer writes it into the delayed message's execution context", () => {
    contains(
      worker,
      "...(payload.routeDecision ? { [AGENT_MESSAGE_ROUTE_DECISION_FIELD]: payload.routeDecision } : {}),",
      "persistQueuedUserMessage",
    );
  });

  test("the consumer writes it before the receipt is asserted, not after", () => {
    // The parsed context is what `assertQueuedExecutionRouteReceipt` validates;
    // a decision added afterwards would bypass that boundary parse.
    const write = worker.indexOf("[AGENT_MESSAGE_ROUTE_DECISION_FIELD]: payload.routeDecision");
    const assertReceipt = worker.indexOf("assertQueuedExecutionRouteReceipt(payload, session, parsedExecutionContext)");
    expect(write).toBeGreaterThan(-1);
    expect(assertReceipt).toBeGreaterThan(-1);
    expect(write).toBeLessThan(assertReceipt);
  });
});
