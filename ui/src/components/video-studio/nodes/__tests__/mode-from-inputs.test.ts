import { describe, expect, it } from "bun:test";
import type { VideoGraphEdge } from "../../../../api/video-studio";
import {
  hasIncomingHandle,
  imageGenerationMode,
  imageGenerationRunBlocker,
  videoGenerationMode,
  videoGenerationRunBlocker,
} from "../mode-from-inputs";

function edge(targetNodeId: string, targetHandle: string, sourceNodeId = "src"): VideoGraphEdge {
  return {
    id: `${sourceNodeId}->${targetNodeId}:${targetHandle}`,
    sourceNodeId,
    sourceHandle: "out",
    targetNodeId,
    targetHandle,
  };
}

describe("hasIncomingHandle", () => {
  it("returns true only when an edge targets the (nodeId, handle) pair", () => {
    const edges = [edge("n1", "prompt"), edge("n2", "reference")];
    expect(hasIncomingHandle(edges, "n1", "prompt")).toBe(true);
    expect(hasIncomingHandle(edges, "n1", "reference")).toBe(false);
    expect(hasIncomingHandle(edges, "n2", "prompt")).toBe(false);
    expect(hasIncomingHandle(edges, "n2", "reference")).toBe(true);
  });

  it("is empty-safe", () => {
    expect(hasIncomingHandle([], "n1", "prompt")).toBe(false);
  });
});

describe("imageGenerationMode", () => {
  it("is text→image when only the prompt is connected", () => {
    expect(imageGenerationMode({ hasPrompt: true, hasReference: false })).toBe("text-to-image");
  });

  it("is image→image when both prompt and reference are connected", () => {
    expect(imageGenerationMode({ hasPrompt: true, hasReference: true })).toBe("image-to-image");
  });

  it("still resolves a mode label when prompt is missing — selection only changes on reference", () => {
    expect(imageGenerationMode({ hasPrompt: false, hasReference: false })).toBe("text-to-image");
    expect(imageGenerationMode({ hasPrompt: false, hasReference: true })).toBe("image-to-image");
  });
});

describe("videoGenerationMode", () => {
  it("is text→video when only prompt is connected", () => {
    expect(
      videoGenerationMode({
        hasPrompt: true,
        hasFirstFrame: false,
        hasLastFrame: false,
        hasReference: false,
      }),
    ).toBe("text-to-video");
  });

  it("is image→video when prompt and first frame are connected", () => {
    expect(
      videoGenerationMode({
        hasPrompt: true,
        hasFirstFrame: true,
        hasLastFrame: false,
        hasReference: false,
      }),
    ).toBe("image-to-video");
  });

  it("is keyframed video when prompt, first frame, and last frame are connected", () => {
    expect(
      videoGenerationMode({
        hasPrompt: true,
        hasFirstFrame: true,
        hasLastFrame: true,
        hasReference: false,
      }),
    ).toBe("keyframed-video");
  });

  it("is reference-guided text→video when prompt and reference image are connected", () => {
    expect(
      videoGenerationMode({
        hasPrompt: true,
        hasFirstFrame: false,
        hasLastFrame: false,
        hasReference: true,
      }),
    ).toBe("reference-guided-video");
  });
});

describe("imageGenerationRunBlocker", () => {
  it("is null when prompt is connected (reference optional)", () => {
    expect(imageGenerationRunBlocker({ hasPrompt: true, hasReference: false })).toBeNull();
    expect(imageGenerationRunBlocker({ hasPrompt: true, hasReference: true })).toBeNull();
  });

  it("allows storyboard image nodes with a saved prompt but no prompt wire", () => {
    expect(imageGenerationRunBlocker({ hasPrompt: false, hasReference: false, hasEmbeddedPrompt: true })).toBeNull();
    expect(imageGenerationRunBlocker({ hasPrompt: false, hasReference: true, hasEmbeddedPrompt: true })).toBeNull();
  });

  it("reports the missing prompt input", () => {
    expect(imageGenerationRunBlocker({ hasPrompt: false, hasReference: false })).toBe(
      "Connect a text prompt or add a prompt in the node.",
    );
    expect(imageGenerationRunBlocker({ hasPrompt: false, hasReference: true })).toBe(
      "Connect a text prompt or add a prompt in the node.",
    );
  });
});

describe("videoGenerationRunBlocker", () => {
  it("is null when prompt is connected (checkpoints optional)", () => {
    expect(
      videoGenerationRunBlocker({
        hasPrompt: true,
        hasFirstFrame: false,
        hasLastFrame: false,
        hasReference: false,
      }),
    ).toBeNull();
    expect(
      videoGenerationRunBlocker({
        hasPrompt: true,
        hasFirstFrame: true,
        hasLastFrame: true,
        hasReference: true,
      }),
    ).toBeNull();
  });

  it("reports the missing prompt", () => {
    expect(
      videoGenerationRunBlocker({
        hasPrompt: false,
        hasFirstFrame: true,
        hasLastFrame: true,
        hasReference: true,
      }),
    ).toBe("Connect a motion prompt to run.");
    expect(
      videoGenerationRunBlocker({
        hasPrompt: false,
        hasFirstFrame: false,
        hasLastFrame: false,
        hasReference: false,
      }),
    ).toBe("Connect a motion prompt to run.");
  });

  it("blocks prompt-only models when connected checkpoints would fail provider validation", () => {
    // No shipping model is prompt-only since the sora-2 removal; the blocker
    // still has to hold for one, so the capability object is synthetic.
    expect(
      videoGenerationRunBlocker(
        {
          hasPrompt: true,
          hasFirstFrame: true,
          hasLastFrame: true,
          hasReference: true,
        },
        {
          modelLabel: "Prompt-Only Model",
          capabilities: {
            textToVideo: true,
            frameImages: [],
            inputReferences: false,
          },
        },
      ),
    ).toBe(
      "Prompt-Only Model is prompt-only. Disconnect first keyframe, last keyframe, and reference image, or switch to a compatible video model for keyframe or reference-guided shots.",
    );
  });

  it("blocks only the connected inputs unsupported by the selected model", () => {
    expect(
      videoGenerationRunBlocker(
        {
          hasPrompt: true,
          hasFirstFrame: true,
          hasLastFrame: true,
          hasReference: true,
        },
        {
          modelLabel: "Veo 3.1",
          capabilities: {
            textToVideo: true,
            frameImages: ["first_frame", "last_frame"],
            inputReferences: false,
          },
        },
      ),
    ).toBe(
      "Veo 3.1 does not support reference image. Switch to a compatible video model or disconnect unsupported inputs.",
    );
  });

  it("allows Seedance-style multi-keyframe reference shots", () => {
    expect(
      videoGenerationRunBlocker(
        {
          hasPrompt: true,
          hasFirstFrame: true,
          hasLastFrame: true,
          hasReference: true,
        },
        {
          modelLabel: "Seedance 2.0",
          capabilities: {
            textToVideo: true,
            frameImages: ["first_frame", "last_frame"],
            inputReferences: true,
          },
        },
      ),
    ).toBeNull();
  });
});
