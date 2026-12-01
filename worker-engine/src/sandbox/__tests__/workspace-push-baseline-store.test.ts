import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import type { SandboxHandle } from "../backend.ts";
import {
  loadWorkspacePushBaseline,
  parseStoredWorkspacePushBaseline,
  saveWorkspacePushBaseline,
} from "../workspace-push-baseline-store.ts";

const DIGEST = "b".repeat(64);
const STORED = {
  version: 1,
  selectionComplete: true,
  files: [{ path: "x.html", size: 1, digest: DIGEST }],
  directories: ["assets"],
  projectIgnore: [{ kind: "name", pattern: "node_modules", directoryOnly: false }],
};

function mapSandbox(scratchRoot?: string) {
  const files = new Map<string, Buffer>();
  const sandbox = {
    ...(scratchRoot ? { pullScratchRoot: scratchRoot } : {}),
    async readFile(path: string) {
      return files.get(path) ?? null;
    },
    async writeFile(path: string, content: Buffer) {
      files.set(path, content);
    },
    async removeFile(path: string) {
      files.delete(path);
    },
  } as unknown as SandboxHandle;
  return { files, sandbox };
}

describe("workspace push baseline store", () => {
  test("round-trips what a recovery pull needs, one file per chat, under the scratch root", async () => {
    const { files, sandbox } = mapSandbox("/scratch");
    const baseline = parseStoredWorkspacePushBaseline(JSON.stringify(STORED));
    if (!baseline) throw new Error("fixture must parse");
    await saveWorkspacePushBaseline(sandbox, "/ws", "/ctx/chat-a", baseline);
    await saveWorkspacePushBaseline(sandbox, "/ws", "/ctx/chat-b", { ...baseline, projectIgnore: [] });

    expect([...files.keys()].every((path) => path.startsWith("/scratch/.somic-push-baseline-"))).toBe(true);
    expect(files.size).toBe(2);
    expect(await loadWorkspacePushBaseline(sandbox, "/ws", "/ctx/chat-a")).toEqual(baseline);
    expect((await loadWorkspacePushBaseline(sandbox, "/ws", "/ctx/chat-b"))?.projectIgnore).toEqual([]);
    expect(await loadWorkspacePushBaseline(sandbox, "/ws", "/ctx/chat-c")).toBeNull();
  });

  test("an agent-writable copy that is malformed anywhere is not trusted", async () => {
    const tampered = [
      "not json",
      JSON.stringify({ ...STORED, version: 2 }),
      JSON.stringify({ ...STORED, selectionComplete: "yes" }),
      JSON.stringify({ ...STORED, files: [{ path: "x.html", size: 1, digest: "short" }] }),
      JSON.stringify({ ...STORED, files: [{ path: 7, size: 1, digest: DIGEST }] }),
      JSON.stringify({ ...STORED, directories: [1] }),
      JSON.stringify({ ...STORED, projectIgnore: [{ kind: "glob", pattern: "*", directoryOnly: false }] }),
    ];
    for (const raw of tampered) expect(parseStoredWorkspacePushBaseline(raw)).toBeNull();

    const { files, sandbox } = mapSandbox();
    await saveWorkspacePushBaseline(
      sandbox,
      "/ws",
      null,
      parseStoredWorkspacePushBaseline(JSON.stringify(STORED)) ?? undefined,
    );
    const [path] = [...files.keys()];
    if (!path) throw new Error("baseline must be stored");
    files.set(path, gzipSync("{"));
    expect(await loadWorkspacePushBaseline(sandbox, "/ws", null)).toBeNull();
    files.set(path, Buffer.from("not gzip"));
    expect(await loadWorkspacePushBaseline(sandbox, "/ws", null)).toBeNull();
    // A seed without a baseline removes the earlier one.
    await saveWorkspacePushBaseline(sandbox, "/ws", null, undefined);
    expect(files.size).toBe(0);
  });

  test("loads an older baseline whose positive ignore rules predate negation", () => {
    const baseline = parseStoredWorkspacePushBaseline(JSON.stringify(STORED));
    expect(baseline?.projectIgnore).toEqual([
      { kind: "name", pattern: "node_modules", directoryOnly: false, negated: false },
    ]);
  });
});
