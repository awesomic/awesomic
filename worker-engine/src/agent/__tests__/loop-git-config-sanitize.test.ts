/**
 * agent/loop.ts — every turn checks the project's git config before any agent
 * of the turn runs git: a config another chat saved must not name a command
 * this turn's git runs.
 */

import { describe, expect, test } from "bun:test";
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { SandboxCommandOptions, SandboxHandle } from "@/sandbox/backend.ts";
import { runAgentTurn } from "../loop.ts";
import {
  PROJECT_GIT_CONFIG_SANITIZE_SCRIPT,
  PROJECT_GIT_CONFIG_UNSAFE_ERROR_CODE,
} from "../project-git-config-sanitize.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import type { AgentProvider, ProviderRunResult } from "../providers/provider.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000703";
const PROJECT_ROOT = "/vercel/sandbox/artifacts/projects/00000000-0000-4000-8000-000000000704";
const POLICY = { kind: "agent_project_and_context_v1", projectRoot: PROJECT_ROOT } as unknown as AgentFilesystemPolicy;

function recordingProvider(order: string[]): AgentProvider {
  return {
    id: "codex",
    run(): ProviderRunResult {
      order.push("provider");
      async function* events(): AsyncIterable<NormalizedEvent> {
        yield { type: "session.started", provider: "codex", providerSessionId: "provider-session-1" };
        yield { type: "session.completed" };
      }
      return { events: events(), async interrupt() {} };
    },
  };
}

async function runTurn(stdout: string) {
  const order: string[] = [];
  const commands: Array<{ cmd: string; args: string[]; opts: SandboxCommandOptions | undefined }> = [];
  const sandbox = {
    async runCommand(cmd: string, args: string[], opts?: SandboxCommandOptions) {
      order.push("git-config-check");
      commands.push({ cmd, args, opts });
      return { exitCode: 0, stdout, stderr: "" };
    },
  } as unknown as SandboxHandle;
  const turn = runAgentTurn({
    sessionId: SESSION_ID,
    sdkSessionId: null,
    provider: recordingProvider(order),
    cwd: PROJECT_ROOT,
    prompt: "commit my change",
    abortSignal: new AbortController().signal,
    watcherFactory: () => ({ async stop() {} }),
    sandbox,
    filesystemPolicy: POLICY,
  });
  for await (const _ of turn.events) {
    // drain
  }
  const done = await turn.done;
  return { order, commands, done };
}

describe("runAgentTurn — project git config check", () => {
  test("runs on the turn's runtime, under its filesystem policy, before the provider", async () => {
    const { order, commands, done } = await runTurn("");
    expect(done.error).toBeNull();
    expect(order).toEqual(["git-config-check", "provider"]);
    expect(commands[0]?.cmd).toBe("sh");
    expect(commands[0]?.args).toEqual(["-c", PROJECT_GIT_CONFIG_SANITIZE_SCRIPT, expect.any(String), PROJECT_ROOT]);
    expect(commands[0]?.opts?.filesystemPolicy).toBe(POLICY);
  });

  test("a config it could not clean fails the turn before the provider runs", async () => {
    const { order, done } = await runTurn(`AWESOMIC_GIT_CONFIG_UNSAFE ${PROJECT_ROOT}/.git/config\n`);
    expect(order).toEqual(["git-config-check"]);
    expect(String((done.error as { message?: string } | null)?.message ?? done.error)).toContain(
      PROJECT_GIT_CONFIG_UNSAFE_ERROR_CODE,
    );
  });
});
