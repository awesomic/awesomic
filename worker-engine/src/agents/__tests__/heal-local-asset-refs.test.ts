import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "@/shared/logger.ts";
import { healLocalAssetRefs } from "../heal-local-asset-refs.ts";

interface SilentLogger extends Logger {
  calls: { level: string; msg: string; meta?: unknown }[];
}

function silentLog(): SilentLogger {
  const calls: { level: string; msg: string; meta?: unknown }[] = [];
  const make = (level: string) => (msg: string, meta?: unknown) => {
    calls.push({ level, msg, meta });
  };
  const base = {
    info: make("info"),
    warn: make("warn"),
    error: make("error"),
    debug: make("debug"),
  };
  const logger: SilentLogger = {
    ...base,
    child: () => logger,
    withContext: () => logger,
    timer: () => () => {
      // no-op stop
    },
    calls,
  };
  return logger;
}

async function setupPhase(files: Record<string, string | Buffer>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "heal-refs-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    const parent = full.slice(0, full.lastIndexOf("/"));
    await mkdir(parent, { recursive: true });
    await writeFile(full, content);
  }
  return dir;
}

describe("healLocalAssetRefs", () => {
  test("rewrites images/foo.png → ./assets/foo.png when only assets/ has it", async () => {
    const phaseDir = await setupPhase({
      "index.html": '<html><body><img src="./assets/figma-0.svg"><img src="images/figma-1.png"></body></html>',
      "assets/figma-0.svg": "<svg></svg>",
      "assets/figma-1.png": Buffer.from([1, 2, 3]),
    });
    const log = silentLog();

    const result = await healLocalAssetRefs({ phaseDir, log });

    expect(result.refsHealed).toBe(1);
    expect(result.refsMissing).toBe(0);
    const html = await readFile(join(phaseDir, "index.html"), "utf-8");
    expect(html).toContain('<img src="./assets/figma-1.png">');
    expect(html).not.toContain('<img src="images/figma-1.png">');
  });

  test("leaves intact refs alone (idempotent)", async () => {
    const phaseDir = await setupPhase({
      "index.html": '<img src="./assets/x.png">',
      "assets/x.png": Buffer.from([1]),
    });
    const log = silentLog();

    const result = await healLocalAssetRefs({ phaseDir, log });

    expect(result.refsHealed).toBe(0);
    expect(result.refsMissing).toBe(0);
  });

  test("ignores absolute URLs (http, data, //)", async () => {
    const phaseDir = await setupPhase({
      "index.html": [
        '<img src="https://example.com/a.png">',
        '<img src="data:image/png;base64,iVBOR...">',
        '<img src="//cdn.example.com/b.svg">',
      ].join(""),
    });
    const log = silentLog();

    const result = await healLocalAssetRefs({ phaseDir, log });

    expect(result.refsScanned).toBe(3);
    expect(result.refsHealed).toBe(0);
    expect(result.refsMissing).toBe(0);
  });

  test("logs warning + leaves ref alone when no basename match exists", async () => {
    const phaseDir = await setupPhase({
      "index.html": '<img src="images/nonexistent.png">',
      "assets/something-else.png": Buffer.from([1]),
    });
    const log = silentLog();

    const result = await healLocalAssetRefs({ phaseDir, log });

    expect(result.refsHealed).toBe(0);
    expect(result.refsMissing).toBe(1);
    const html = await readFile(join(phaseDir, "index.html"), "utf-8");
    expect(html).toContain('<img src="images/nonexistent.png">');
    expect(log.calls.some((c) => c.level === "warn")).toBe(true);
  });

  test("handles multiple occurrences of the same broken ref in one pass", async () => {
    const phaseDir = await setupPhase({
      "index.html": '<img src="images/logo.svg"><div></div><img src="images/logo.svg">',
      "assets/logo.svg": "<svg></svg>",
    });
    const log = silentLog();

    const result = await healLocalAssetRefs({ phaseDir, log });

    expect(result.refsHealed).toBe(2);
    const html = await readFile(join(phaseDir, "index.html"), "utf-8");
    expect(html.split('<img src="./assets/logo.svg">').length).toBe(3);
  });

  test("returns zeros when phaseDir has no HTML", async () => {
    const phaseDir = await setupPhase({
      "assets/x.png": Buffer.from([1]),
    });
    const log = silentLog();
    const result = await healLocalAssetRefs({ phaseDir, log });
    expect(result).toEqual({ filesScanned: 0, refsScanned: 0, refsHealed: 0, refsMissing: 0 });
  });
});
