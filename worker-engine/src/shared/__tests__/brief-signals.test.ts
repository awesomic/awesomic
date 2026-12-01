/**
 * TDD-first tests for brief format detection.
 *
 * Strict by design — only literal product/file names ("PowerPoint", "pptx",
 * ".ppt", ".pptx") flip a brief to PPTX. Anything else (including "editable
 * deck", "html slides", generic "slides"/"deck"/"presentation") returns null,
 * which the caller treats as "default to html".
 */

import { describe, expect, test } from "bun:test";
import { detectPresentationFormat } from "../brief-signals.ts";

describe("detectPresentationFormat", () => {
  describe("returns null for empty / non-string input", () => {
    test("null", () => expect(detectPresentationFormat(null)).toBe(null));
    test("undefined", () => expect(detectPresentationFormat(undefined)).toBe(null));
    test("empty string", () => expect(detectPresentationFormat("")).toBe(null));
    test("whitespace only", () => expect(detectPresentationFormat("   \n   ")).toBe(null));
  });

  describe("returns null for ambiguous briefs (no explicit product mention)", () => {
    test("plain presentation request", () => {
      expect(detectPresentationFormat("Build me a 10-slide pitch deck for an AI startup")).toBe(null);
    });
    test("plain slides request", () => {
      expect(detectPresentationFormat("Make slides about our quarterly results")).toBe(null);
    });
    test("plain landing page request", () => {
      expect(detectPresentationFormat("Build a landing page for SaaS product")).toBe(null);
    });
    test("the word 'presentation' alone is not a pptx tell", () => {
      expect(detectPresentationFormat("I need a presentation for tomorrow's meeting")).toBe(null);
    });
    test("'editable deck' alone is NOT a pptx tell (post-feedback fix)", () => {
      // Reported regression: "editable deck" matched too aggressively in v1
      // and shipped users a PPTX they never asked for. Now: HTML default.
      expect(detectPresentationFormat("I want an editable deck about our roadmap")).toBe(null);
    });
    test("'editable slides' alone is NOT a pptx tell", () => {
      expect(detectPresentationFormat("editable slides for our team")).toBe(null);
    });
    test("'editable presentation' alone is NOT a pptx tell", () => {
      expect(detectPresentationFormat("editable presentation for the board")).toBe(null);
    });
    test("'native deck' alone is NOT a pptx tell", () => {
      expect(detectPresentationFormat("a native deck about our metrics")).toBe(null);
    });
    test("'export to slides' alone is NOT a pptx tell", () => {
      expect(detectPresentationFormat("a deck I can export to slides")).toBe(null);
    });
    test("html-leaning copy is NOT a pptx tell — html is the default", () => {
      expect(detectPresentationFormat("html slides for our website")).toBe(null);
      expect(detectPresentationFormat("a web-based deck I can embed")).toBe(null);
      expect(detectPresentationFormat("interactive web presentation")).toBe(null);
    });
  });

  describe("detects PPTX intent — strict allowlist (literal product names only)", () => {
    test("explicit pptx", () => {
      expect(detectPresentationFormat("10-slide pitch deck as pptx")).toBe("pptx");
    });
    test("PowerPoint mentioned (one word)", () => {
      expect(detectPresentationFormat("Build me a powerpoint deck for investors")).toBe("pptx");
    });
    test("PowerPoint mentioned (two words)", () => {
      expect(detectPresentationFormat("Build me a power point deck for investors")).toBe("pptx");
    });
    test("MS PowerPoint", () => {
      expect(detectPresentationFormat("MS PowerPoint deck please")).toBe("pptx");
    });
    test(".pptx file extension", () => {
      expect(detectPresentationFormat("Output a .pptx file with 8 slides")).toBe("pptx");
    });
    test(".ppt file extension", () => {
      expect(detectPresentationFormat("Need a .ppt for the board meeting")).toBe("pptx");
    });
    test("editable powerpoint (matches via 'powerpoint' alone)", () => {
      expect(detectPresentationFormat("Make me an editable powerpoint")).toBe("pptx");
    });
    test("export to pptx (matches via 'pptx' alone)", () => {
      expect(detectPresentationFormat("Pitch deck I can export to pptx")).toBe("pptx");
    });
    test("case insensitive", () => {
      expect(detectPresentationFormat("PPTX DECK PLEASE")).toBe("pptx");
      expect(detectPresentationFormat("PowerPoint DECK")).toBe("pptx");
    });
  });

  describe("false-positive notes (documented behavior)", () => {
    test("'powerpoint-style' fires pptx via substring match — accepted", () => {
      // The 'powerpoint' regex matches inside 'powerpoint-style'. Acceptable
      // because the LLM-supplied tool override (see brief-chat.ts) corrects
      // when the surrounding copy clearly leans web/aesthetic.
      expect(detectPresentationFormat("powerpoint-style aesthetic on a webpage")).toBe("pptx");
    });
  });
});
