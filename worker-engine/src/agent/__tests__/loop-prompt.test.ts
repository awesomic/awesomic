import { describe, expect, test } from "bun:test";
import { AGENT_FILESYSTEM_POLICY_VERSION, type AgentFilesystemPolicy } from "../../runtime/agent-filesystem-policy.ts";
import { RUNTIME_PROVIDER_AUTH_ROOT } from "../../runtime/runtime-wire.ts";
import { withAgentFilesystemAuthReadRoots } from "../agent-filesystem-policy-builder.ts";
import { buildWorkspacePrompt, runAgentTurn } from "../loop.ts";
import { agentFilesystemEnvironment } from "../providers/filesystem-confinement.ts";
import type { AgentProvider, ProviderRunOpts } from "../providers/provider.ts";
import type { WorkspaceWatcher } from "../workspace.ts";
import { temporaryFolderRule } from "../workspace-prompt.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";
// Fixtures of the Cursor-on-Vercel cases below.

/**
 * The provider these Cursor-shaped turns run on. The open-source edition has no Cursor (its loop
 * branch is a stub there), so its copy runs the same turn on Codex.
 */
const TURN_PROVIDER: AgentProvider["id"] = (
  [
    "codex",
  ] as const
)[0];

function watcherFactory(): WorkspaceWatcher {
  return { async stop() {} };
}

async function captureCursorRun(
  overrides: Partial<Parameters<typeof runAgentTurn>[0]> = {},
  providerId: AgentProvider["id"] = TURN_PROVIDER,
): Promise<ProviderRunOpts> {
  let captured: ProviderRunOpts | null = null;
  const provider: AgentProvider = {
    id: providerId,
    run(opts) {
      captured = opts;
      return {
        events: (async function* () {
          yield {
            type: "session.started",
            provider: providerId,
            providerSessionId: opts.providerSessionId,
            model: opts.model,
          } as const;
          yield { type: "session.completed", model: opts.model } as const;
        })(),
        async interrupt() {},
      };
    },
  };
  const turn = runAgentTurn({
    sessionId: SESSION_ID,
    sdkSessionId: null,
    cwd: "/vercel/sandbox/artifacts/task-1",
    prompt: "Summarize https://example.com in chat.",
    abortSignal: new AbortController().signal,
    provider,
    watcherFactory,
    allowedTools: ["mcp__browser__browse_url"],
    mcpServers: {
      browser: {
        type: "stdio",
        command: "/host/bun",
        args: ["/host/mcp-browser.ts"],
        env: { DATABASE_URL: "must-not-cross" },
      },
    },
    ...overrides,
  });
  for await (const _event of turn.events) {
    // Drain the turn so the captured provider run settles.
  }
  await turn.done;
  if (!captured) throw new Error("expected Cursor provider invocation");
  return captured;
}

