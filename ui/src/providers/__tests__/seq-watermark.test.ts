import { afterEach, describe, expect, test } from "bun:test";
import { __resetAllWatermarksForTest, openSeqWatermark, resetWatermark } from "../seq-watermark";

afterEach(() => {
  __resetAllWatermarksForTest();
});

describe("openSeqWatermark", () => {
  test("starts at 0 and accepts strictly increasing seqs", () => {
    const watermark = openSeqWatermark("chat:1");
    expect(watermark.current()).toBe(0);
    expect(watermark.advance(1)).toBe(true);
    expect(watermark.advance(3)).toBe(true);
    expect(watermark.current()).toBe(3);
  });

  test("rejects a seq it already applied", () => {
    const watermark = openSeqWatermark("chat:1");
    watermark.advance(5);
    expect(watermark.advance(5)).toBe(false);
    expect(watermark.advance(3)).toBe(false);
    expect(watermark.current()).toBe(5);
  });

  test("two subscribers of one key each track only what they applied", () => {
    const chatTab = openSeqWatermark("chat:1");
    const viewTab = openSeqWatermark("chat:1");
    expect(chatTab.advance(4)).toBe(true);
    // The view tab has not applied seq 4 yet, so it must still accept it.
    expect(viewTab.current()).toBe(0);
    expect(viewTab.advance(4)).toBe(true);
    expect(viewTab.advance(4)).toBe(false);
  });

  test("keys are independent", () => {
    const first = openSeqWatermark("chat:1");
    const second = openSeqWatermark("chat:2");
    first.advance(10);
    second.advance(3);
    expect(first.current()).toBe(10);
    expect(second.current()).toBe(3);
  });

  test("a successor opened after close starts fresh", () => {
    const first = openSeqWatermark("chat:1");
    first.advance(10);
    first.close();
    expect(openSeqWatermark("chat:1").current()).toBe(0);
  });

  test("accepts undefined and non-finite seq defensively without moving", () => {
    const watermark = openSeqWatermark("chat:1");
    watermark.advance(5);
    expect(watermark.advance(undefined)).toBe(true);
    expect(watermark.advance(Number.NaN)).toBe(true);
    expect(watermark.advance(Number.POSITIVE_INFINITY)).toBe(true);
    expect(watermark.current()).toBe(5);
  });
});

describe("resetWatermark", () => {
  test("rewinds every open subscriber of the key, and only that key", () => {
    const chatTab = openSeqWatermark("chat:1");
    const viewTab = openSeqWatermark("chat:1");
    const other = openSeqWatermark("chat:2");
    chatTab.advance(10);
    viewTab.advance(8);
    other.advance(7);

    resetWatermark("chat:1");

    expect(chatTab.current()).toBe(0);
    expect(viewTab.current()).toBe(0);
    expect(other.current()).toBe(7);
    // A chat reset reuses the deleted rows' seqs; both subscribers accept them again.
    expect(chatTab.advance(3)).toBe(true);
    expect(viewTab.advance(3)).toBe(true);
  });

  test("does not reach a closed subscriber", () => {
    const closed = openSeqWatermark("chat:1");
    closed.advance(10);
    closed.close();
    resetWatermark("chat:1");
    expect(closed.current()).toBe(10);
  });
});
