import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import {
  buildPersonalConnectionPolicy,
  markPersonalConnectionUse,
  type PersonalConnectionPolicyInput,
  personalConnectionForToolUse,
} from "../personal-connection-use.ts";

function policyInput(overrides: Partial<PersonalConnectionPolicyInput> = {}): PersonalConnectionPolicyInput {
  return {
    sharedChat: true,
    ownerName: "Alex Rivera",
    mountedServerKeys: ["apps", "tool_notes", "tool_notes__team", "tool_wiki", "studio_docs"],
    appsServerKey: "apps",
    agentTools: [
      { runtimeServerKey: "tool_notes", personal: true },
      { runtimeServerKey: "tool_notes__team", personal: false },
      { runtimeServerKey: "tool_wiki", personal: false },
    ],
    keychainNames: [
      { scope: "user", delivery: "readable" },
      { scope: "team", delivery: "readable" },
    ],
    githubToken: true,
    ...overrides,
  };
}

function toolUse(toolName: string, input: unknown): AgentEventEnvelope {
  return {
    id: "env-1",
    session_id: "s-1",
    seq: 3,
    role: "assistant",
    message_type: "tool_use",
    content: { type: "tool_use", toolName, toolUseId: "call-1", input },
    parent_id: null,
    subagent_id: null,
    created_at: new Date("2026-10-21T00:00:00.000Z"),
  };
}

const ALEX = { owner_name: "Alex Rivera" };

describe("buildPersonalConnectionPolicy", () => {
  test("a chat only its author can open needs no marks", () => {
    expect(buildPersonalConnectionPolicy(policyInput({ sharedChat: false }))).toBeNull();
  });

  test("a shared chat with no personal credential delivered needs no marks", () => {
    expect(
      buildPersonalConnectionPolicy(
        policyInput({
          mountedServerKeys: ["tool_wiki"],
          keychainNames: [{ scope: "team", delivery: "readable" }],
          githubToken: false,
        }),
      ),
    ).toBeNull();
  });

  test("an unusable personal key and an unmounted apps server count as nothing delivered", () => {
    const policy = buildPersonalConnectionPolicy(
      policyInput({
        mountedServerKeys: ["tool_wiki"],
        keychainNames: [{ scope: "user", delivery: "sealed_unavailable" }],
        githubToken: false,
      }),
    );
    expect(policy).toBeNull();
  });
});

describe("personalConnectionForToolUse", () => {
  const policy = buildPersonalConnectionPolicy(policyInput());

  test("a connected app or personal Agent Tool call is marked with the owner's name", () => {
    expect(personalConnectionForToolUse(policy, "mcp__apps__apps_run", { tool_slug: "GMAIL_SEND" })).toEqual({
      kind: "app",
      ...ALEX,
    });
    expect(personalConnectionForToolUse(policy, "mcp__tool_notes__search", {})).toEqual({
      kind: "agent_tool",
      ...ALEX,
    });
  });

  test("a team tool — even one whose key extends a personal key — and built-in tools are never marked", () => {
    expect(personalConnectionForToolUse(policy, "mcp__tool_wiki__search", {})).toBeNull();
    expect(personalConnectionForToolUse(policy, "mcp__tool_notes__team__search", {})).toBeNull();
    expect(personalConnectionForToolUse(policy, "mcp__studio_docs__read", {})).toBeNull();
    expect(personalConnectionForToolUse(policy, "mcp__apps_extra__run", {})).toBeNull();
    expect(personalConnectionForToolUse(policy, "Read", { file_path: "/x" })).toBeNull();
  });

  test("every shell command can read the author's personal keys, named or not", () => {
    for (const command of ["ssh -i $DEPLOY_SSH_KEY host", "bash deploy.sh", ["node", "script.js"]]) {
      expect(personalConnectionForToolUse(policy, "Bash", { command })).toEqual({ kind: "key", ...ALEX });
    }
    expect(personalConnectionForToolUse(policy, "command_execution", { cmd: "npm test" })).toEqual({
      kind: "key",
      ...ALEX,
    });
  });

  test("a GitHub command is marked as the personal GitHub token", () => {
    for (const command of [
      "git push origin main",
      ["git", "clone", "x"],
      "curl https://api.github.com/user",
      // gh reads $GH_TOKEN itself, so its subcommands act as the sender on GitHub.
      "gh pr create --fill",
      ["gh", "api", "user"],
      "cd repo && gh issue list",
    ]) {
      expect(personalConnectionForToolUse(policy, "Bash", { command })).toEqual({ kind: "github", ...ALEX });
    }
    // Printing gh's version reaches no one; with personal keys present it is the generic mark.
    expect(personalConnectionForToolUse(policy, "Bash", { command: "gh --version" })).toEqual({ kind: "key", ...ALEX });
    const githubOnly = buildPersonalConnectionPolicy(policyInput({ keychainNames: [] }));
    expect(personalConnectionForToolUse(githubOnly, "Bash", { command: "ls" })).toEqual({ kind: "github", ...ALEX });
  });

  test("without personal keys or GitHub a shell command is not marked", () => {
    const appsOnly = buildPersonalConnectionPolicy(policyInput({ keychainNames: [], githubToken: false }));
    expect(personalConnectionForToolUse(appsOnly, "Bash", { command: "git push" })).toBeNull();
    expect(personalConnectionForToolUse(null, "mcp__apps__apps_run", {})).toBeNull();
  });
});

describe("markPersonalConnectionUse", () => {
  test("stamps the snake_case wire field on a matching tool_use and leaves everything else untouched", () => {
    const policy = buildPersonalConnectionPolicy(policyInput({ ownerName: null }));
    const marked = markPersonalConnectionUse(toolUse("mcp__apps__apps_run", { tool_slug: "GMAIL_SEND" }), policy);
    expect(marked.content).toMatchObject({ personal_connection: { kind: "app", owner_name: null } });
    const plain = toolUse("Read", { file_path: "/x" });
    expect(markPersonalConnectionUse(plain, policy)).toBe(plain);
    const unshared = toolUse("mcp__apps__apps_run", {});
    expect(markPersonalConnectionUse(unshared, null)).toBe(unshared);
  });
});
