import { describe, expect, it } from "bun:test";
import {
  buildAgentTextEditRequest,
  meaningfulTextChanges,
  splitWhitespace,
  textFieldDisplay,
  wrapWithOriginalAffixes,
} from "../preview-edit-text-field";

describe("splitWhitespace", () => {
  it("splits leading/trailing whitespace from the core", () => {
    expect(splitWhitespace("  hi  ")).toEqual({ lead: "  ", core: "hi", trail: "  " });
  });
  it("handles no whitespace", () => {
    expect(splitWhitespace("hi")).toEqual({ lead: "", core: "hi", trail: "" });
  });
  it("yields an empty core for an all-whitespace run", () => {
    expect(splitWhitespace("   ")).toEqual({ lead: "   ", core: "", trail: "   " });
  });
});

describe("textFieldDisplay", () => {
  it("shows the original core when there is no edit yet", () => {
    expect(textFieldDisplay("MADE BY ", undefined)).toBe("MADE BY");
  });

  it("preserves a trailing space the user just typed (the §71 vanishing-space bug)", () => {
    // original "MADE BY " → lead "", trail " ". User typed "MADE BY NOW " (their
    // own trailing space); commit wraps to "MADE BY NOW  ". Display must still
    // show the user's trailing space, not swallow it.
    const original = "MADE BY ";
    const typed = "MADE BY NOW ";
    const stored = wrapWithOriginalAffixes(original, typed);
    expect(stored).toBe("MADE BY NOW  ");
    expect(textFieldDisplay(original, stored)).toBe(typed);
  });

  it("round-trips any typed value through wrap → display verbatim", () => {
    const original = "  hello  ";
    for (const typed of ["a", "a b", "a b ", " leading", "word ", "", "multi   space"]) {
      const stored = wrapWithOriginalAffixes(original, typed);
      expect(textFieldDisplay(original, stored)).toBe(typed);
    }
  });

  it("clamps a degenerate current value shorter than the affixes (no negative slice)", () => {
    // Defensive: if currentRaw ever loses the affixes, the slice must not invert.
    expect(textFieldDisplay("  Hi  ", "")).toBe("");
    expect(textFieldDisplay("  Hi  ", " ")).toBe("");
  });

  it("keeps the original affixes out of the editable core", () => {
    const original = "  Hi  ";
    const stored = wrapWithOriginalAffixes(original, "Hello");
    expect(stored).toBe("  Hello  ");
    expect(textFieldDisplay(original, stored)).toBe("Hello");
  });
});

describe("buildAgentTextEditRequest", () => {
  it("lists each real change as an instruction", () => {
    expect(
      buildAgentTextEditRequest([
        { originalText: "Live Injected Title", value: "Welcome Aboard" },
        { originalText: "0", value: "1,200+" },
      ]),
    ).toBe(
      'Please update the page text:\n- Change "Live Injected Title" to "Welcome Aboard"\n- Change "0" to "1,200+"',
    );
  });

  it("trims the surrounding whitespace that the field preserved", () => {
    expect(buildAgentTextEditRequest([{ originalText: "MADE BY ", value: "CREATED BY " }])).toBe(
      'Please update the page text:\n- Change "MADE BY" to "CREATED BY"',
    );
  });

  it("returns null when nothing actually changed", () => {
    expect(buildAgentTextEditRequest([{ originalText: "Same", value: "Same" }])).toBeNull();
    expect(buildAgentTextEditRequest([{ originalText: "  ", value: "x" }])).toBeNull();
    expect(buildAgentTextEditRequest([])).toBeNull();
  });

  it("collapses newlines/tabs so each change stays one instruction line", () => {
    expect(buildAgentTextEditRequest([{ originalText: "Big\n\ttitle", value: "New   title" }])).toBe(
      'Please update the page text:\n- Change "Big title" to "New title"',
    );
  });
});

describe("meaningfulTextChanges", () => {
  it("keeps only real, non-empty, actually-different changes", () => {
    const changes = meaningfulTextChanges([
      { originalText: "Old", value: "New" }, // real
      { originalText: "Same", value: "Same" }, // unchanged
      { originalText: "Trim", value: "Trim " }, // whitespace-only diff
      { originalText: "X", value: "  " }, // cleared to blank
    ]);
    expect(changes).toEqual([{ originalText: "Old", value: "New" }]);
  });
});
