import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createMemoryRefreshComposition } from "../memory-refresh-composition.ts";

describe("daily Memory refresh production composition", () => {
  test("does not compose without an Anthropic key or a composable safety stage", () => {
    expect(createMemoryRefreshComposition({ pool: {} as never, anthropicApiKey: "" })).toBeNull();
    expect(createMemoryRefreshComposition({ pool: {} as never, anthropicApiKey: undefined })).toBeNull();
    expect(
      createMemoryRefreshComposition({ pool: {} as never, anthropicApiKey: undefined, openAiApiKey: null }),
    ).toBeNull();
  });

  test("composes the enforced Haiku distiller and is started and stopped by the worker", () => {
    expect(createMemoryRefreshComposition({ pool: {} as never, anthropicApiKey: "sk-ant-test" })).not.toBeNull();

    const source = readFileSync(new URL("../memory-refresh-composition.ts", import.meta.url), "utf8");
    expect(source).toContain("createAnthropicMemoryRefreshProvider");
    expect(source).not.toContain("createTestOnlyEnforcedMemoryRefreshDistiller");
    expect(source).toContain("composeSafetyStage");

    const main = readFileSync(new URL("../../main.ts", import.meta.url), "utf8");
    expect(main).toContain(
      "createMemoryRefreshComposition({\n    pool: db,\n    anthropicApiKey: config.anthropicApiKey,",
    );
    expect(main).toContain("openAiApiKey: config.openAiApiKey,");
    expect(main).toContain("safetyScreenModel: config.safetyScreenModel,");
    expect(main).toContain("safetyInvestigatorModel: config.safetyInvestigatorModel,");
    expect(main).not.toContain("SAFETY_SUPERVISOR_MODEL");
    expect(main).toContain("emailSender: createEmailSenderFromEnv(),");
    expect(main).toContain("memoryRefreshDaemon.start()");
    expect(main).toContain("memoryRefreshDaemon.stop()");
  });
});
