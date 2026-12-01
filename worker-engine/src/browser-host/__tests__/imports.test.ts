import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const HOST_DIR = join(import.meta.dir, "..");
/** What the one-file VM bundle may pull in besides its own modules and the runtime. */
const ALLOWED_WORKER_IMPORTS = new Set([
  "@/shared/browser-contract.ts",
  "@/browser/ticket-format.ts",
  // The one URL-credential redactor (agent-facing URLs); it imports only the import-free token scrubber.
  "@/shared/redact-url-secrets.ts",
]);

function importsOf(path: string): string[] {
  return [...readFileSync(path, "utf8").matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gms)].map((match) => match[1] ?? "");
}

describe("browser host bundle boundary", () => {
  test("host modules import only each other, the runtime, the contract, the ticket format and the URL redactor", () => {
    const files = readdirSync(HOST_DIR).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      for (const spec of importsOf(join(HOST_DIR, file))) {
        const ok =
          spec.startsWith("./") || spec.startsWith("node:") || spec === "bun" || ALLOWED_WORKER_IMPORTS.has(spec);
        expect(`${file} → ${spec}: ${ok}`).toBe(`${file} → ${spec}: true`);
      }
    }
  });

  test("no host module writes files as root, except the root-owned system files", () => {
    // Files in a browser user's tree go through `user-files.ts` (as the user).
    for (const file of readdirSync(HOST_DIR).filter((name) => name.endsWith(".ts") && name !== "system-files.ts")) {
      const source = readFileSync(join(HOST_DIR, file), "utf8");
      for (const match of source.matchAll(/^import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"node:fs(?:\/promises)?";/gm)) {
        const names = (match[1] ?? "")
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean);
        expect({ file, names: names.filter((name) => name !== "existsSync") }).toEqual({ file, names: [] });
      }
      expect({
        file,
        namespaced:
          /from\s+"node:fs(\/promises)?";/.test(source) && !/^import\s+\{[^}]*\}\s+from\s+"node:fs/m.test(source),
      }).toEqual({ file, namespaced: false });
    }
  });

  test("the shared worker modules the host imports pull in nothing else of the worker", () => {
    expect(importsOf(join(HOST_DIR, "../browser/ticket-format.ts"))).toEqual([
      "node:crypto",
      "@/shared/browser-contract.ts",
    ]);
    expect(importsOf(join(HOST_DIR, "../shared/browser-contract.ts"))).toEqual([]);
    expect(importsOf(join(HOST_DIR, "../shared/redact-url-secrets.ts"))).toEqual(["@/connect/scrub.ts"]);
    expect(importsOf(join(HOST_DIR, "../connect/scrub.ts"))).toEqual([]);
  });
});