describe("buildWorkspacePrompt", () => {
  test("carries server-derived hard denies to the provider boundary", async () => {
    const captured = await captureCursorRun({ disallowedTools: ["mcp__tool_figma__use_figma"] });

    expect(captured.disallowedTools).toEqual(["mcp__tool_figma__use_figma"]);
  });

  test("threads the server-selected runtime into prepared-state prompt boundaries", async () => {
    const captured = await captureCursorRun({ runtimeBackendKind: "digitalocean" });

    expect(captured.prompt).toContain("`.awesomic/` is reserved for Studio-managed credentials");
    expect(captured.prompt).not.toContain("Use `.awesomic/` by default for reusable project-preparation state");
  });

  test("threads the chat context to the root provider while preserving project cwd", async () => {
    const captured = await captureCursorRun({
      chatContextRoot: "/vercel/sandbox/artifacts/task-1/.context/chat-a",
    });

    expect(captured.cwd).toBe("/vercel/sandbox/artifacts/task-1");
    expect(captured.chatContextRoot).toBe("/vercel/sandbox/artifacts/task-1/.context/chat-a");
    expect(captured.prompt).toContain("CHAT CONTEXT ROOT: /vercel/sandbox/artifacts/task-1/.context/chat-a");
  });

  // Production 24-31.10: agents wrote `"$TMPDIR/x.png"` and then Read the guessed
  // `/tmp/x.png`. The prompt must name the folder the provider's `$TMPDIR` really is.
  function turnPolicy(sessionId: string): AgentFilesystemPolicy {
    return {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: "agent_project_and_context_v1",
      projectRoot: "/vercel/sandbox/artifacts/task-1",
      contextRoot: "/vercel/sandbox/artifacts/.somic-chat-contexts/task-1/chat-a",
      temporaryRoot: `/vercel/sandbox/artifacts/.somic-agent-turns/${sessionId}`,
      runtimeReadExecuteRoots: [],
      authReadRoots: [],
    };
  }

  test("names the temporary folder the provider's $TMPDIR is set from", async () => {
    const captured = await captureCursorRun({ filesystemPolicy: turnPolicy(SESSION_ID) });
    const tmpdir = agentFilesystemEnvironment(captured.filesystemPolicy).TMPDIR;

    expect(tmpdir).toBe(`/vercel/sandbox/artifacts/.somic-agent-turns/${SESSION_ID}`);
    expect(captured.prompt).toContain(temporaryFolderRule(tmpdir as string));
  });

  test("names the prepared execution's temporary folder when preparation replaces the policy", async () => {
    const prepared = turnPolicy("00000000-0000-4000-8000-0000000000aa");
    const captured = await captureCursorRun({
      filesystemPolicy: turnPolicy(SESSION_ID),
      prepareProviderExecution: async () => ({ filesystemPolicy: prepared }),
    });

    expect(captured.filesystemPolicy).toBe(prepared);
    expect(captured.prompt).toContain(temporaryFolderRule(prepared.temporaryRoot));
    expect(captured.prompt).not.toContain(turnPolicy(SESSION_ID).temporaryRoot);
  });

  // Production 12.11: an agent wrote its mask under `$TMPDIR` as told, and the image tool refused
  // it as outside the workspace. The tool must get the same folder from the turn's policy.
  test("hands the image tools the same temporary folder the provider's $TMPDIR is set from", async () => {
    const imagegen = {
      type: "stdio" as const,
      command: "/host/bun",
      args: ["/host/mcp-imagegen.ts"],
      env: { SOMIC_TASK_CWD: "/vercel/sandbox/artifacts/task-1" },
    };
    const policy = turnPolicy(SESSION_ID);

    // Every other provider gets the host entry and rebuilds it (in a sandbox) or spawns it as is.
    const host = await captureCursorRun({ filesystemPolicy: policy, mcpServers: { imagegen } }, "claude");
    expect((host.mcpServers?.imagegen as { env: Record<string, string> }).env).toEqual({
      SOMIC_TASK_CWD: "/vercel/sandbox/artifacts/task-1",
      SOMIC_TASK_TMPDIR: policy.temporaryRoot,
    });

    const noPolicy = await captureCursorRun({ mcpServers: { imagegen } }, "claude");
    expect((noPolicy.mcpServers?.imagegen as { env: Record<string, string> }).env).toEqual(imagegen.env);
  });

  test("hands the image tools the prepared policy's temporary folder, the one the prompt names", async () => {
    const imagegen = {
      type: "stdio" as const,
      command: "/host/bun",
      args: ["/host/mcp-imagegen.ts"],
      env: { SOMIC_TASK_CWD: "/vercel/sandbox/artifacts/task-1" },
    };
    const policy = turnPolicy(SESSION_ID);
    // Production: preparation adds the turn's provider-auth read root and keeps every other root.
    const productionPrepared = withAgentFilesystemAuthReadRoots(policy, [
      `${RUNTIME_PROVIDER_AUTH_ROOT}/${SESSION_ID}/00000000-0000-4000-8000-0000000000bb`,
    ]);
    // The loop's contract allows a replaced policy too; the tools must follow it like the prompt does.
    const replaced = turnPolicy("00000000-0000-4000-8000-0000000000aa");
    for (const prepared of [productionPrepared, replaced]) {
      const captured = await captureCursorRun(
        {
          filesystemPolicy: policy,
          prepareProviderExecution: async () => ({ filesystemPolicy: prepared }),
          mcpServers: { imagegen },
        },
        "claude",
      );
      const tmpdir = agentFilesystemEnvironment(captured.filesystemPolicy).TMPDIR as string;
      expect(tmpdir).toBe(prepared.temporaryRoot);
      expect(captured.prompt).toContain(temporaryFolderRule(tmpdir));
      expect((captured.mcpServers?.imagegen as { env: Record<string, string> }).env.SOMIC_TASK_TMPDIR).toBe(tmpdir);
    }
  });

  test("states no temporary folder for a turn without a filesystem policy", async () => {
    const captured = await captureCursorRun();

    expect(captured.filesystemPolicy).toBeUndefined();
    expect(captured.prompt).not.toContain("Your `$TMPDIR` is");
  });

  test("frames brief.md as initial context, not the current instruction", () => {
    const prompt = buildWorkspacePrompt("claude", "/tmp/task", "Change only the pricing section");

    expect(prompt).toContain("`brief.md`");
    expect(prompt).toContain("initial task brief");
    expect(prompt).toContain("directly conflicts");
    expect(prompt).toContain("<user_request>\nChange only the pricing section\n</user_request>");
  });

  test("routes attached canvases to native Video Studio for every provider", () => {
    for (const provider of ["claude", "codex", "opencode", "cursor"] as const) {
      const prompt = buildWorkspacePrompt(
        provider,
        "/tmp/task",
        "can you build a simple video saying awesomic studio rocks in flashing colors and lights",
        undefined,
        [],
        {
          videoContext: {
            videoProjectId: "11111111-2222-4333-8444-555555555555",
            nodeId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            nodeType: "video_generation",
          },
        },
      );

      expect(prompt).toContain("Native Video Studio canvas mode (system-owned routing):");
      expect(prompt).toContain("11111111-2222-4333-8444-555555555555");
      expect(prompt).toContain("mcp__video_studio__run_video_studio_node");
      expect(prompt).toContain("mcp__video_studio__export_video_studio_sequence");
      expect(prompt).toContain("text_input.out -> image_generation.prompt or video_generation.prompt");
      expect(prompt).toContain("video_generation.out -> clip_sequence.clip");
      expect(prompt).toContain("Do NOT call generic `mcp__imagegen__generate_image`");
      expect(prompt).toContain("Do NOT run the `remotion-video` doctor");
      expect(prompt).toContain("Do NOT call `mcp__imagegen__generate_video`");
      expect(prompt).not.toContain("run its doctor gate first");
      expect(prompt.indexOf("Native Video Studio canvas mode")).toBeLessThan(prompt.indexOf("<user_request>"));
    }
  });

  test("resumed provider sessions still carry the selection context", () => {
    for (const provider of ["claude", "codex", "opencode", "cursor"] as const) {
      const prompt = buildWorkspacePrompt(provider, "/tmp/task", "Now swap the second take", undefined, [], {
        resumedProviderSession: true,
        videoContext: { videoProjectId: "11111111-2222-4333-8444-555555555555" },
      });

      expect(prompt).toContain("Native Video Studio canvas mode (system-owned routing):");
      expect(prompt).toContain("11111111-2222-4333-8444-555555555555");
    }
  });

  test("omits the selection section without a video context", () => {
    const prompt = buildWorkspacePrompt("claude", "/tmp/task", "Change only the pricing section");
    expect(prompt).not.toContain("Video Studio selection context");
  });




});
