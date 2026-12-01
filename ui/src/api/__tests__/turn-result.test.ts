import { describe, expect, test } from "bun:test";
import { parseTurnResult, TURN_RESULT_EVENT_TYPE } from "../turn-result";

const base = { v: 1, kind: "website", main: { path: "index.html" }, files: ["index.html"], extraFiles: 0 };

async function workerSource(file: string): Promise<string> {
  return Bun.file(new URL(`../../../../worker-engine/src/${file}`, import.meta.url)).text();
}

describe("the result the card reads", () => {
  test("a step of 32 characters keeps its chip even when it has more than 32 UTF-16 units", () => {
    // 29 letters + a space + an emoji (two units, one character) + a letter = 32 characters, 33 units.
    const text = `${"a".repeat(29)} \u{1F30D}b`;
    expect(Array.from(text)).toHaveLength(32);
    expect(text.length).toBe(33);
    const parsed = parseTurnResult({ ...base, next: [{ text, kind: "keep_going" }] });
    expect(parsed?.next).toEqual([{ text, kind: "keep_going" }]);
    // One character more loses the chips, not the card.
    const tooLong = parseTurnResult({ ...base, next: [{ text: `${text}c`, kind: "keep_going" }] });
    expect(tooLong?.kind).toBe("website");
    expect(tooLong?.next).toBeUndefined();
  });

  test("repeats the worker's kinds, limits and event name without drifting", async () => {
    const shared = await workerSource("shared/types/turn-result.ts");
    const number = (name: string) => Number(new RegExp(`${name} = (\\d+)`).exec(shared)?.[1]);
    // The UI schema is the one place these are restated; this reads the worker's values and fails on a change.
    expect(number("MAX_TURN_RESULT_FILES")).toBe(8);
    expect(number("NEXT_STEP_MAX_CHARS")).toBe(32);
    expect(number("MAX_NEXT_STEPS")).toBe(3);
    const kinds = [...(/TURN_RESULT_KINDS = \[([^\]]*)\]/.exec(shared)?.[1] ?? "").matchAll(/"([a-z]+)"/g)].map(
      (match) => match[1],
    );
    expect(kinds).toEqual(["website", "slides", "video", "image", "images", "document", "file"]);
    const stepKinds = [...(/NEXT_STEP_KINDS = \[([^\]]*)\]/.exec(shared)?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map(
      (match) => match[1],
    );
    expect(stepKinds).toEqual(["keep_going", "new_direction"]);
    const result = await workerSource("agent/turn-result.ts");
    expect(new RegExp(`TURN_RESULT_EVENT_TYPE = "${TURN_RESULT_EVENT_TYPE}"`).test(result)).toBe(true);
  });
});
