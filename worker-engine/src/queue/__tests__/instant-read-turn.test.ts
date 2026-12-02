import { describe, expect, test } from "bun:test";
import type { InstantReadPersistSlot } from "@/agent/instant-read.ts";
import { AGENT_BOOT_NOTE_KIND_INSTANT_READ, type AgentEventEnvelope } from "@/shared/types/events.ts";
import { startInstantReadTurn } from "../instant-read-turn.ts";

function note(text: string, seq: number): AgentEventEnvelope {
  return {
    id: "note-1",
    session_id: "session-1",
    seq,
    role: "system",
    message_type: "boot_note",
    content: { kind: AGENT_BOOT_NOTE_KIND_INSTANT_READ, text, turn_id: "turn-1" },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  } as AgentEventEnvelope;
}

/** An Instant Read whose generation and insert the test releases step by step. */
function controlledRun() {
  let finishGeneration: () => void = () => {};
  const generated = new Promise<void>((resolve) => {
    finishGeneration = resolve;
  });
  const slots: InstantReadPersistSlot[] = [];
  const run = async (persistSlot: () => Promise<InstantReadPersistSlot>) => {
    await generated;
    const slot = await persistSlot();
    slots.push(slot);
    if (slot.kind === "skip") return null;
    return note("Got it.", slot.kind === "reserved" ? slot.seq : 3);
  };
  return { run, finishGeneration, slots };
}

