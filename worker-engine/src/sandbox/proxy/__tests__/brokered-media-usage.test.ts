import { describe, expect, test } from "bun:test";
import {
  type BrokeredMediaRequestKind,
  type BrokeredMediaUnbilled,
  brokeredMediaImageOccurrenceId,
  classifyBrokeredMediaRequest,
  createBrokeredMediaChargeScanner,
  VIDEO_POLL_SCAN_MAX_BYTES,
} from "../brokered-media-usage.ts";

const IMAGE_OCCURRENCE = brokeredMediaImageOccurrenceId("00000000-0000-4000-8000-000000000001");

function scan(kind: BrokeredMediaRequestKind, body: string, contentType = "application/json") {
  const scanner = createBrokeredMediaChargeScanner(kind, contentType, IMAGE_OCCURRENCE);
  scanner.observe(new TextEncoder().encode(body));
  return scanner.finalize();
}

describe("classifyBrokeredMediaRequest", () => {
  test("bills an image generation once per upstream request", () => {
    expect(classifyBrokeredMediaRequest("POST", "/api/v1/chat/completions")).toBe("image");
  });

  test("bills a video job on its own record, never on submit or download", () => {
    expect(classifyBrokeredMediaRequest("GET", "/api/v1/videos/job-1")).toBe("video_poll");
    expect(classifyBrokeredMediaRequest("POST", "/api/v1/videos")).toBeNull();
    expect(classifyBrokeredMediaRequest("GET", "/api/v1/videos/job-1/content")).toBeNull();
  });

  test("never bills a lookup route", () => {
    expect(classifyBrokeredMediaRequest("GET", "/api/v1/generation")).toBeNull();
    expect(classifyBrokeredMediaRequest("GET", "/api/v1/models")).toBeNull();
    expect(classifyBrokeredMediaRequest("GET", "/api/v1/chat/completions")).toBeNull();
  });
});

describe("image charge observation", () => {
  test("charges the upstream-reported cost under the host-generated occurrence", () => {
    const charge = scan(
      "image",
      JSON.stringify({
        model: "google/gemini-3-pro-image",
        choices: [{ message: { images: ["data:image/png;base64,AAAA"] } }],
        usage: { prompt_tokens: 12, completion_tokens: 0, cost: 0.042 },
      }),
    );
    expect(charge).toEqual({
      occurrenceId: IMAGE_OCCURRENCE,
      kind: "image_gen",
      model: "google/gemini-3-pro-image",
      costUsd: 0.042,
    });
  });

  test("finds the trailing usage of an oversized base64 image response", () => {
    const scanner = createBrokeredMediaChargeScanner("image", "application/json", IMAGE_OCCURRENCE);
    const encoder = new TextEncoder();
    scanner.observe(encoder.encode('{"model":"google/gemini-3-pro-image","choices":[{"b64":"'));
    for (let i = 0; i < 40; i++) scanner.observe(encoder.encode("A".repeat(64 * 1024)));
    scanner.observe(encoder.encode('"}],"usage":{"prompt_tokens":9,"completion_tokens":0,"cost":0.5}}'));
    expect(scanner.finalize()).toMatchObject({ kind: "image_gen", costUsd: 0.5 });
  });

  test("leaves an unpriced upstream response unbilled instead of guessing", () => {
    expect(scan("image", JSON.stringify({ model: "m", usage: { prompt_tokens: 5, completion_tokens: 0 } }))).toBeNull();
    expect(scan("image", JSON.stringify({ model: "m", usage: { prompt_tokens: 5, cost: -1 } }))).toBeNull();
    expect(scan("image", "not json at all")).toBeNull();
  });

  test("ignores a cost the response body tries to claim outside usage", () => {
    expect(scan("image", JSON.stringify({ model: "m", cost_usd: 999, usage: { prompt_tokens: 1 } }))).toBeNull();
  });
});

