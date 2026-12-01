import { describe, expect, test } from "bun:test";
import { relative } from "node:path";
import {
  LEGACY_PROVIDER_STATE_ROOT,
  resolveProviderStatePaths,
} from "../../../agent/providers/provider-state-paths.ts";
import {
  FUSION_CHILD_DIRECTORY,
  RUNNER_FILESYSTEM_TURNS_DIRECTORY,
} from "../../../runtime/runner-filesystem-policy.ts";
import { type AgentCwdPlatformPathOperation, agentCwdPlatformPathDecision } from "../agent-cwd-platform-path-policy.ts";

const READ_OPERATIONS: AgentCwdPlatformPathOperation[] = ["list", "read"];
const ALL_OPERATIONS: AgentCwdPlatformPathOperation[] = [...READ_OPERATIONS, "write"];

/** Every provider's state directory a legacy task-mode chat keeps in its own tree, from the producer itself. */
function legacyTaskProviderStatePaths(): string[] {
  const taskRoot = "/artifacts/legacy-task";
  const { stateRoot: _stateRoot, temporaryRoot: _temporaryRoot, ...dirs } = resolveProviderStatePaths(taskRoot);
  const stateDirs = Object.values(dirs).filter((dir): dir is string => dir !== null);
  expect(stateDirs).toHaveLength(Object.keys(dirs).length);
  const paths = stateDirs.map((dir) => `${relative(taskRoot, dir)}/state.json`);
  expect(paths.every((path) => path.startsWith(`${LEGACY_PROVIDER_STATE_ROOT}/`))).toBe(true);
  return [LEGACY_PROVIDER_STATE_ROOT, ...paths, `${LEGACY_PROVIDER_STATE_ROOT}/opencode/xdg/data/opencode/auth.json`];
}

