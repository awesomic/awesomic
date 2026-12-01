import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

describe("agent worker runtime Skill authority", () => {
  test("the runtime Skill pipeline has no prompt classifier", async () => {
    const sources = await Promise.all(
      [
        new URL("../agent-worker.ts", import.meta.url),
        new URL("../../agent/workspace-prompt.ts", import.meta.url),
        new URL("../../agent/preflight-question.ts", import.meta.url),
        new URL("../../agent/capabilities/metadata.ts", import.meta.url),
        new URL("../../main.ts", import.meta.url),
      ].map((url) => readFile(url, "utf8")),
    );

    expect(sources.join("\n")).not.toContain("inferRuntimeSkillsForPrompt");
    const workerSource = sources[0];
    const preflightSource = sources[2];
    const mainSource = sources[4];
    if (!workerSource) throw new Error("agent-worker source was not loaded");
    if (!preflightSource) throw new Error("preflight source was not loaded");
    if (!mainSource) throw new Error("main source was not loaded");
    expect(workerSource).not.toContain("mergeRuntimeSkillNames");
    expect(workerSource).not.toContain("requestBuildPreflight");
    expect(preflightSource).not.toContain("shouldRequestBuildPreflight");
    expect(preflightSource).not.toMatch(/presentation|landing[ -]page/i);
    expect(mainSource).not.toContain("requestBuildPreflight");
    expect(mainSource).not.toContain("buildBuildPreflightQuestion");
    const runtimeConfigDependency = workerSource.slice(
      workerSource.indexOf("resolveRuntimeConfig?:"),
      workerSource.indexOf("interruptRegistry?:"),
    );
    expect(runtimeConfigDependency).not.toMatch(/^\s*prompt(?:Attachments)?:/m);
  });
});
