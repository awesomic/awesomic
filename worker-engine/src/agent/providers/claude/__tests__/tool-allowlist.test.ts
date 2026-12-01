import { describe, expect, test } from "bun:test";
import { CLAUDE_CONFINED_PERMISSION_HOOKS, createWorkspaceToolGuard } from "../tool-allowlist.ts";

describe("CLAUDE_CONFINED_PERMISSION_HOOKS", () => {
  test("answers a Bash permission prompt with exactly the CLI's allow output", () => {
    const [entry] = CLAUDE_CONFINED_PERMISSION_HOOKS.PermissionRequest;
    expect(CLAUDE_CONFINED_PERMISSION_HOOKS.PermissionRequest).toHaveLength(1);
    expect(entry?.matcher).toBe("Bash");
    const [hook] = entry?.hooks ?? [];
    expect(hook?.type).toBe("command");
    // The CLI runs the command through a shell and parses stdout as the hook output.
    const run = Bun.spawnSync(["sh", "-c", hook?.command ?? ""], { env: {} });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout.toString())).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
    });
  });
});

describe("createWorkspaceToolGuard", () => {
  test("allows relative and in-workspace file paths", async () => {
    const guard = createWorkspaceToolGuard("/tmp/somic-task");

    await expect(
      guard(
        "Write",
        { file_path: "index.html" },
        {
          signal: new AbortController().signal,
          requestId: "req-t1",
          toolUseID: "t1",
        },
      ),
    ).resolves.toMatchObject({
      behavior: "allow",
      updatedInput: { file_path: "index.html" },
    });
    await expect(
      guard(
        "Write",
        { file_path: "/tmp/somic-task/styles/site.css" },
        { signal: new AbortController().signal, requestId: "req-t2", toolUseID: "t2" },
      ),
    ).resolves.toMatchObject({
      behavior: "allow",
      updatedInput: { file_path: "/tmp/somic-task/styles/site.css" },
    });
  });

  test("echoes MCP tool input verbatim so server-side Zod schemas accept it", async () => {
    const guard = createWorkspaceToolGuard("/tmp/somic-task");
    const input = { prompt: "minimal hero photo", width: 1600, height: 900 };

    const result = await guard("mcp__imagegen__generate_image", input, {
      signal: new AbortController().signal,
      requestId: "req-t-mcp",
      toolUseID: "t-mcp",
    });

    // Without updatedInput, the SDK forwards `undefined` to the MCP handler and
    // Zod rejects it with "expected record, received undefined".
    expect(result).toEqual({ behavior: "allow", updatedInput: input });
  });

  test("denies file paths outside the task workspace", async () => {
    const guard = createWorkspaceToolGuard("/tmp/somic-task");

    await expect(
      guard(
        "Write",
        { file_path: "/tmp/index.html" },
        {
          signal: new AbortController().signal,
          requestId: "req-t1",
          toolUseID: "t1",
        },
      ),
    ).resolves.toMatchObject({
      behavior: "deny",
    });
  });

  test("denies SDK blockedPath outside the task workspace", async () => {
    const guard = createWorkspaceToolGuard("/tmp/somic-task");

    await expect(
      guard(
        "Bash",
        { command: "cat > /tmp/index.html" },
        {
          signal: new AbortController().signal,
          requestId: "req-t1",
          toolUseID: "t1",
          blockedPath: "/tmp/index.html",
        },
      ),
    ).resolves.toMatchObject({
      behavior: "deny",
    });
  });
});