describe("startInstantReadTurn", () => {
  test("the turn starts at once; a note ready by prompt time goes into the prompt", async () => {
    const { run, finishGeneration, slots } = controlledRun();
    const turn = startInstantReadTurn(run);
    finishGeneration();
    await Bun.sleep(0);

    const state = await turn.settleForProviderPrompt(async () => 3);

    expect(state).toEqual({ note: "Got it.", reservedSeq: null });
    expect(slots).toEqual([{ kind: "next" }]);
  });

  test("a note still being written keeps the next slot, which the turn skips, and lands there later", async () => {
    const { run, finishGeneration, slots } = controlledRun();
    const turn = startInstantReadTurn(run);

    const state = await turn.settleForProviderPrompt(async () => 4);
    expect(state).toEqual({ note: null, reservedSeq: 5 });

    finishGeneration();
    await Bun.sleep(0);
    await Bun.sleep(0);
    expect(slots).toEqual([{ kind: "reserved", seq: 5 }]);
  });

  test("a turn that ends before its prompt never persists the note", async () => {
    const { run, finishGeneration, slots } = controlledRun();
    const turn = startInstantReadTurn(run);

    await turn.abandon();
    finishGeneration();
    await Bun.sleep(0);
    await Bun.sleep(0);

    expect(slots).toEqual([{ kind: "skip" }]);
    expect(await turn.settleForProviderPrompt(async () => 9)).toEqual({ note: null, reservedSeq: null });
  });

  test("an insert already under way finishes before the turn takes its first sequence number", async () => {
    let releaseInsert: () => void = () => {};
    const inserted = new Promise<void>((resolve) => {
      releaseInsert = resolve;
    });
    const order: string[] = [];
    const turn = startInstantReadTurn(async (persistSlot) => {
      await persistSlot();
      await inserted;
      order.push("note inserted");
      return note("Got it.", 3);
    });
    await Bun.sleep(0);

    const settling = turn.settleForProviderPrompt(async () => {
      order.push("turn read its start");
      return 3;
    });
    releaseInsert();
    const state = await settling;

    expect(state.note).toBe("Got it.");
    expect(order).toEqual(["note inserted"]);
  });

  test("a usage-ledger failure still fails the turn at prompt time", async () => {
    const turn = startInstantReadTurn(async () => {
      throw new Error("token usage persistence failed");
    });
    await Bun.sleep(0);

    await expect(turn.settleForProviderPrompt(async () => 1)).rejects.toThrow("token usage persistence failed");
  });

  test("a failed sequence read at prompt time drops the note instead of leaving it waiting", async () => {
    const { run, finishGeneration, slots } = controlledRun();
    const turn = startInstantReadTurn(run);

    await expect(
      turn.settleForProviderPrompt(async () => {
        throw new Error("store unavailable");
      }),
    ).rejects.toThrow("store unavailable");
    await turn.abandon();
    finishGeneration();
    await Bun.sleep(0);
    await Bun.sleep(0);

    expect(slots).toEqual([{ kind: "skip" }]);
  });

  test("a ledger failure after the prompt went out without the note is reported once, not lost", async () => {
    let failLedger: () => void = () => {};
    const ledger = new Promise<void>((_, reject) => {
      failLedger = () => reject(new Error("token usage persistence failed"));
    });
    const late: unknown[] = [];
    const turn = startInstantReadTurn(
      async () => {
        await ledger;
        return null;
      },
      (error) => late.push(error),
    );

    expect(await turn.settleForProviderPrompt(async () => 2)).toEqual({ note: null, reservedSeq: 3 });
    failLedger();
    await Bun.sleep(0);
    await turn.abandon();
    await Bun.sleep(0);

    expect(late).toHaveLength(1);
    expect(String(late[0])).toContain("token usage persistence failed");
  });

  test("a ledger failure the prompt awaited fails the turn there and is not reported again", async () => {
    const late: unknown[] = [];
    const turn = startInstantReadTurn(
      async () => {
        throw new Error("token usage persistence failed");
      },
      (error) => late.push(error),
    );
    await Bun.sleep(0);

    await expect(turn.settleForProviderPrompt(async () => 1)).rejects.toThrow("token usage persistence failed");
    await turn.abandon();
    await Bun.sleep(0);
    expect(late).toEqual([]);
  });

  test("a ledger failure of an abandoned turn is reported", async () => {
    const late: unknown[] = [];
    const turn = startInstantReadTurn(
      async (persistSlot) => {
        await persistSlot();
        throw new Error("token usage persistence failed");
      },
      (error) => late.push(error),
    );
    await Bun.sleep(0);

    await turn.abandon();
    await Bun.sleep(0);
    expect(late).toHaveLength(1);
  });

  test("a worker row and the note's insert never read the next sequence number at the same time", async () => {
    const order: string[] = [];
    let releaseInsert: () => void = () => {};
    const insertDone = new Promise<void>((resolve) => {
      releaseInsert = resolve;
    });
    const turn = startInstantReadTurn(async (persistSlot) => {
      await persistSlot();
      order.push("note insert start");
      await insertDone;
      order.push("note insert end");
      return note("Got it.", 3);
    });
    await Bun.sleep(0);
    await Bun.sleep(0);

    const row = turn.exclusiveSeqWrite(async (seqFloor) => {
      order.push(`worker row (floor ${seqFloor})`);
    });
    await Bun.sleep(0);
    releaseInsert();
    await row;

    expect(order).toEqual(["note insert start", "note insert end", "worker row (floor 0)"]);
  });

  test("a note that becomes ready while a worker row is being written waits for it", async () => {
    const { run, finishGeneration, slots } = controlledRun();
    const turn = startInstantReadTurn(run);
    let releaseRow: () => void = () => {};
    const rowWritten = new Promise<void>((resolve) => {
      releaseRow = resolve;
    });
    const row = turn.exclusiveSeqWrite(() => rowWritten);

    finishGeneration();
    await Bun.sleep(0);
    await Bun.sleep(0);
    expect(slots).toEqual([]);
    releaseRow();
    await row;
    await Bun.sleep(0);
    await Bun.sleep(0);

    expect(slots).toEqual([{ kind: "next" }]);
  });

  test("after a reservation a worker row is told to land above the reserved slot", async () => {
    const { run } = controlledRun();
    const turn = startInstantReadTurn(run);
    await turn.settleForProviderPrompt(async () => 4);

    expect(await turn.exclusiveSeqWrite(async (seqFloor) => seqFloor)).toBe(5);
  });

  test("the reservation waits for a worker row still being written and takes the number after it", async () => {
    const { run } = controlledRun();
    const turn = startInstantReadTurn(run);
    let latest = 4;
    let releaseRow: () => void = () => {};
    const rowWritten = new Promise<void>((resolve) => {
      releaseRow = resolve;
    });
    const row = turn.exclusiveSeqWrite(async () => {
      await rowWritten;
      latest = 5;
    });

    const settling = turn.settleForProviderPrompt(async () => latest);
    await Bun.sleep(0);
    releaseRow();
    await row;

    expect(await settling).toEqual({ note: null, reservedSeq: 6 });
  });

  test("a note asking for its slot just as the prompt reserves one never deadlocks the two", async () => {
    let releaseRow: () => void = () => {};
    const rowWritten = new Promise<void>((resolve) => {
      releaseRow = resolve;
    });
    const slots: InstantReadPersistSlot[] = [];
    let askForSlot: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      askForSlot = resolve;
    });
    const turn = startInstantReadTurn(async (persistSlot) => {
      await ready;
      slots.push(await persistSlot());
      return null;
    });
    // A worker row holds the lock; the note queues behind it, then the prompt reserves.
    const row = turn.exclusiveSeqWrite(() => rowWritten);
    askForSlot();
    await Bun.sleep(0);
    const settling = turn.settleForProviderPrompt(async () => 7);
    releaseRow();
    await row;

    expect(await settling).toEqual({ note: null, reservedSeq: 8 });
    await Bun.sleep(0);
    expect(slots).toEqual([{ kind: "reserved", seq: 8 }]);
  });
});
