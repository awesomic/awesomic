import { describe, expect, it } from "bun:test";

import {
  mergeSequencedTimelineRows,
  placeTurnActivityLast,
  type TurnRowPart,
  timelineRowGap,
  timelineTurnPart,
  trailingTurnCardIndex,
} from "../timeline-row-helpers";

describe("mergeSequencedTimelineRows", () => {
  it("keeps sequenced messages ordered when timestamped rows are woven between them", () => {
    const instantRead = { id: "instant-read", sortMs: 20 };
    const assistantReply = { id: "assistant-reply", sortMs: 10 };
    const comment = { id: "comment", sortMs: 15 };

    expect(mergeSequencedTimelineRows([instantRead, assistantReply], [comment]).map((row) => row.id)).toEqual([
      "instant-read",
      "comment",
      "assistant-reply",
    ]);
  });
});

describe("placeTurnActivityLast", () => {
  const row = (key: string, turnPart?: TurnRowPart) => ({ key, ...(turnPart ? { turnPart } : {}) });
  const keys = (rows: readonly { key: string }[]) => rows.map((r) => r.key);

  it("puts each turn's work preview below every reply of that turn", () => {
    const rows = [
      row("u1", "turn-start"),
      row("p1", "work-preview"),
      row("a1", "reply"),
      row("u2", "turn-start"),
      row("p2", "work-preview"),
      row("a2a", "reply"),
      row("file-card"),
      row("a2b", "reply"),
    ];
    expect(keys(placeTurnActivityLast(rows))).toEqual(["u1", "a1", "p1", "u2", "a2a", "file-card", "a2b", "p2"]);
  });

  it("carries the turn's other activity rows down with the preview, so no second card sits above the reply", () => {
    const rows = [
      row("u1", "turn-start"),
      row("p1", "work-preview"),
      row("compacted", "activity"),
      row("a1", "reply"),
      row("tool-summary", "activity"),
      row("subagent", "activity"),
      row("a2", "reply"),
    ];
    expect(keys(placeTurnActivityLast(rows))).toEqual([
      "u1",
      "a1",
      "a2",
      "p1",
      "compacted",
      "tool-summary",
      "subagent",
    ]);
  });

  it("keeps the card as the turn's last row from the first event on, so it never jumps when the reply lands", () => {
    const beforeReply = [row("u1", "turn-start"), row("p1", "work-preview"), row("question-card")];
    const afterReply = [...beforeReply, row("a1", "reply")];
    expect(keys(placeTurnActivityLast(beforeReply))).toEqual(["u1", "question-card", "p1"]);
    expect(keys(placeTurnActivityLast(afterReply))).toEqual(["u1", "question-card", "a1", "p1"]);
  });

  it("starts a new turn at a work preview whose user row rendered nothing", () => {
    const rows = [row("u1", "turn-start"), row("a1", "reply"), row("p2", "work-preview"), row("a2", "reply")];
    expect(keys(placeTurnActivityLast(rows))).toEqual(["u1", "a1", "a2", "p2"]);
  });
});

describe("timelineTurnPart", () => {
  it("starts a turn at a user message or boot note, marks assistant replies, and folds activity rows", () => {
    expect(timelineTurnPart({ type: "message", role: "user" }, false)).toBe("turn-start");
    expect(timelineTurnPart({ type: "boot_note" }, false)).toBe("turn-start");
    expect(timelineTurnPart({ type: "message", role: "assistant" }, false)).toBe("reply");
    expect(timelineTurnPart({ type: "tool_use" }, true)).toBe("activity");
    expect(timelineTurnPart({ type: "file_write" }, false)).toBeUndefined();
  });
});

describe("timelineRowGap", () => {
  const rows: { turnPart?: TurnRowPart }[] = [
    { turnPart: "turn-start" },
    { turnPart: "reply" },
    { turnPart: "work-preview" },
    { turnPart: "turn-start" },
    { turnPart: "activity" },
  ];

  it("drops a phone's reasoning card 16px below the reply's action row instead of over it", () => {
    expect(timelineRowGap(rows, 2, true, "mt-0")).toBe("mt-4");
  });

  it("gives the same 16px under a reply that is still streaming", () => {
    expect(timelineRowGap(rows, 4, true, "mt-0", true)).toBe("mt-4");
  });

  it("keeps the usual gap on desktop and for rows that are not a card under a reply", () => {
    expect(timelineRowGap(rows, 2, false, "mt-0")).toBe("mt-0");
    expect(timelineRowGap(rows, 1, true, "mt-1.5")).toBe("mt-1.5");
    expect(timelineRowGap(rows, 4, true, "mt-0")).toBe("mt-0");
  });
});

describe("trailingTurnCardIndex", () => {
  it("finds the phone's last reasoning card so it renders under the streaming reply", () => {
    const rows: { turnPart?: TurnRowPart }[] = [{ turnPart: "turn-start" }, { turnPart: "work-preview" }];
    expect(trailingTurnCardIndex(rows, true)).toBe(1);
    expect(trailingTurnCardIndex(rows, false)).toBe(-1);
    expect(trailingTurnCardIndex([...rows, { turnPart: "reply" }], true)).toBe(-1);
  });
});
