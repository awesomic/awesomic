import { describe, expect, test } from "bun:test";
import type { FigSourceFile } from "./fig-extract-service.ts";
import { createSubprocessExtract, type SpawnedProc } from "./fig-parse-subprocess.ts";

const SOURCE: FigSourceFile = {
  id: "file-1",
  projectId: "proj-1",
  teamId: "team-1",
  name: "brand.fig",
  storagePath: "figs/file-1.fig",
  parentFolderId: null,
  uploadedBy: "user-1",
};

function stubProc(stdout: string, code = 0): SpawnedProc {
  return {
    exited: Promise.resolve(code),
    stdout: new Response(stdout).body,
  };
}

describe("createSubprocessExtract", () => {
  test("passes the source descriptor to the child and parses the summary sentinel", async () => {
    const commands: string[][] = [];
    const extract = createSubprocessExtract({
      entryPath: "/entry.ts",
      spawn: (cmd) => {
        commands.push(cmd);
        return stubProc(
          [
            "some info log from the child",
            `FIG_PARSE_SUMMARY ${JSON.stringify({
              indexFileId: "idx",
              structureFileId: "str",
              assetFileIds: ["a", "b"],
              nodeCount: 9,
              assetCount: 2,
            })}`,
            "",
          ].join("\n"),
        );
      },
    });

    const summary = await extract({} as never, {} as never, SOURCE);

    expect(summary.indexFileId).toBe("idx");
    expect(summary.assetFileIds).toEqual(["a", "b"]);
    expect(summary.nodeCount).toBe(9);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toEqual(["bun", "--smol", "run", "/entry.ts", JSON.stringify(SOURCE)]);
  });

  test("uses the last summary line when the child prints noise after it", async () => {
    const extract = createSubprocessExtract({
      entryPath: "/entry.ts",
      spawn: () =>
        stubProc(
          [
            `FIG_PARSE_SUMMARY ${JSON.stringify({
              indexFileId: "stale",
              structureFileId: "s",
              assetFileIds: [],
              nodeCount: 1,
              assetCount: 0,
            })}`,
            `FIG_PARSE_SUMMARY ${JSON.stringify({
              indexFileId: "fresh",
              structureFileId: "s",
              assetFileIds: [],
              nodeCount: 1,
              assetCount: 0,
            })}`,
          ].join("\n"),
        ),
    });

    const summary = await extract({} as never, {} as never, SOURCE);
    expect(summary.indexFileId).toBe("fresh");
  });

  test("throws the child's error sentinel message", async () => {
    const extract = createSubprocessExtract({
      entryPath: "/entry.ts",
      spawn: () => stubProc("info noise\nFIG_PARSE_ERROR decode blew up\n", 1),
    });

    await expect(extract({} as never, {} as never, SOURCE)).rejects.toThrow("decode blew up");
  });

  test("throws when the child exits without any sentinel", async () => {
    const extract = createSubprocessExtract({
      entryPath: "/entry.ts",
      spawn: () => stubProc("just some logs\n", 137),
    });

    await expect(extract({} as never, {} as never, SOURCE)).rejects.toThrow(/exited 137 without a summary/);
  });
});
