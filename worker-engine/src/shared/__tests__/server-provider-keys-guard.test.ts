/**
 * Every read of Studio's own provider keys goes through `shared/server-provider-keys.ts`,
 * so a key an admin saves in Settings works everywhere the env key does. This guard fails
 * on a new bare `process.env.ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `OPENROUTER_API_KEY`
 * read (dot or bracket form) in non-test source outside the accessor, and on an Anthropic or
 * OpenAI SDK client built without an explicit `apiKey` (the SDK would read the env by itself and
 * miss a saved key — the planner did, #5493 review).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Glob } from "bun";

const SRC = join(import.meta.dir, "..", "..");
const ACCESSOR = "shared/server-provider-keys.ts";

/**
 * Files allowed a bare read, each with its reason. Keep it empty: route the read
 * through `serverProviderKey` (or `withStoredServerProviderKeys` for a child env) instead.
 */
const ALLOWED: Readonly<Record<string, string>> = {};

const BARE_READ =
  /process\.env(?:\.(?:ANTHROPIC|OPENAI|OPENROUTER)_API_KEY\b|\[\s*["'`](?:ANTHROPIC|OPENAI|OPENROUTER)_API_KEY["'`]\s*\])/;

function isTestFile(path: string): boolean {
  return path.includes("__tests__/") || /\.test\.ts$/.test(path) || path.includes("__fixtures__/");
}

describe("server provider key reads go through the accessor", () => {
  test("no bare process.env provider-key read outside shared/server-provider-keys.ts", () => {
    const offenders: string[] = [];
    for (const file of new Glob("**/*.ts").scanSync({ cwd: SRC })) {
      const path = relative(SRC, join(SRC, file));
      if (path === ACCESSOR || isTestFile(path) || ALLOWED[path]) continue;
      const lines = readFileSync(join(SRC, file), "utf8").split("\n");
      lines.forEach((line, index) => {
        if (BARE_READ.test(line)) offenders.push(`${path}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  test("every Anthropic / OpenAI SDK client is given its key explicitly", () => {
    const offenders: string[] = [];
    for (const file of new Glob("**/*.ts").scanSync({ cwd: SRC })) {
      const path = relative(SRC, join(SRC, file));
      if (isTestFile(path)) continue;
      const text = readFileSync(join(SRC, file), "utf8");
      for (const match of text.matchAll(/new (?:Anthropic|OpenAI)\(([^)]*)\)/g)) {
        if (!/\bapiKey\b/.test(match[1] ?? "")) {
          offenders.push(`${path}:${text.slice(0, match.index).split("\n").length}: ${match[0].replace(/\s+/g, " ")}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the pattern catches both read forms and ignores other names", () => {
    expect(BARE_READ.test("const k = process.env.ANTHROPIC_API_KEY;")).toBe(true);
    expect(BARE_READ.test('const k = process.env["OPENROUTER_API_KEY"];')).toBe(true);
    expect(BARE_READ.test("const k = process.env['OPENAI_API_KEY'];")).toBe(true);
    expect(BARE_READ.test("const k = process.env.CODEX_API_KEY;")).toBe(false);
    expect(BARE_READ.test("const k = process.env.CURSOR_API_KEY;")).toBe(false);
    expect(BARE_READ.test('delete env.OPENROUTER_API_KEY; // "OPENROUTER_API_KEY"')).toBe(false);
  });

  test("every allowlist entry names an existing file and carries a reason", () => {
    for (const [path, reason] of Object.entries(ALLOWED)) {
      expect(reason.trim().length, path).toBeGreaterThan(0);
      expect(() => readFileSync(join(SRC, path))).not.toThrow();
    }
  });
});
