import { describe, expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import {
  type AnthropicLike,
  failedReport,
  parseVideoQualityReport,
  reviewVideoQualityDeterministic,
  scoreVideoQuality,
  type VideoQualityInput,
} from "../video-quality.ts";

const INPUT: VideoQualityInput = {
  platform: "tiktok",
  aspectRatio: "9:16",
  durationSeconds: 14.5,
  targetDurationSeconds: 15,
  clipCount: 3,
  brandNotes: "playful, energetic",
  objective: "drive app installs",
  requiredContent: "The exact words STUDIO ROCKS bounce over moving water.",
};

const VALID = JSON.stringify({
  hook: { status: "PASS", rationale: "strong open" },
  message_clarity: { status: "PASS", rationale: "clear without audio" },
  visual_consistency: { status: "NEEDS_WORK", rationale: "palette drifts between clips" },
  cta: { status: "PASS", rationale: "clear CTA" },
  platform_compliance: { status: "PASS", rationale: "9:16 within 15s" },
  safe_zones: { status: "PASS", rationale: "text centered" },
  required_content: { status: "PASS", rationale: "Exact text STUDIO ROCKS and moving water are visible." },
  requested_motion: { status: "PASS", rationale: "The text changes position between non-adjacent frames." },
  continuity: { status: "PASS", rationale: "The subject and water background remain continuous." },
  confidence: 0.91,
  overall_verdict: "NEEDS_WORK",
  summary: "Solid but tighten visual consistency.",
});

const VISUAL_FRAMES = [0, 2.5, 5, 7.5, 9.96].map((atSeconds) => ({
  mediaType: "image/jpeg" as const,
  dataBase64: "AQID",
  atSeconds,
}));

function clientReturning(text: string): AnthropicLike {
  return {
    messages: {
      create: async () => ({ content: [{ type: "text", text }] }) as unknown as Anthropic.Message,
    },
  };
}

describe("scoreVideoQuality", () => {
  test("defaults to deterministic checks without requiring a provider client", async () => {
    const r = await scoreVideoQuality(INPUT);

    expect(r.overall_verdict).toBe("PASS");
    expect(r.summary).toContain("Automated");
    expect(r.platform_compliance.status).toBe("OK");
    expect(r.review_mode).toBe("metadata");
    expect(r.evidence_frames).toEqual([]);
  });

  test("parses a valid model report into findings + verdict", async () => {
    const r = await scoreVideoQuality(INPUT, { client: clientReturning(VALID) });
    expect(r.overall_verdict).toBe("NEEDS_WORK");
    expect(r.visual_consistency.status).toBe("NEEDS_WORK");
    expect(r.hook.status).toBe("PASS");
    expect(r.summary).toContain("visual consistency");
  });

  test("tolerates a ```json code fence around the object", async () => {
    const r = await scoreVideoQuality(INPUT, { client: clientReturning(`Here:\n\`\`\`json\n${VALID}\n\`\`\`\n`) });
    expect(r.overall_verdict).toBe("NEEDS_WORK");
  });

  test("returns a FAILED verdict on malformed JSON (never throws)", async () => {
    const r = await scoreVideoQuality(INPUT, { client: clientReturning("sorry, I can't do that") });
    expect(r.overall_verdict).toBe("FAILED");
  });

  test("returns a FAILED verdict when the client throws (timeout/refusal)", async () => {
    const client: AnthropicLike = {
      messages: {
        create: async () => {
          throw new Error("request timed out after 60000ms");
        },
      },
    };
    const r = await scoreVideoQuality(INPUT, { client });
    expect(r.overall_verdict).toBe("FAILED");
    expect(r.summary).toContain("timed out");
  });

  test("prompts as a generic short-form video reviewer with objective-aware CTA criteria", async () => {
    const captured: { value: Anthropic.MessageCreateParamsNonStreaming | null } = { value: null };
    const client: AnthropicLike = {
      messages: {
        create: async (args) => {
          captured.value = args;
          return { content: [{ type: "text", text: VALID }] } as unknown as Anthropic.Message;
        },
      },
    };

    await scoreVideoQuality({ ...INPUT, objective: "teach viewers how the product works" }, { client });

    expect(captured.value).not.toBeNull();
    const request = captured.value as Anthropic.MessageCreateParamsNonStreaming;
    expect(request.system).toContain("short-form video quality reviewer");
    expect(request.system).not.toContain("ad quality reviewer");
    expect(request.system).toContain("If the objective implies conversion");
    const textBlock = (request.messages[0]?.content as Anthropic.ContentBlockParam[]).find(
      (block) => block.type === "text",
    );
    const userText = textBlock?.type === "text" ? textBlock.text : "";
    expect(userText).toContain("Final short-form video cut to review:");
    expect(userText).toContain("- objective: teach viewers how the product works");
    expect(userText).toContain("- required_content: The exact words STUDIO ROCKS bounce over moving water.");
  });

  test("refuses to call an AI visual review without temporal frame evidence", async () => {
    let called = false;
    const client: AnthropicLike = {
      messages: {
        create: async () => {
          called = true;
          return { content: [{ type: "text", text: VALID }] } as unknown as Anthropic.Message;
        },
      },
    };

    const r = await scoreVideoQuality(INPUT, { client, mode: "ai", frames: [] });

    expect(called).toBe(false);
    expect(r.overall_verdict).toBe("FAILED");
    expect(r.review_mode).toBe("unverified");
    expect(r.summary).toContain("at least 5 sampled frames");
  });

  test("labels sampled frames by playback time for text and motion comparison", async () => {
    const captured: { value: Anthropic.MessageCreateParamsNonStreaming | null } = { value: null };
    const client: AnthropicLike = {
      messages: {
        create: async (args) => {
          captured.value = args;
          return { content: [{ type: "text", text: VALID }] } as unknown as Anthropic.Message;
        },
      },
    };

    const result = await scoreVideoQuality(INPUT, {
      client,
      mode: "ai",
      frames: VISUAL_FRAMES,
    });

    const request = captured.value as Anthropic.MessageCreateParamsNonStreaming;
    const blocks = request.messages[0]?.content as Anthropic.ContentBlockParam[];
    const labels = blocks
      .filter((block): block is Anthropic.TextBlockParam => block.type === "text")
      .map((b) => b.text);
    expect(labels).toContain("Frame 1 at 0.000s");
    expect(labels).toContain("Frame 5 at 9.960s");
    expect(String(request.system)).toContain("requested motion or change over time");
    expect(result.review_mode).toBe("visual");
    expect(result.evidence_frames).toEqual([
      { at_seconds: 0 },
      { at_seconds: 2.5 },
      { at_seconds: 5 },
      { at_seconds: 7.5 },
      { at_seconds: 9.96 },
    ]);
  });

  test("never visually passes when required content is not visible", async () => {
    const raw = JSON.parse(VALID) as Record<string, unknown>;
    raw.visual_consistency = { status: "OK", rationale: "Palette is stable." };
    raw.required_content = {
      status: "NEEDS_WORK",
      rationale: "The requested exact text STUDIO ROCKS is not visible in any sampled frame.",
    };
    raw.overall_verdict = "PASS";

    const result = await scoreVideoQuality(INPUT, {
      client: clientReturning(JSON.stringify(raw)),
      mode: "ai",
      frames: VISUAL_FRAMES,
    });

    expect(result.review_mode).toBe("visual");
    expect(result.required_content.status).toBe("NEEDS_WORK");
    expect(result.overall_verdict).toBe("NEEDS_WORK");
  });

  test("retains visual PASS only with explicit semantic passes, five frames, and sufficient confidence", async () => {
    const raw = JSON.parse(VALID) as Record<string, unknown>;
    raw.visual_consistency = { status: "PASS", rationale: "Palette and subject remain stable." };
    raw.overall_verdict = "PASS";

    const result = await scoreVideoQuality(INPUT, {
      client: clientReturning(JSON.stringify(raw)),
      mode: "ai",
      frames: VISUAL_FRAMES,
    });

    expect(result.overall_verdict).toBe("PASS");
    expect(result.required_content.status).toBe("PASS");
    expect(result.requested_motion.status).toBe("PASS");
    expect(result.continuity.status).toBe("PASS");
    expect(result.confidence).toBe(0.91);
    expect(result.evidence_frames).toHaveLength(5);
  });

  test("never visually passes an omitted or unverified semantic claim", async () => {
    const raw = JSON.parse(VALID) as Record<string, unknown>;
    raw.visual_consistency = { status: "OK", rationale: "Palette is stable." };
    raw.requested_motion = {
      status: "UNVERIFIED",
      rationale: "The sampled frames do not establish whether the text bounces.",
    };
    raw.overall_verdict = "PASS";

    const result = await scoreVideoQuality(INPUT, {
      client: clientReturning(JSON.stringify(raw)),
      mode: "ai",
      frames: VISUAL_FRAMES,
    });

    expect(result.requested_motion.status).toBe("UNVERIFIED");
    expect(result.overall_verdict).toBe("FAILED");
    expect(result.summary).toContain("could not verify");
  });

  test("requires an explicit confidence threshold for visual PASS", async () => {
    const raw = JSON.parse(VALID) as Record<string, unknown>;
    raw.visual_consistency = { status: "OK", rationale: "Palette is stable." };
    raw.confidence = 0.4;
    raw.overall_verdict = "PASS";

    const result = await scoreVideoQuality(INPUT, {
      client: clientReturning(JSON.stringify(raw)),
      mode: "ai",
      frames: VISUAL_FRAMES,
    });

    expect(result.confidence).toBe(0.4);
    expect(result.overall_verdict).toBe("FAILED");
    expect(result.summary).toContain("confidence");
  });
});

describe("reviewVideoQualityDeterministic", () => {
  test("flags missing objective, missing brand guardrails, and platform fit problems", () => {
    const r = reviewVideoQualityDeterministic({
      ...INPUT,
      platform: "tiktok",
      aspectRatio: "16:9",
      durationSeconds: 45,
      targetDurationSeconds: 15,
      clipCount: 3,
      brandNotes: null,
      objective: null,
    });

    expect(r.overall_verdict).toBe("NEEDS_WORK");
    expect(r.message_clarity.status).toBe("NEEDS_WORK");
    expect(r.visual_consistency.status).toBe("NEEDS_WORK");
    expect(r.cta.status).toBe("NEEDS_WORK");
    expect(r.platform_compliance.status).toBe("NEEDS_WORK");
    expect(r.safe_zones.status).toBe("NEEDS_WORK");
  });
});

describe("parseVideoQualityReport", () => {
  test("rejects a report missing a criterion", () => {
    const obj = JSON.parse(VALID) as Record<string, unknown>;
    delete obj.cta;
    expect(parseVideoQualityReport(obj)).toBeNull();
  });

  test("rejects a bad enum value on a nested finding", () => {
    const obj = JSON.parse(VALID) as { hook: { status: string } };
    obj.hook.status = "MAYBE";
    expect(parseVideoQualityReport(obj)).toBeNull();
  });

  test("rejects a bad overall_verdict", () => {
    const obj = JSON.parse(VALID) as { overall_verdict: string };
    obj.overall_verdict = "GREAT";
    expect(parseVideoQualityReport(obj)).toBeNull();
  });

  test("rejects an out-of-range confidence instead of silently trusting it", () => {
    const obj = JSON.parse(VALID) as { confidence: number };
    obj.confidence = 2;
    expect(parseVideoQualityReport(obj)).toBeNull();
  });

  test("failedReport carries a FAILED verdict + the reason", () => {
    const r = failedReport("boom");
    expect(r.overall_verdict).toBe("FAILED");
    expect(r.review_mode).toBe("unverified");
    expect(r.required_content.status).toBe("UNVERIFIED");
    expect(r.requested_motion.status).toBe("UNVERIFIED");
    expect(r.continuity.status).toBe("UNVERIFIED");
    expect(r.confidence).toBe(0);
    expect(r.summary).toBe("boom");
  });

  test("keeps a legacy visual report readable but revokes its unproven PASS", () => {
    const raw = JSON.parse(VALID) as Record<string, unknown>;
    delete raw.required_content;
    delete raw.requested_motion;
    delete raw.continuity;
    delete raw.confidence;
    raw.visual_consistency = { status: "OK", rationale: "Palette is stable." };
    raw.overall_verdict = "PASS";
    raw.review_mode = "visual";
    raw.evidence_frames = [{ at_seconds: 0 }, { at_seconds: 5 }, { at_seconds: 9.96 }];

    const result = parseVideoQualityReport(raw);

    expect(result).not.toBeNull();
    expect(result?.required_content.status).toBe("UNVERIFIED");
    expect(result?.overall_verdict).toBe("FAILED");
  });

  test("never permits an unverified-mode report to carry PASS", () => {
    const raw = JSON.parse(VALID) as Record<string, unknown>;
    raw.visual_consistency = { status: "OK", rationale: "Palette is stable." };
    raw.overall_verdict = "PASS";
    raw.review_mode = "unverified";

    expect(parseVideoQualityReport(raw)?.overall_verdict).toBe("FAILED");
  });
});
