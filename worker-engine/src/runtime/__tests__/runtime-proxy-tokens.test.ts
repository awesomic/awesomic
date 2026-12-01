import { describe, expect, it } from "bun:test";
import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";
import {
  issueRuntimeProxyTokens,
  RUNTIME_PROXY_TOKEN_TTL_MS,
  revokeRuntimeProxyTokens,
} from "../runtime-proxy-tokens.ts";
import type { IssueRuntimeTokenInput, RuntimeTokenStore } from "../runtime-token-store.ts";

function fakeStore() {
  const issued: IssueRuntimeTokenInput[] = [];
  const revoked: string[] = [];
  let n = 0;
  const store: RuntimeTokenStore = {
    async issue(input) {
      issued.push(input);
      n += 1;
      return { id: `id-${n}`, token: `rt_${input.audience}-${n}`, expiresAt: new Date(Date.now() + input.ttlMs) };
    },
    async issueHeartbeatSuccessor() {
      return null;
    },
    async verify() {
      throw new Error("unused");
    },
    async verifyRunnerCommand() {
      throw new Error("unused");
    },
    async verifyAndConsume() {
      throw new Error("unused");
    },
    async revokeForServer() {
      return 0;
    },
    async revokeSessionTurnTokens() {
      return 0;
    },
    async revokeOlderHeartbeatTokens() {
      return 0;
    },
    async revoke(id) {
      if (id === "id-boom") throw new Error("db down");
      revoked.push(id);
    },
  };
  return { store, issued, revoked };
}

describe("issueRuntimeProxyTokens", () => {
  it("mints one token per broker audience, all scoped to the server/team/session", async () => {
    const { store, issued } = fakeStore();
    const out = await issueRuntimeProxyTokens(store, {
      teamId: "team-1",
      serverId: "srv-1",
      projectId: "proj-1",
      sessionId: "sess-1",
      turnId: "turn-1",
    });

    expect(issued.map((i) => i.audience).sort()).toEqual([
      "app.runtime",
      "browser.browse",
      "llm.anthropic",
      "llm.cursor",
      "llm.openai",
      "llm.openrouter",
      "memory",
      "openrouter.image",
      "project.files.mutation",
      "site.management",
      "studio.tools",
      "templates.rag",
      "transfer",
      "video.studio",
    ]);
    expect(RUNTIME_PROXY_TOKEN_TTL_MS).toBe(PROJECT_VM_SESSION_CEILING_MS);
    for (const input of issued) {
      expect(input).toMatchObject({
        teamId: "team-1",
        serverId: "srv-1",
        projectId: "proj-1",
        sessionId: "sess-1",
        ttlMs: RUNTIME_PROXY_TOKEN_TTL_MS,
      });
    }
    expect(out.tokens.llmOpenai).toStartWith("rt_llm.openai");
    expect(out.tokens.llmAnthropic).toStartWith("rt_llm.anthropic");
    expect(out.tokens.llmCursor).toStartWith("rt_llm.cursor");
    expect(out.tokens.llmOpenrouter).toStartWith("rt_llm.openrouter");
    expect(out.tokens.openrouterImage).toStartWith("rt_openrouter.image");
    expect(out.tokens.templatesRag).toStartWith("rt_templates.rag");
    expect(out.tokens.projectFilesMutation).toStartWith("rt_project.files.mutation");
    expect(out.tokens.siteManagement).toStartWith("rt_site.management");
    expect(out.tokens.siteManagement).not.toBe(out.tokens.projectFilesMutation);
    expect(out.tokens.videoStudio).toStartWith("rt_video.studio");
    expect(out.tokens.appRuntime).toStartWith("rt_app.runtime");
    expect(out.tokens.browser).toStartWith("rt_browser.browse");
    expect(out.tokens.memory).toStartWith("rt_memory");
    expect(out.tokens.transfer).toStartWith("rt_transfer");
    expect(out.tokens.studioTools).toStartWith("rt_studio.tools");
    expect(out.tokens.sessionId).toBe("sess-1");
    expect(out.tokens.turnId).toBe("turn-1");
    expect(out.llmCursorId).toBe("id-3");
    expect(out.ids).toHaveLength(14);
    expect(new Set(out.ids).size).toBe(14);
    // Every accepted-turn tool token must be in the revoke set, or a
    // Droplet-readable mutation authority survives past turn end.
    expect(out.ids.slice(-4)).toEqual(["id-11", "id-12", "id-13", "id-14"]);
    expect(
      issued
        .filter((input) => input.turnId === "turn-1")
        .map((input) => input.audience)
        .sort(),
    ).toEqual([
      "browser.browse",
      "llm.anthropic",
      "llm.cursor",
      "llm.openai",
      "llm.openrouter",
      "memory",
      "project.files.mutation",
      "site.management",
      "studio.tools",
      "templates.rag",
      "transfer",
    ]);
  });

  it("defaults projectId to null and requires an independently known sessionId", async () => {
    const { store, issued } = fakeStore();
    await issueRuntimeProxyTokens(store, {
      teamId: "team-1",
      serverId: "srv-1",
      sessionId: "session-1",
      turnId: "turn-1",
    });
    for (const input of issued) {
      expect(input.projectId).toBeNull();
      expect(input.sessionId).toBe("session-1");
    }
  });
});

describe("revokeRuntimeProxyTokens", () => {
  it("attempts every id even when one revoke throws, then surfaces the failure", async () => {
    const { store, revoked } = fakeStore();
    // The rejection must NOT be swallowed (the caller logs it) — but every other
    // id must still have been revoked before it propagates.
    await expect(revokeRuntimeProxyTokens(store, ["id-1", "id-boom", "id-3"])).rejects.toThrow(
      "failed to revoke 1/3 runtime proxy tokens",
    );
    expect(revoked).toEqual(["id-1", "id-3"]);
  });

  it("resolves silently when every revoke succeeds", async () => {
    const { store, revoked } = fakeStore();
    await revokeRuntimeProxyTokens(store, ["id-1", "id-2"]);
    expect(revoked).toEqual(["id-1", "id-2"]);
  });
});
