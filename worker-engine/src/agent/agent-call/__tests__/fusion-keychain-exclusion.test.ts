import { describe, expect, test } from "bun:test";
import type { ProviderRunOpts, ProviderRunResult } from "../../providers/provider.ts";
import { createAgentCallRunner } from "../runner.ts";

/** Agent Fusion children use Studio credentials and never inherit root-turn secrets. */
describe("Agent Fusion children and the keychain", () => {
  test("a child run carries no keychain env and no git credential", async () => {
    let childOpts: ProviderRunOpts | undefined;
    const runner = createAgentCallRunner({
      cwd: "/tmp/fusion-keychain",
      registry: {
        select: () => ({
          id: "codex",
          run(opts: ProviderRunOpts): ProviderRunResult {
            childOpts = opts;
            async function* events() {
              yield { type: "message", role: "assistant", text: "done" } as const;
              yield { type: "session.completed" } as const;
            }
            return { events: events(), async interrupt() {} };
          },
        }),
      },
    });

    await runner.run({ occurrenceId: "occ-keychain", provider: "codex", prompt: "review" });

    expect(childOpts).toBeDefined();
    expect(childOpts && "keychainEnv" in childOpts).toBe(false);
    expect(childOpts?.gitCredential).toBeUndefined();
  });
});
