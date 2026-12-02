import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  createKeyAwareMemoryRefreshComposition,
  createMemoryRefreshComposition,
} from "../memory-refresh-composition.ts";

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
    // The worker composes through the key-aware wrapper, which reads both keys through the accessor.
    expect(main).toContain("createKeyAwareMemoryRefreshComposition({\n    pool: db,\n    safetyScreenModel:");
    expect(source).toContain('anthropicApiKey: () => serverProviderKey("anthropic")');
    expect(source).toContain('openAiApiKey: () => serverProviderKey("openai")');
    expect(main).toContain("safetyScreenModel: config.safetyScreenModel,");
    expect(main).toContain("safetyInvestigatorModel: config.safetyInvestigatorModel,");
    expect(main).not.toContain("SAFETY_SUPERVISOR_MODEL");
    expect(main).toContain("emailSender: createEmailSenderFromEnv(),");
    expect(main).toContain("memoryRefreshDaemon.start()");
    expect(main).toContain("memoryRefreshDaemon.stop()");
  });

  test("the key-aware dream idles without a key and composes once a key is saved, without a restart", async () => {
    const pool = { query: async () => ({ rows: [], rowCount: 0 }) } as never;
    let anthropic: string | undefined;
    const hook: { notify: (() => void) | null } = { notify: null };
    const daemon = createKeyAwareMemoryRefreshComposition(
      { pool },
      {
        anthropicApiKey: () => anthropic,
        openAiApiKey: () => undefined,
        onChange: (listener) => {
          hook.notify = listener;
          return () => {
            hook.notify = null;
          };
        },
      },
    );
    expect(daemon.composed()).toBe(false);
    daemon.start();
    expect(hook.notify).not.toBeNull();

    anthropic = "sk-ant-saved-in-settings";
    hook.notify?.();
    await daemon.tick();
    // The swap is queued behind the previous stop; let it settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(daemon.composed()).toBe(true);

    anthropic = undefined;
    hook.notify?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(daemon.composed()).toBe(false);

    await daemon.stop();
    expect(hook.notify).toBeNull();
  });

  test("an unchanged effective key (env still wins) does not recompose", () => {
    let calls = 0;
    const hook: { notify: (() => void) | null } = { notify: null };
    const daemon = createKeyAwareMemoryRefreshComposition(
      { pool: {} as never },
      {
        anthropicApiKey: () => {
          calls += 1;
          return undefined;
        },
        openAiApiKey: () => undefined,
        onChange: (listener) => {
          hook.notify = listener;
          return () => undefined;
        },
      },
    );
    daemon.start();
    const before = calls;
    hook.notify?.();
    expect(calls).toBe(before + 1);
    expect(daemon.composed()).toBe(false);
    void daemon.stop();
  });
});
