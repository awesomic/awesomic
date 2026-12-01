import { describe, expect, test } from "bun:test";
import { reassembleRunnerLogLines, toRemoteDevServerLogLines } from "../dev-server-remote-logs.ts";

const NOW = "2026-07-01T00:00:00.000Z";

describe("reassembleRunnerLogLines", () => {
  test("joins chunks into whole lines per stream", () => {
    const lines = reassembleRunnerLogLines([
      { stream: "stdout", data: "hel" },
      { stream: "stdout", data: "lo\nwor" },
      { stream: "stderr", data: "err1\n" },
      { stream: "stdout", data: "ld\n" },
    ]);
    expect(lines).toEqual([
      { stream: "stdout", text: "hello" },
      { stream: "stderr", text: "err1" },
      { stream: "stdout", text: "world" },
    ]);
  });

  test("flushes a trailing partial line with no newline", () => {
    const lines = reassembleRunnerLogLines([{ stream: "stdout", data: "no-newline-tail" }]);
    expect(lines).toEqual([{ stream: "stdout", text: "no-newline-tail" }]);
  });
});

describe("toRemoteDevServerLogLines", () => {
  test("redacts a secret that straddles two runner chunks (reassemble before redact)", () => {
    const secret = `rt_${"a".repeat(24)}`;
    const half = secret.length >> 1;
    // The runner stored the token split across two decoder chunks — per-chunk
    // redaction would miss it; reassembly-first must catch it.
    const out = toRemoteDevServerLogLines(
      [
        { stream: "stdout", data: `token=${secret.slice(0, half)}` },
        { stream: "stdout", data: `${secret.slice(half)}\n` },
      ],
      NOW,
      200,
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.text).not.toContain(secret);
    expect(out[0]?.text).toContain("[REDACTED_RT]");
    expect(out[0]?.ts).toBe(NOW);
  });

  test("tails to the last N lines", () => {
    const chunks = Array.from({ length: 10 }, (_, i) => ({ stream: "stdout" as const, data: `line-${i}\n` }));
    const out = toRemoteDevServerLogLines(chunks, NOW, 3);
    expect(out.map((l) => l.text)).toEqual(["line-7", "line-8", "line-9"]);
  });

  test("drops empty lines", () => {
    const out = toRemoteDevServerLogLines([{ stream: "stdout", data: "\n\nreal\n\n" }], NOW, 200);
    expect(out.map((l) => l.text)).toEqual(["real"]);
  });
});
