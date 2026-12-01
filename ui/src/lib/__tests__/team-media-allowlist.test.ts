import { describe, expect, it } from "bun:test";
import { IMAGE_MODELS } from "../image-models";
import {
  allowedMediaCatalogIds,
  effectiveTeamMediaAllowlist,
  isMediaModelAllowedByTeam,
  mediaAllowlistAfterToggle,
  mediaCatalogIds,
  parseTeamMediaAllowlist,
  retiredAllowedMediaIds,
} from "../team-media-allowlist";
import { VIDEO_MODELS } from "../video-models";

const IMAGE_FIRST = IMAGE_MODELS[0].id;
const IMAGE_SECOND = IMAGE_MODELS[1].id;
const VIDEO_FIRST = VIDEO_MODELS[0].id;

describe("parseTeamMediaAllowlist", () => {
  it("reads every not-an-array value as no restriction, never as an empty allowlist", () => {
    // A storage or deploy accident must not be able to stop a team generating,
    // which is the same trade the server-side parser makes.
    for (const raw of [undefined, null, "google/veo-3.1-lite", 7, {}, { models: [IMAGE_FIRST] }]) {
      expect(parseTeamMediaAllowlist(raw)).toBeNull();
    }
  });

  it("reads an empty or all-blank list as no restriction", () => {
    expect(parseTeamMediaAllowlist([])).toBeNull();
    expect(parseTeamMediaAllowlist(["", "   "])).toBeNull();
  });

  it("trims, drops non-strings, and de-duplicates a real list", () => {
    expect(parseTeamMediaAllowlist([` ${IMAGE_FIRST} `, IMAGE_FIRST, 3, null, IMAGE_SECOND])).toEqual([
      IMAGE_FIRST,
      IMAGE_SECOND,
    ]);
  });
});

describe("the two categories are independent", () => {
  it("reads its own catalog per kind", () => {
    expect(mediaCatalogIds("image")).toContain(IMAGE_FIRST);
    expect(mediaCatalogIds("image")).not.toContain(VIDEO_FIRST);
    expect(mediaCatalogIds("video")).toContain(VIDEO_FIRST);
    expect(mediaCatalogIds("video")).not.toContain(IMAGE_FIRST);
  });

  it("treats a video id in an image allowlist as retired, not as an allowed image", () => {
    // The separation that stops one category's policy leaking into another's
    // count — the panel's "N of M" would otherwise lie.
    expect(allowedMediaCatalogIds([VIDEO_FIRST], "image")).toEqual([]);
    expect(retiredAllowedMediaIds([VIDEO_FIRST], "image")).toEqual([VIDEO_FIRST]);
  });
});

describe("effectiveTeamMediaAllowlist", () => {
  it("ignores an allowlist that matches no catalog id rather than emptying the picker", () => {
    // Filtering is a convenience; stranding a person with an empty picker they
    // cannot act on is worse than showing a model the server will refuse.
    expect(effectiveTeamMediaAllowlist(["retired/model-from-last-year"], "image")).toBeNull();
  });

  it("keeps an allowlist that matches at least one catalog id", () => {
    expect(effectiveTeamMediaAllowlist([IMAGE_FIRST, "retired/model"], "image")).toEqual([
      IMAGE_FIRST,
      "retired/model",
    ]);
  });
});

describe("isMediaModelAllowedByTeam", () => {
  it("permits everything when no allowlist is configured", () => {
    expect(isMediaModelAllowedByTeam(null, IMAGE_FIRST)).toBe(true);
  });

  it("compares exactly — a near match is not a match", () => {
    expect(isMediaModelAllowedByTeam([IMAGE_FIRST], `${IMAGE_FIRST}-turbo`)).toBe(false);
  });
});

describe("mediaAllowlistAfterToggle", () => {
  it("turning one off from unrestricted leaves the rest of that catalog", () => {
    const next = mediaAllowlistAfterToggle(null, "image", IMAGE_FIRST, false);
    expect(next).not.toBeNull();
    expect(next).not.toContain(IMAGE_FIRST);
    expect(next).toContain(IMAGE_SECOND);
    expect(next?.length).toBe(IMAGE_MODELS.length - 1);
  });

  it("re-enabling the whole catalog returns to unrestricted rather than a frozen list", () => {
    // Otherwise the owner holds a list that silently has to be maintained as
    // the catalog grows, and every new model arrives forbidden.
    const withoutFirst = mediaAllowlistAfterToggle(null, "image", IMAGE_FIRST, false);
    expect(mediaAllowlistAfterToggle(withoutFirst, "image", IMAGE_FIRST, true)).toBeNull();
  });

  it("keeps retired ids across a toggle instead of quietly deleting them", () => {
    const withRetired = [IMAGE_FIRST, IMAGE_SECOND, "retired/model"];
    const next = mediaAllowlistAfterToggle(withRetired, "image", IMAGE_SECOND, false);
    expect(next).toContain("retired/model");
    expect(next).not.toContain(IMAGE_SECOND);
  });

  it("a toggle on one category never rewrites the other's list", () => {
    const videoList = [VIDEO_FIRST];
    mediaAllowlistAfterToggle(videoList, "video", VIDEO_FIRST, false);
    expect(videoList).toEqual([VIDEO_FIRST]);
  });

  it("CAN produce an empty list, which is exactly why the UI floor must be per category", () => {
    // This is the regression guard for the trap the text version does not carry
    // over: the helper itself will happily empty a one-model list. An empty list
    // saves as NULL and NULL reads back as "no restriction", so the control
    // would silently disarm. `TeamMediaAllowlistSection` is what forbids the
    // last switch — and it must count THIS category, not all three together.
    expect(mediaAllowlistAfterToggle([IMAGE_FIRST], "image", IMAGE_FIRST, false)).toEqual([]);
  });
});