describe("agent cwd platform path policy", () => {
  test.each(ALL_OPERATIONS)("denies every provider state tree for %s", (operation) => {
    for (const path of [
      ".claude/settings.json",
      ".codex/config.toml",
      ".codex-home/config.toml",
      ".cursor/session.json",
      ".opencode/state.json",
    ]) {
      expect(
        agentCwdPlatformPathDecision({
          operation,
          requestedPath: path,
          resolvedPath: path,
          ownChatContextSlug: "current-chat",
        }),
      ).toBe("deny");
    }
  });

  test.each(ALL_OPERATIONS)("denies every legacy task-mode provider's state for %s", (operation) => {
    for (const path of legacyTaskProviderStatePaths()) {
      expect(
        agentCwdPlatformPathDecision({
          operation,
          requestedPath: path,
          resolvedPath: path,
          ownChatContextSlug: null,
        }),
      ).toBe("deny");
    }
  });

  test.each(ALL_OPERATIONS)("denies aliases into the legacy provider-state root for %s", (operation) => {
    for (const [requestedPath, resolvedPath] of [
      ["deliverables/public.txt", `${LEGACY_PROVIDER_STATE_ROOT}/opencode/xdg/data/opencode/auth.json`],
      [".Somic-Provider-State/claude/.credentials.json", `${LEGACY_PROVIDER_STATE_ROOT}/claude/.credentials.json`],
      [`x/../${LEGACY_PROVIDER_STATE_ROOT}/codex/auth.json`, `${LEGACY_PROVIDER_STATE_ROOT}/codex/auth.json`],
    ] as const) {
      expect(
        agentCwdPlatformPathDecision({
          operation,
          requestedPath,
          resolvedPath,
          ownChatContextSlug: null,
        }),
      ).toBe("deny");
    }
  });

  test.each(
    ALL_OPERATIONS,
  )("denies a turn's temporary root and a Fusion child's trees at any depth for %s", (operation) => {
    const session = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
    for (const path of [
      RUNNER_FILESYSTEM_TURNS_DIRECTORY,
      `${RUNNER_FILESYSTEM_TURNS_DIRECTORY}/${session}/.somic-thin-mcp-${session}.json`,
      `${RUNNER_FILESYSTEM_TURNS_DIRECTORY}/${session}/provider-state/opencode/xdg/cache/.bun/install/cache/x.js`,
      `${LEGACY_PROVIDER_STATE_ROOT}/opencode/xdg/config/${RUNNER_FILESYSTEM_TURNS_DIRECTORY}/${session}/x.json`,
      `site/${RUNNER_FILESYSTEM_TURNS_DIRECTORY}/${session}/x.json`,
      `${FUSION_CHILD_DIRECTORY}/${session}/${session}/${session}/temporary/x.json`,
      `site/${FUSION_CHILD_DIRECTORY}/x.json`,
    ]) {
      expect({
        path,
        decision: agentCwdPlatformPathDecision({
          operation,
          requestedPath: path,
          resolvedPath: path,
          ownChatContextSlug: null,
        }),
      }).toEqual({ path, decision: "deny" });
    }
  });

  test.each(ALL_OPERATIONS)("denies every legacy root provider-state file for %s", (operation) => {
    for (const path of [".session.jsonl", ".session.json", ".claude.lock"]) {
      expect(
        agentCwdPlatformPathDecision({
          operation,
          requestedPath: path,
          resolvedPath: path,
          ownChatContextSlug: null,
        }),
      ).toBe("deny");
    }
  });

  test.each(READ_OPERATIONS)("%s denies every context tree, including the caller's own", (operation) => {
    for (const path of [".context/current-chat/notes.md", ".context/sibling-chat/notes.md"]) {
      expect(
        agentCwdPlatformPathDecision({
          operation,
          requestedPath: path,
          resolvedPath: path,
          ownChatContextSlug: "current-chat",
        }),
      ).toBe("deny");
    }
  });

  test("write allows only the caller's persisted context slug", () => {
    expect(
      agentCwdPlatformPathDecision({
        operation: "write",
        requestedPath: ".context/current-chat/notes.md",
        resolvedPath: ".context/current-chat/notes.md",
        ownChatContextSlug: "current-chat",
      }),
    ).toBe("allow-platform-write");
    for (const [ownChatContextSlug, requestedPath] of [
      ["current-chat", ".context/sibling-chat/notes.md"],
      [null, ".context/current-chat/notes.md"],
    ] as const) {
      expect(
        agentCwdPlatformPathDecision({
          operation: "write",
          requestedPath,
          resolvedPath: requestedPath,
          ownChatContextSlug,
        }),
      ).toBe("deny");
    }
  });

  test.each(ALL_OPERATIONS)("denies provider state nested under own context for %s", (operation) => {
    const path = ".context/current-chat/.codex/session.json";
    expect(
      agentCwdPlatformPathDecision({
        operation,
        requestedPath: path,
        resolvedPath: path,
        ownChatContextSlug: "current-chat",
      }),
    ).toBe("deny");
  });

  test.each(ALL_OPERATIONS)("denies public-looking aliases into protected state for %s", (operation) => {
    for (const resolvedPath of [
      ".context/current-chat/notes.md",
      ".context/sibling-chat/notes.md",
      ".codex/config.toml",
    ]) {
      expect(
        agentCwdPlatformPathDecision({
          operation,
          requestedPath: "deliverables/public.txt",
          resolvedPath,
          ownChatContextSlug: "current-chat",
        }),
      ).toBe("deny");
    }
  });

  test.each(ALL_OPERATIONS)("allows ordinary shared workspace paths for %s", (operation) => {
    for (const path of ["design.md", "deliverables/site/index.html", "references/source.pdf"]) {
      expect(
        agentCwdPlatformPathDecision({
          operation,
          requestedPath: path,
          resolvedPath: path,
          ownChatContextSlug: null,
        }),
      ).toBe("allow");
    }
  });
});
