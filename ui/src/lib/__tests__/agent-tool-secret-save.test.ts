import { describe, expect, test } from "bun:test";
import { saveAgentToolSecrets } from "../agent-tool-secret-save";

describe("saveAgentToolSecrets", () => {
  test("waits for every PUT, refreshes after partial success, and reports the failed field", async () => {
    const calls: Array<{ id: string; key: string; value: string }> = [];

    const result = await saveAgentToolSecrets({
      installationId: "installation-1",
      serverSlug: "ordinal",
      entries: [
        { key: "api_token", label: "API token", value: "tok_123" },
        { key: "workspace_id", label: "Workspace ID", value: "ws_123" },
      ],
      putSecret: async (id, key, value) => {
        calls.push({ id, key, value });
        if (key === "workspace_id") {
          throw new Error("invalid workspace");
        }
      },
      getServer: async (slug) => ({ slug, connected: true }),
      enable: async () => {
        throw new Error("a partial save must not turn the app on");
      },
    });

    expect(calls).toEqual([
      { id: "installation-1", key: "api_token", value: "tok_123" },
      { id: "installation-1", key: "workspace_id", value: "ws_123" },
    ]);
    expect(result.server).toEqual({ slug: "ordinal", connected: true });
    expect(result.savedKeys).toEqual(["api_token"]);
    expect(result.failed).toEqual([{ key: "workspace_id", label: "Workspace ID", message: "invalid workspace" }]);
    expect(result.enabled).toBe(false);
  });

  // A saved token the agent never receives is the bug: the card read "Connected"
  // while every turn saw an empty $GH_TOKEN, because nothing was enabled anywhere.
  test("turns the app on where it was saved once the connection is complete", async () => {
    const result = await saveAgentToolSecrets({
      installationId: "installation-1",
      serverSlug: "github",
      entries: [{ key: "GITHUB_PAT", label: "GitHub personal access token", value: "ghp_x" }],
      putSecret: async () => {},
      getServer: async (slug) => ({ slug, connected: true, bound: false }),
      enable: async () => ({ slug: "github", connected: true, bound: true }),
    });

    expect(result.enabled).toBe(true);
    expect(result.enableError).toBeNull();
    expect(result.server).toEqual({ slug: "github", connected: true, bound: true });
  });

  test("leaves an app that still needs details off", async () => {
    let enableCalls = 0;
    const result = await saveAgentToolSecrets({
      installationId: "installation-1",
      serverSlug: "ordinal",
      entries: [{ key: "api_token", label: "API token", value: "tok_123" }],
      putSecret: async () => {},
      getServer: async (slug) => ({ slug, connected: false }),
      enable: async () => {
        enableCalls += 1;
        return { slug: "ordinal", connected: false };
      },
    });

    expect(enableCalls).toBe(0);
    expect(result.enabled).toBe(false);
  });

  test("keeps the saved details and reports why enabling failed", async () => {
    const result = await saveAgentToolSecrets({
      installationId: "installation-1",
      serverSlug: "github",
      entries: [{ key: "GITHUB_PAT", label: "GitHub personal access token", value: "ghp_x" }],
      putSecret: async () => {},
      getServer: async (slug) => ({ slug, connected: true }),
      enable: async () => {
        throw new Error("Only team admins can enable team-wide apps");
      },
    });

    expect(result.savedKeys).toEqual(["GITHUB_PAT"]);
    expect(result.server).toEqual({ slug: "github", connected: true });
    expect(result.enabled).toBe(false);
    expect(result.enableError).toBe("Only team admins can enable team-wide apps");
  });
});
