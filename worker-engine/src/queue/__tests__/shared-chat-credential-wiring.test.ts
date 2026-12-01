import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const workerPath = new URL("../agent-worker.ts", import.meta.url);

describe("shared-chat credential wiring", () => {
  test("one audience verdict marks the author's personal credentials instead of withholding them", async () => {
    const source = await readFile(workerPath, "utf8");
    expect(source.match(/resolveTurnAudience\(/g)).toHaveLength(1);
    const verdict = source.indexOf("const turnAudience = deps.pool");
    const github = source.indexOf("await resolveTurnGitCredential", verdict);
    const keychain = source.indexOf("await resolveTurnKeychain", github);
    const execute = source.indexOf("await executeAgentTurn({", keychain);
    expect(verdict).toBeGreaterThan(-1);
    expect(github).toBeGreaterThan(verdict);
    expect(keychain).toBeGreaterThan(github);
    expect(execute).toBeGreaterThan(keychain);

    // The author's own keys and GitHub token are resolved without any shared-chat veto…
    expect(source.slice(verdict, execute)).not.toContain("sharedChat,");
    // …and the policy that marks their use is built from exactly what was delivered.
    const policy = source.slice(execute, source.indexOf("store: deps.store", execute));
    expect(policy).toContain("personalConnection: buildPersonalConnectionPolicy({");
    expect(policy).toContain("sharedChat: turnAudience.sharedChat");
    expect(policy).toContain("ownerName: turnAudience.ownerName");
    expect(policy).toContain("mountedServerKeys: Object.keys(gatedRunnerMcp.mcpServers ?? {})");
    expect(policy).toContain("keychainNames: keychain?.names ?? []");
    expect(policy).toContain("githubToken: Boolean(gitCredential)");
    expect(policy).toContain("agentTools: skillConfig?.connectedAgentTools ?? []");
  });

  test("personal Agent Tools mount only for the fail-closed author; team apps keep the prompt author", async () => {
    const source = await readFile(workerPath, "utf8");
    const verdict = source.indexOf("const turnAudience = deps.pool");
    const runtimeConfig = source.indexOf("const runtimeConfig = preTurnErr", verdict);
    const callEnd = source.indexOf("});", runtimeConfig);
    expect(source.slice(runtimeConfig, callEnd)).toContain("personalAuthorId: turnAudience.authorId");
    const resolver = source.slice(source.indexOf("async function defaultResolveRuntimeConfig("));
    const toolState = resolver.slice(resolver.indexOf("resolveTaskRuntimeAgentToolState("));
    const options = toolState.slice(0, toolState.indexOf("})"));
    // The prompt author keeps judging team apps; the fail-closed author gates personal ones.
    expect(options).toContain("actingUserId: turnContext.authorId,");
    expect(options).toContain("personalAuthorId: input.personalAuthorId");
  });
});
