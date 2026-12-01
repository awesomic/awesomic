import { describe, expect, test } from "bun:test";
import {
  NO_DURABLE_STATE_REASONS,
  TURN_DISPOSITION_KINDS,
  type TurnDisposition,
  type TurnDispositionVisitor,
  visitTurnDisposition,
} from "../turn-disposition.ts";

describe("turn disposition", () => {
  test("keeps the queue outcome contract closed to the five durable facts", () => {
    expect(TURN_DISPOSITION_KINDS).toEqual(["settled", "requeued", "deferred", "no_durable_state", "crashed"]);
  });

  // `no_durable_state` is the one outcome that acks without a durable write, so
  // its producers are the one place this refactor can silently regress into the
  // stranded-`queued` bug. Growing this list means a new ack-with-no-write path
  // exists: prove the session is unreachable or unowned before widening it.
  test("keeps the ack-without-a-write reasons closed to the two unowned-session cases", () => {
    expect(NO_DURABLE_STATE_REASONS).toEqual(["session_missing", "registry_refused"]);
  });

  test("visits every disposition through one exhaustive handler", () => {
    const visited: string[] = [];
    const visitor = {
      settled: () => visited.push("settled"),
      requeued: () => visited.push("requeued"),
      deferred: () => visited.push("deferred"),
      no_durable_state: () => visited.push("no_durable_state"),
      crashed: (disposition) => visited.push(`crashed:${String(disposition.error)}`),
    } satisfies TurnDispositionVisitor<number>;

    const dispositions: TurnDisposition[] = [
      { kind: "settled" },
      { kind: "requeued" },
      { kind: "deferred", mode: "task_drain" },
      { kind: "no_durable_state", reason: "session_missing" },
      { kind: "crashed", error: "provider failed" },
    ];
    expect(dispositions.map((disposition) => visitTurnDisposition(disposition, visitor))).toEqual([1, 2, 3, 4, 5]);
    expect(visited).toEqual(["settled", "requeued", "deferred", "no_durable_state", "crashed:provider failed"]);
  });

  test("fails closed when untyped input reaches an unknown disposition", () => {
    expect(() =>
      visitTurnDisposition({ kind: "invented" } as unknown as TurnDisposition, {
        settled: () => undefined,
        requeued: () => undefined,
        deferred: () => undefined,
        no_durable_state: () => undefined,
        crashed: () => undefined,
      }),
    ).toThrow("Unhandled turn disposition: invented");
  });
});
