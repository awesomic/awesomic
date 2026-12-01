/**
 * Producer side of the MCP tool failure code contract.
 *
 * The workspace-file MCP servers used to answer every failure with
 * `JSON.stringify({ error: error.message })`. A confinement refusal, a missing
 * `SOMIC_TASK_CWD`, and a file the agent never wrote all arrived as three
 * different English sentences, so the admin Errors classifier
 * (`api/routes/admin-error-causes.ts`) could only drop them into `other`.
 *
 * These tests pin the producer half: the real errors carry a stable code, the
 * human message survives untouched next to it, and an error with no declared
 * code still produces byte-identical output to the old payload.
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MCP_TOOL_ERROR_CODES,
  type McpToolErrorCode,
  mcpToolErrorCode,
  mcpToolErrorPayload,
} from "../mcp-tool-error.ts";
import { scoreHtml } from "../quality-scorer.ts";
import { resolveWorkspacePath } from "../workspace-path.ts";

async function codeOfThrown(run: () => Promise<unknown>): Promise<McpToolErrorCode | null> {
  try {
    await run();
  } catch (error) {
    return mcpToolErrorCode(error);
  }
  throw new Error("expected the call to reject");
}

describe("MCP tool error code contract", () => {
  test("declares a frozen, snake_case code set", () => {
    expect(Object.isFrozen(MCP_TOOL_ERROR_CODES)).toBe(true);
    expect(MCP_TOOL_ERROR_CODES.length).toBeGreaterThan(0);
    for (const code of MCP_TOOL_ERROR_CODES) {
      expect(code).toMatch(/^[a-z][a-z0-9_]{2,63}$/);
    }
    expect(new Set(MCP_TOOL_ERROR_CODES).size).toBe(MCP_TOOL_ERROR_CODES.length);
  });

  test("only recognises codes from the declared set", () => {
    expect(mcpToolErrorCode({ code: "workspace_path_rejected" })).toBe("workspace_path_rejected");
    // An attacker-shaped or drifted `code` must not become a wire code.
    expect(mcpToolErrorCode({ code: "not_a_declared_code" })).toBeNull();
    // The realistic collision: Node puts its own errno on `code`, and these
    // tools read files constantly. It must not reach the wire as a taxonomy code.
    expect(mcpToolErrorCode(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }))).toBeNull();
    expect(mcpToolErrorPayload(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }), "fb")).toEqual({
      error: "ENOENT: no such file",
    });
    expect(mcpToolErrorCode({ code: 42 })).toBeNull();
    expect(mcpToolErrorCode(new Error("plain"))).toBeNull();
    expect(mcpToolErrorCode(null)).toBeNull();
    expect(mcpToolErrorCode("workspace_root_unset")).toBeNull();
  });
});

describe("mcpToolErrorPayload", () => {
  test("keeps the pre-existing shape for an error that declares no code", () => {
    // The old payload, byte for byte — an uncoded failure must not change.
    expect(mcpToolErrorPayload(new Error("boom"), "Unknown error during HTML scoring")).toEqual({ error: "boom" });
    expect(mcpToolErrorPayload({}, "Unknown error during HTML scoring")).toEqual({
      error: "Unknown error during HTML scoring",
    });
  });

  test("adds the code without rewriting what the agent reads", () => {
    const error = Object.assign(new Error('"../secret.txt" is outside your task workspace.'), {
      code: "workspace_path_rejected" as const,
    });
    expect(mcpToolErrorPayload(error, "Unknown error")).toEqual({
      error: "workspace_path_rejected",
      message: '"../secret.txt" is outside your task workspace.',
    });
  });

  test("never interpolates caller data into the code itself", () => {
    const secret = "/private/tenant-a/index.html";
    const error = Object.assign(new Error(`File does not exist: ${secret}`), {
      code: "quality_target_missing" as const,
    });
    const payload = mcpToolErrorPayload(error, "Unknown error");
    expect(payload.error).toBe("quality_target_missing");
    expect(payload.error).not.toContain(secret);
    expect(MCP_TOOL_ERROR_CODES).toContain(payload.error as McpToolErrorCode);
  });
});

describe("workspace and quality failures name themselves", () => {
  let workspaceDir: string;
  let outsideDir: string;

  /**
   * `scoreHtml` resolves the workspace from `process.env` (its confinement root
   * is server-derived, never a caller argument), so the quality cases set and
   * restore it rather than passing an env object.
   */
  async function withDirs(run: () => Promise<void>): Promise<void> {
    workspaceDir = await mkdtemp(join(tmpdir(), "mcp-tool-error-ws-"));
    outsideDir = await mkdtemp(join(tmpdir(), "mcp-tool-error-outside-"));
    const previousTaskCwd = process.env.SOMIC_TASK_CWD;
    process.env.SOMIC_TASK_CWD = workspaceDir;
    try {
      await run();
    } finally {
      if (previousTaskCwd === undefined) delete process.env.SOMIC_TASK_CWD;
      else process.env.SOMIC_TASK_CWD = previousTaskCwd;
      await rm(workspaceDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  }

  test("an unset workspace root is a configuration failure, not a path refusal", async () => {
    expect(await codeOfThrown(() => resolveWorkspacePath("index.html", {}))).toBe("workspace_root_unset");
    expect(await codeOfThrown(() => resolveWorkspacePath("index.html", { SOMIC_TASK_CWD: "   " }))).toBe(
      "workspace_root_unset",
    );
  });

  test("every confinement refusal is one path-rejected code", async () => {
    await withDirs(async () => {
      const env = { SOMIC_TASK_CWD: workspaceDir };
      expect(await codeOfThrown(() => resolveWorkspacePath("", env))).toBe("workspace_path_rejected");
      expect(await codeOfThrown(() => resolveWorkspacePath("../escape.html", env))).toBe("workspace_path_rejected");
      expect(await codeOfThrown(() => resolveWorkspacePath(join(outsideDir, "x.html"), env))).toBe(
        "workspace_path_rejected",
      );

      await writeFile(join(outsideDir, "secret.html"), "<html></html>");
      await symlink(join(outsideDir, "secret.html"), join(workspaceDir, "link.html"));
      expect(await codeOfThrown(() => resolveWorkspacePath("link.html", env))).toBe("workspace_path_rejected");
    });
  });

  test("a quality target the agent never wrote names itself", async () => {
    await withDirs(async () => {
      expect(await codeOfThrown(() => scoreHtml("never-written.html"))).toBe("quality_target_missing");
      // A directory is present but unscoreable — same code, different message.
      expect(await codeOfThrown(() => scoreHtml("."))).toBe("quality_target_missing");
    });
  });

  test("the preserved messages are still the ones a human reads", async () => {
    await withDirs(async () => {
      const missing = mcpToolErrorPayload(
        await scoreHtml("never-written.html").catch((error: unknown) => error),
        "Unknown error during HTML scoring",
      );
      expect(missing).toEqual({
        error: "quality_target_missing",
        message: expect.stringContaining("File does not exist:"),
      });

      const outside = mcpToolErrorPayload(
        await resolveWorkspacePath(join(outsideDir, "x.html"), { SOMIC_TASK_CWD: workspaceDir }).catch(
          (error: unknown) => error,
        ),
        "Unknown error during HTML scoring",
      );
      expect(outside).toEqual({
        error: "workspace_path_rejected",
        message: expect.stringContaining("outside your task workspace"),
      });
    });
  });
});