describe("video charge observation", () => {
  const completed = {
    id: "job-77",
    status: "completed",
    model: "openai/sora-2",
    usage: { cost: 1.25 },
  };

  test("charges a completed job once, under its provider job id", () => {
    expect(scan("video_poll", JSON.stringify(completed))).toEqual({
      occurrenceId: "vid_job-77",
      kind: "video_gen",
      model: "openai/sora-2",
      costUsd: 1.25,
    });
  });

  test("repeat polls of the same job resolve to the same charge identity", () => {
    const first = scan("video_poll", JSON.stringify(completed));
    const second = scan("video_poll", JSON.stringify(completed));
    expect(first?.occurrenceId).toBe(second?.occurrenceId ?? "");
  });

  test("does not charge an unfinished or failed job", () => {
    expect(scan("video_poll", JSON.stringify({ ...completed, status: "processing" }))).toBeNull();
    expect(scan("video_poll", JSON.stringify({ ...completed, status: "failed" }))).toBeNull();
  });

  test("does not charge a completed job the upstream never priced", () => {
    expect(scan("video_poll", JSON.stringify({ ...completed, usage: {} }))).toBeNull();
    expect(scan("video_poll", JSON.stringify({ id: "job-77", status: "completed", model: "m" }))).toBeNull();
  });

  test("does not charge a job record without an upstream model or id", () => {
    expect(scan("video_poll", JSON.stringify({ ...completed, model: undefined }))).toBeNull();
    expect(scan("video_poll", JSON.stringify({ ...completed, id: undefined }))).toBeNull();
  });

  test("refuses an oversized job record rather than buffering it", () => {
    const padded = JSON.stringify({ ...completed, note: "x".repeat(VIDEO_POLL_SCAN_MAX_BYTES) });
    expect(scan("video_poll", padded)).toBeNull();
  });
});

/**
 * Refusing to invent a price the broker never saw is deliberate — a guess would
 * be a fabricated charge. Saying nothing about it was not: the upstream key was
 * charged, and the missed revenue left no record and no log to find it by.
 */
describe("unbilled media spend is reported", () => {
  function scanReporting(kind: BrokeredMediaRequestKind, body: string, contentType = "application/json") {
    const unbilled: BrokeredMediaUnbilled[] = [];
    const scanner = createBrokeredMediaChargeScanner(kind, contentType, IMAGE_OCCURRENCE, (u) => unbilled.push(u));
    scanner.observe(new TextEncoder().encode(body));
    return { charge: scanner.finalize(), unbilled };
  }

  test("an image generation whose usage carries no cost is reported, not charged", () => {
    const { charge, unbilled } = scanReporting(
      "image",
      JSON.stringify({
        model: "openai/gpt-image-1",
        choices: [{ message: { images: ["data:image/png;base64,AAAA"] } }],
        usage: { prompt_tokens: 12, completion_tokens: 0 },
      }),
    );
    expect(charge).toBeNull();
    expect(unbilled).toEqual([{ kind: "image_gen", model: "openai/gpt-image-1", reason: "missing_cost" }]);
  });

  test("a priced image generation reports nothing", () => {
    const { charge, unbilled } = scanReporting(
      "image",
      JSON.stringify({
        model: "openai/gpt-image-1",
        choices: [{ message: { images: ["data:image/png;base64,AAAA"] } }],
        usage: { prompt_tokens: 12, completion_tokens: 0, cost: 0.04 },
      }),
    );
    expect(charge).toMatchObject({ kind: "image_gen", costUsd: 0.04 });
    expect(unbilled).toEqual([]);
  });

  test("a completed video job with no cost is reported", () => {
    const { charge, unbilled } = scanReporting(
      "video_poll",
      JSON.stringify({ id: "job-1", model: "openai/sora-2", status: "completed", usage: {} }),
    );
    expect(charge).toBeNull();
    expect(unbilled).toEqual([{ kind: "video_gen", model: "openai/sora-2", reason: "missing_cost" }]);
  });

  test("an unfinished poll stays quiet — it is not a generation yet", () => {
    const { charge, unbilled } = scanReporting(
      "video_poll",
      JSON.stringify({ id: "job-1", model: "openai/sora-2", status: "in_progress" }),
    );
    expect(charge).toBeNull();
    expect(unbilled).toEqual([]);
  });

  test("a response with no usage block at all stays quiet", () => {
    const { charge, unbilled } = scanReporting("image", JSON.stringify({ choices: [] }));
    expect(charge).toBeNull();
    expect(unbilled).toEqual([]);
  });
});
