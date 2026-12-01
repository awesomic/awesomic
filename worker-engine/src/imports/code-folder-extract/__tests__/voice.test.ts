import { describe, expect, test } from "bun:test";
import type { ScannedFile } from "../types.ts";
import { extractVoiceSamples } from "../voice.ts";

function file(path: string, body: string): ScannedFile {
  return { path, body, size_bytes: body.length, category: "component" };
}

describe("extractVoiceSamples", () => {
  test("happy path — JSX text content", () => {
    const out = extractVoiceSamples([
      file(
        "Button.tsx",
        `<>
          <button>Get started free</button>
          <h1>Build something amazing</h1>
          <p>Trusted by 500 teams</p>
        </>`,
      ),
    ]);
    expect(out).toContain("Get started free");
    expect(out).toContain("Build something amazing");
    expect(out).toContain("Trusted by 500 teams");
  });

  test("string props — placeholder, aria-label", () => {
    const out = extractVoiceSamples([
      file("Form.tsx", `<input placeholder="What's your email?" aria-label="email field" />`),
    ]);
    expect(out).toContain("What's your email?");
    expect(out).toContain("email field");
  });

  test("filters camelCase / snake_case identifiers", () => {
    const out = extractVoiceSamples([file("a.tsx", `<>{getUserName} {user_id} {isLoggedIn}</>`)]);
    expect(out).toEqual([]);
  });

  test("filters Tailwind class strings", () => {
    const out = extractVoiceSamples([file("a.tsx", `<>flex-row-reverse md:gap-x-4</>`)]);
    expect(out).toEqual([]);
  });

  test("filters URLs", () => {
    const out = extractVoiceSamples([file("a.tsx", `<>Visit https://example.com today</>`)]);
    // The wrapper sentence is OK; URL inside is acceptable since it has spaces+words
    // Just check we don't return the bare URL.
    expect(out.find((s) => s.startsWith("https://"))).toBeFalsy();
  });

  test("filters all-caps constants", () => {
    const out = extractVoiceSamples([file("a.tsx", `<>CONSTANT_VALUE</>`)]);
    expect(out).toEqual([]);
  });

  test("filters strings shorter than 4 chars", () => {
    const out = extractVoiceSamples([file("a.tsx", `<>OK</>`)]);
    expect(out).toEqual([]);
  });

  test("ranks longer one-off strings above short repeated ones", () => {
    const longCopy = "Build amazing things in five minutes flat";
    const out = extractVoiceSamples([
      file(
        "a.tsx",
        `<>
          <button>Submit</button>
          <button>Submit</button>
          <button>Submit</button>
          <button>Submit</button>
          <h1>${longCopy}</h1>
        </>`,
      ),
    ]);
    // Long one-off should outrank short repeat.
    const longIdx = out.indexOf(longCopy);
    const submitIdx = out.indexOf("Submit");
    expect(longIdx).toBeGreaterThanOrEqual(0);
    expect(longIdx).toBeLessThan(submitIdx === -1 ? Infinity : submitIdx);
  });

  test("caps at 10 entries", () => {
    const lines: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      lines.push(`<p>Sample copy line number ${i}</p>`);
    }
    const out = extractVoiceSamples([file("a.tsx", lines.join("\n"))]);
    expect(out.length).toBe(10);
  });

  test("body=null is skipped", () => {
    const out = extractVoiceSamples([{ path: "a.tsx", body: null, size_bytes: 0, category: "component" }]);
    expect(out).toEqual([]);
  });

  test("non-voice extension is skipped", () => {
    const out = extractVoiceSamples([file("a.css", `<button>Hi</button>`)]);
    expect(out).toEqual([]);
  });

  test("filters strings with template-interpolation braces", () => {
    const out = extractVoiceSamples([file("a.tsx", `<p>Hello {name}</p>`)]);
    // The text has braces inside — should fail isUiCopy
    expect(out).toEqual([]);
  });
});
