/**
 * A personal-subscription follow-up resumes the provider's own session: only
 * the credential is per turn, the provider's transcripts stay in the chat's
 * state. Two turns per provider, with the credential released between them.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { withAgentFilesystemAuthReadRoots } from "@/agent/agent-filesystem-policy-builder.ts";
import { CodexProvider } from "@/agent/providers/codex/adapter.ts";
import { personalCodexHomeLinksCommand } from "@/agent/providers/codex/personal-sessions.ts";
import type { NormalizedEvent } from "@/agent/providers/normalized-event.ts";
import type { ProviderAuthInput } from "@/agent/providers/provider.ts";
import { isStaleSessionError } from "@/agent/stale-session-context.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import {
  AGENT_FILESYSTEM_POLICY_VERSION,
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  type AgentFilesystemPolicy,
} from "@/runtime/agent-filesystem-policy.ts";
import { parseRunnerFilesystemPolicy, runnerFilesystemTemporaryRoot } from "@/runtime/runner-filesystem-policy.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import { createProviderCredentialMaterializer } from "../provider-credential-materializer.ts";
import { createProviderAuthRuntime } from "../runtime.ts";

const SESSION_ID = "40000000-0000-4000-8000-000000000004";
const PROJECT_ID = "80000000-0000-4000-8000-000000000008";
const ACCOUNT_ID = "10000000-0000-4000-8000-000000000001";
const AUTH_EPOCH = "30000000-0000-4000-8000-000000000003";
const SETUP_TOKEN = "sk-ant-oat01-synthetic-personal-token";
const AUTH_JSON = {
  auth_mode: "chatgpt" as const,
  OPENAI_API_KEY: null,
  tokens: {
    id_token: "header.payload.signature",
    access_token: "synthetic-personal-access-token",
    refresh_token: "synthetic-personal-refresh-token",
    account_id: "provider-account",
  },
  last_refresh: "2026-10-22T12:00:00Z",
};
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function chatRoots() {
  const root = await mkdtemp(join(tmpdir(), "personal-resume-"));
  roots.push(root);
  // The canonical layout: the chat's context sits outside the project workspace.
  const projectRoot = join(root, "artifacts", "projects", PROJECT_ID);
  const contextRoot = join(root, "artifacts", ".somic-chat-contexts", PROJECT_ID, "chat");
  const temporaryRoot = join(root, "artifacts", ".somic-agent-turns", SESSION_ID);
  await mkdir(projectRoot, { recursive: true });
  await mkdir(contextRoot, { recursive: true, mode: 0o700 });
  const policy: AgentFilesystemPolicy = {
    version: AGENT_FILESYSTEM_POLICY_VERSION,
    kind: AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
    projectRoot,
    contextRoot,
    temporaryRoot,
    runtimeReadExecuteRoots: [],
    authReadRoots: [],
  };
  return { root, projectRoot, contextRoot, temporaryRoot, policy, hostAuthRoot: join(root, "auth") };
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** Every file below `root`, so a test can prove no credential landed there. */
async function filesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

async function expectNoCredentialUnder(root: string, secrets: readonly string[]): Promise<void> {
  for (const file of await filesUnder(root)) {
    const text = await readFile(file, "utf8");
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(file.endsWith("auth.json")).toBe(false);
  }
}

function claudeSelection(): ProviderAuthSelectionRow {
  return {
    id: "50000000-0000-4000-8000-000000000005",
    agent_session_id: SESSION_ID,
    message_id: "60000000-0000-4000-8000-000000000006",
    provider: "claude",
    auth_source: "user_subscription",
    selection_reason: null,
    actor_user_id_snapshot: "20000000-0000-4000-8000-000000000002",
    account_id_snapshot: ACCOUNT_ID,
    account_label_snapshot: "Personal Claude",
    auth_epoch_snapshot: AUTH_EPOCH,
    funding_source: "personal_subscription",
    created_at: "2026-10-22T12:00:00Z",
  };
}

describe("personal Claude follow-up turn", () => {
  test("keeps the transcript in the chat's state while the token is removed after each turn", async () => {
    const chat = await chatRoots();
    const selected = claudeSelection();
    const runtime = createProviderAuthRuntime({
      selectionResolver: {
        resolve: async () => ({ selection: selected, resetProviderContinuity: false }),
        isPersonalSelectionStillEligible: async () => true,
      } as never,
      codexLock: {
        acquire: async () => {
          throw new Error("Claude turns must not acquire the Codex account lock");
        },
      },
      runtimeStore: {
        prepareCustomProxyCredential: async () => {
          throw new Error("not a custom proxy turn");
        },
        prepareMaterializationCredential: async ({ generation }) => ({
          selectionId: selected.id,
          accountId: ACCOUNT_ID,
          actorUserId: selected.actor_user_id_snapshot,
          provider: "claude" as const,
          authEpoch: AUTH_EPOCH,
          credentialVersion: "1",
          materializationGeneration: generation,
          credential: { bundle_version: 1 as const, provider: "claude" as const, setup_token: SETUP_TOKEN },
        }),
        persistCodexRefresh: async () => {
          throw new Error("Claude must not persist a Codex refresh");
        },
        releaseMaterialization: async () => undefined,
        recordFailure: async () => false,
        recordSuccess: async () => undefined,
      },
      materializer: createProviderCredentialMaterializer({ hostAuthRoot: chat.hostAuthRoot }),
    });
    const transcriptName = join("projects", "-workspace", "claude-session-1.jsonl");

    for (const turn of [1, 2]) {
      const active = await runtime.materialize({
        selection: selected,
        model: "claude-sonnet-5",
        taskId: "70000000-0000-4000-8000-000000000007",
        sessionId: SESSION_ID,
        runtimeKind: "host",
        cwd: chat.projectRoot,
        filesystemPolicy: chat.policy,
        sandbox: null,
        warmLeaseOwned: false,
        abortController: new AbortController(),
      });
      const providerAuth = active.providerAuth as Extract<ProviderAuthInput, { source: "user_subscription" }>;
      const configDir = providerAuth.providerEnv.CLAUDE_CONFIG_DIR as string;
      const tokenFile = providerAuth.providerEnv.SOMIC_CLAUDE_CODE_OAUTH_TOKEN_FILE as string;
      // The CLI writes its transcript where the chat's Studio-funded turns keep theirs.
      expect(configDir).toBe(join(chat.contextRoot, ".claude"));
      expect(await readFile(tokenFile, "utf8")).toBe(SETUP_TOKEN);
      if (turn === 1) {
        await mkdir(join(configDir, "projects", "-workspace"), { recursive: true });
        await writeFile(join(configDir, transcriptName), '{"turn":1}\n');
      } else {
        // Turn 2 resumes the transcript turn 1 wrote.
        expect(await readFile(join(configDir, transcriptName), "utf8")).toBe('{"turn":1}\n');
      }

      expect(await runtime.finalize(active, { successful: true })).toEqual({});
      expect(await exists(tokenFile)).toBe(false);
      // The release takes the login's turn home; the session root is the chat's and stays.
      expect(await exists(join(chat.temporaryRoot, "provider-state"))).toBe(false);
      await expectNoCredentialUnder(chat.temporaryRoot, [SETUP_TOKEN]);
      expect(await exists(join(configDir, transcriptName))).toBe(true);
      await expectNoCredentialUnder(chat.contextRoot, [SETUP_TOKEN]);
    }
  });
});

/**
 * Stands in for the Codex CLI's session store: a new thread writes
 * `$CODEX_HOME/sessions/rollout-<id>.jsonl`; `exec resume <id>` fails exactly as
 * Codex does when that file is missing. Measured on codex 0.160 (the pinned CLI) and 0.163: a fresh
 * `CODEX_HOME` whose `sessions/` links to the earlier one resumes the thread.
 */
const FAKE_CODEX = `#!/bin/sh
[ -f "$CODEX_HOME/auth.json" ] || { echo "Not logged in" >&2; exit 1; }
resume=""
for arg in "$@"; do [ "$arg" = resume ] && resume=1; done
if [ -n "$resume" ]; then
  eval "id=\\\${$(($# - 1))}"
  rollout="$CODEX_HOME/sessions/rollout-$id.jsonl"
  [ -f "$rollout" ] || { echo "Error: thread/resume: thread/resume failed: no rollout found for thread id $id" >&2; exit 1; }
else
  id=thread-personal
  mkdir -p "$CODEX_HOME/sessions"
  rollout="$CODEX_HOME/sessions/rollout-$id.jsonl"
fi
echo turn >> "$rollout"
turns=$(wc -l < "$rollout" | tr -d ' ')
printf '{"type":"thread.started","thread_id":"%s"}\\n' "$id"
printf '{"type":"item.completed","item":{"id":"m","type":"agent_message","text":"turn %s"}}\\n' "$turns"
printf '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}\\n'
`;

async function writeFakeCodex(root: string): Promise<string> {
  const path = join(root, "bin", "codex");
  await mkdir(join(root, "bin"), { recursive: true });
  await writeFile(path, FAKE_CODEX);
  await chmod(path, 0o755);
  return path;
}

function codexMarker(generation: string) {
  return {
    version: 1 as const,
    generation,
    selectionId: "50000000-0000-4000-8000-000000000005",
    accountId: ACCOUNT_ID,
    authEpoch: AUTH_EPOCH,
    provider: "codex" as const,
    runtimeKind: "host" as const,
  };
}

describe("personal Codex follow-up turn", () => {
  test("host: turn 2 resumes the thread after turn 1's credential home was released", async () => {
    const chat = await chatRoots();
    const fakeCodex = await writeFakeCodex(chat.root);
    const materializer = createProviderCredentialMaterializer({ hostAuthRoot: chat.hostAuthRoot });
    const provider = new CodexProvider({
      codexCommand: fakeCodex,
      codexOptions: { env: { PATH: process.env.PATH ?? "" } },
    });
    const generations = ["50000000-0000-4000-8000-0000000000a1", "50000000-0000-4000-8000-0000000000a2"];
    let threadId: string | null = null;

    for (const [index, generation] of generations.entries()) {
      const lease = await materializer.materialize({
        provider: "codex",
        scopeId: SESSION_ID,
        runtimeKind: "host",
        cwd: chat.projectRoot,
        filesystemPolicy: chat.policy,
        sandbox: null,
        credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
        marker: codexMarker(generation),
      });
      const events: NormalizedEvent[] = [];
      for await (const event of provider.run({
        cwd: chat.projectRoot,
        chatContextRoot: chat.contextRoot,
        providerSessionId: threadId,
        prompt: "continue",
        abortSignal: new AbortController().signal,
        providerAuth: lease.adapterInput,
      }).events) {
        events.push(event);
      }
      await lease.release();

      expect(events.filter((event) => event.type === "session.error")).toEqual([]);
      expect(events).toContainEqual(
        expect.objectContaining({ type: "session.started", providerSessionId: "thread-personal" }),
      );
      // The same rollout grew by one turn: a resume, not a fresh thread.
      expect(events).toContainEqual(expect.objectContaining({ type: "message", text: `turn ${index + 1}` }));
      threadId = "thread-personal";
      expect(await exists(lease.authHome)).toBe(false);
      expect(await exists(join(chat.temporaryRoot, "provider-state"))).toBe(false);
      await expectNoCredentialUnder(chat.temporaryRoot, [
        AUTH_JSON.tokens.access_token,
        AUTH_JSON.tokens.refresh_token,
      ]);
      await expectNoCredentialUnder(chat.contextRoot, [AUTH_JSON.tokens.access_token, AUTH_JSON.tokens.refresh_token]);
    }
    expect(await readFile(join(chat.contextRoot, ".codex", "sessions", "rollout-thread-personal.jsonl"), "utf8")).toBe(
      "turn\nturn\n",
    );
  });

  /**
   * Codex loads Studio's specialists as `$CODEX_HOME/agents/*.toml` roles (#3888).
   * A personal turn swaps CODEX_HOME for a per-turn login home, so that home must
   * reach the chat's roles exactly as it reaches the chat's sessions.
   */
  test("host: the per-turn Codex home carries the chat's agent roles, and release keeps them", async () => {
    const chat = await chatRoots();
    const role = 'name = "designer"\ndescription = "d"\ndeveloper_instructions = "i"\n';
    await mkdir(join(chat.contextRoot, ".codex", "agents"), { recursive: true });
    await writeFile(join(chat.contextRoot, ".codex", "agents", "designer.toml"), role);
    const lease = await createProviderCredentialMaterializer({ hostAuthRoot: chat.hostAuthRoot }).materialize({
      provider: "codex",
      scopeId: SESSION_ID,
      runtimeKind: "host",
      cwd: chat.projectRoot,
      filesystemPolicy: chat.policy,
      sandbox: null,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: codexMarker("50000000-0000-4000-8000-0000000000a4"),
    });
    try {
      const codexHome = lease.adapterInput.providerEnv.CODEX_HOME ?? "";
      expect(codexHome).not.toBe(join(chat.contextRoot, ".codex"));
      expect(await readFile(join(codexHome, "agents", "designer.toml"), "utf8")).toBe(role);
    } finally {
      await lease.release();
    }
    expect(await readFile(join(chat.contextRoot, ".codex", "agents", "designer.toml"), "utf8")).toBe(role);
  });

  /**
   * The agents link is optional turn setup: a chat whose `.codex/agents` is not a
   * directory (Codex refuses to start when `$CODEX_HOME/agents` is a file) loses
   * its specialist roster for the turn, never its login or the turn itself.
   */
  test("host: a chat agents path that is not a directory skips the roster link and still materializes", async () => {
    const chat = await chatRoots();
    await mkdir(join(chat.contextRoot, ".codex"), { recursive: true });
    await writeFile(join(chat.contextRoot, ".codex", "agents"), "not a directory");
    const lease = await createProviderCredentialMaterializer({ hostAuthRoot: chat.hostAuthRoot }).materialize({
      provider: "codex",
      scopeId: SESSION_ID,
      runtimeKind: "host",
      cwd: chat.projectRoot,
      filesystemPolicy: chat.policy,
      sandbox: null,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: codexMarker("50000000-0000-4000-8000-0000000000a5"),
    });
    try {
      const codexHome = lease.adapterInput.providerEnv.CODEX_HOME ?? "";
      expect(await exists(join(codexHome, "auth.json"))).toBe(true);
      expect(await exists(join(codexHome, "sessions"))).toBe(true);
      expect(await exists(join(codexHome, "agents"))).toBe(false);
    } finally {
      await lease.release();
    }
    expect(await readFile(join(chat.contextRoot, ".codex", "agents"), "utf8")).toBe("not a directory");
  });

  test("host: a chat without generated roles still links agents, so roles written later load", async () => {
    const chat = await chatRoots();
    const lease = await createProviderCredentialMaterializer({ hostAuthRoot: chat.hostAuthRoot }).materialize({
      provider: "codex",
      scopeId: SESSION_ID,
      runtimeKind: "host",
      cwd: chat.projectRoot,
      filesystemPolicy: chat.policy,
      sandbox: null,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: codexMarker("50000000-0000-4000-8000-0000000000a6"),
    });
    try {
      const codexHome = lease.adapterInput.providerEnv.CODEX_HOME ?? "";
      const role = 'name = "designer"\ndescription = "d"\ndeveloper_instructions = "i"\n';
      await mkdir(join(chat.contextRoot, ".codex", "agents"), { recursive: true });
      await writeFile(join(chat.contextRoot, ".codex", "agents", "designer.toml"), role);
      expect(await readFile(join(codexHome, "agents", "designer.toml"), "utf8")).toBe(role);
    } finally {
      await lease.release();
    }
  });

  test("sandbox: the launch line links the chat's agent roles into the per-turn Codex home", async () => {
    const chat = await chatRoots();
    const role = 'name = "designer"\ndescription = "d"\ndeveloper_instructions = "i"\n';
    await mkdir(join(chat.contextRoot, ".codex", "agents"), { recursive: true });
    await writeFile(join(chat.contextRoot, ".codex", "agents", "designer.toml"), role);
    const chatCodexHome = relative(chat.projectRoot, join(chat.contextRoot, ".codex"));
    const personalHome = join(chat.temporaryRoot, "provider-state", "codex");
    await mkdir(personalHome, { recursive: true, mode: 0o700 });
    const child = Bun.spawn(
      ["sh", "-c", `${personalCodexHomeLinksCommand(chatCodexHome)}\ncat "$CODEX_HOME/agents/designer.toml"`],
      { cwd: chat.projectRoot, env: { PATH: process.env.PATH ?? "", CODEX_HOME: personalHome }, stderr: "pipe" },
    );
    expect(await new Response(child.stdout).text()).toBe(role);
    expect(await child.exited).toBe(0);
  });

  test("host: a thread that is really gone still reads as stale, so the worker self-heals once", async () => {
    const chat = await chatRoots();
    const fakeCodex = await writeFakeCodex(chat.root);
    const lease = await createProviderCredentialMaterializer({ hostAuthRoot: chat.hostAuthRoot }).materialize({
      provider: "codex",
      scopeId: SESSION_ID,
      runtimeKind: "host",
      cwd: chat.projectRoot,
      filesystemPolicy: chat.policy,
      sandbox: null,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: codexMarker("50000000-0000-4000-8000-0000000000a3"),
    });
    let failure: unknown = null;
    try {
      for await (const _event of new CodexProvider({
        codexCommand: fakeCodex,
        codexOptions: { env: { PATH: process.env.PATH ?? "" } },
      }).run({
        cwd: chat.projectRoot,
        chatContextRoot: chat.contextRoot,
        providerSessionId: "thread-gone",
        prompt: "continue",
        abortSignal: new AbortController().signal,
        providerAuth: lease.adapterInput,
      }).events) {
        void _event;
      }
    } catch (error) {
      failure = error;
    } finally {
      await lease.release();
    }

    expect(isStaleSessionError(failure, "codex")).toBe(true);
    expect((failure as Error).message).not.toContain("thread-gone");
  });

  test("sandbox: the launch line links sessions as the chat, so a released home still resumes", async () => {
    const chat = await chatRoots();
    const fakeCodex = await writeFakeCodex(chat.root);
    // Remote launches name the chat's Codex home relative to the launch cwd.
    const chatCodexHome = relative(chat.projectRoot, join(chat.contextRoot, ".codex"));
    const outputs: string[] = [];

    for (const turn of [1, 2]) {
      const personalHome = join(chat.temporaryRoot, "provider-state", "codex");
      await mkdir(personalHome, { recursive: true, mode: 0o700 });
      await writeFile(join(personalHome, "auth.json"), JSON.stringify(AUTH_JSON), { mode: 0o600 });
      const resume = turn === 2 ? "resume thread-personal " : "";
      const child = Bun.spawn(
        ["sh", "-c", `${personalCodexHomeLinksCommand(chatCodexHome)}\nexec ${fakeCodex} exec ${resume}continue`],
        { cwd: chat.projectRoot, env: { PATH: process.env.PATH ?? "", CODEX_HOME: personalHome }, stderr: "pipe" },
      );
      outputs.push(await new Response(child.stdout).text());
      expect(await child.exited).toBe(0);
      // Release: `rm -rf` of the turn's provider state removes the link, never its target.
      await rm(join(chat.temporaryRoot, "provider-state"), { recursive: true, force: true });
    }

    expect(outputs[1]).toContain('"text":"turn 2"');
    expect(await readFile(join(chat.contextRoot, ".codex", "sessions", "rollout-thread-personal.jsonl"), "utf8")).toBe(
      "turn\nturn\n",
    );
    await expectNoCredentialUnder(chat.contextRoot, [AUTH_JSON.tokens.access_token, AUTH_JSON.tokens.refresh_token]);
  });
});

describe("personal transcript scrub", () => {
  test("host: strips the login from the chat's transcripts, never follows a link, and leaves clean files alone", async () => {
    const chat = await chatRoots();
    const outside = join(chat.root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "elsewhere.jsonl"), `${SETUP_TOKEN}\n`);
    const lease = await createProviderCredentialMaterializer({ hostAuthRoot: chat.hostAuthRoot }).materialize({
      provider: "claude",
      scopeId: SESSION_ID,
      runtimeKind: "host",
      cwd: chat.projectRoot,
      filesystemPolicy: chat.policy,
      sandbox: null,
      credential: { bundle_version: 1, provider: "claude", setup_token: SETUP_TOKEN },
      marker: { ...codexMarker("50000000-0000-4000-8000-0000000000b1"), provider: "claude" },
    });
    const configDir = join(chat.contextRoot, ".claude");
    const sessionDir = join(configDir, "projects", "-workspace");
    await mkdir(sessionDir, { recursive: true });
    // What the CLI records when the agent prints its environment, plain and encoded.
    const printed = `{"tool_result":"CLAUDE_CODE_OAUTH_TOKEN=${SETUP_TOKEN} b64=${Buffer.from(SETUP_TOKEN).toString("base64")}"}\n`;
    await writeFile(join(sessionDir, "session-1.jsonl"), printed);
    await writeFile(join(sessionDir, "clean.jsonl"), '{"turn":1}\n');
    await symlink(outside, join(configDir, "projects", "planted"));

    await lease.scrubProviderTranscripts();
    await lease.release();

    const scrubbed = await readFile(join(sessionDir, "session-1.jsonl"), "utf8");
    expect(scrubbed).toBe('{"tool_result":"CLAUDE_CODE_OAUTH_TOKEN=[redacted] b64=[redacted]"}\n');
    expect(await readFile(join(sessionDir, "clean.jsonl"), "utf8")).toBe('{"turn":1}\n');
    // The link was not followed: what it points at is not the chat's to rewrite.
    expect(await readFile(join(outside, "elsewhere.jsonl"), "utf8")).toBe(`${SETUP_TOKEN}\n`);
    expect(await exists(lease.authHome)).toBe(false);
  });

  test("host: every field of a printed Codex login, id token included, is gone in every encoding", async () => {
    const chat = await chatRoots();
    const lease = await createProviderCredentialMaterializer({ hostAuthRoot: chat.hostAuthRoot }).materialize({
      provider: "codex",
      scopeId: SESSION_ID,
      runtimeKind: "host",
      cwd: chat.projectRoot,
      filesystemPolicy: chat.policy,
      sandbox: null,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: codexMarker("50000000-0000-4000-8000-0000000000b4"),
    });
    const codexHome = lease.adapterInput.providerEnv.CODEX_HOME as string;
    const tokens = Object.values(AUTH_JSON.tokens);
    const printed = tokens.flatMap((value) => [value, Buffer.from(value).toString("base64")]).join("\n");
    await writeFile(join(codexHome, "sessions", "rollout-thread.jsonl"), `${printed}\n`);

    await lease.scrubProviderTranscripts();
    await lease.release();

    const rollout = await readFile(join(chat.contextRoot, ".codex", "sessions", "rollout-thread.jsonl"), "utf8");
    for (const value of tokens) {
      expect(rollout).not.toContain(value);
      expect(rollout).not.toContain(Buffer.from(value).toString("base64"));
    }
  });

  test("host: a Codex login the agent printed is gone from the chat's sessions", async () => {
    const chat = await chatRoots();
    const lease = await createProviderCredentialMaterializer({ hostAuthRoot: chat.hostAuthRoot }).materialize({
      provider: "codex",
      scopeId: SESSION_ID,
      runtimeKind: "host",
      cwd: chat.projectRoot,
      filesystemPolicy: chat.policy,
      sandbox: null,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: codexMarker("50000000-0000-4000-8000-0000000000b2"),
    });
    const codexHome = lease.adapterInput.providerEnv.CODEX_HOME as string;
    // Written through the per-turn home's link, as the CLI does.
    await writeFile(join(codexHome, "sessions", "rollout-thread.jsonl"), await readFile(join(codexHome, "auth.json")));

    await lease.scrubProviderTranscripts();
    await lease.release();

    const rollout = await readFile(join(chat.contextRoot, ".codex", "sessions", "rollout-thread.jsonl"), "utf8");
    expect(rollout).toContain("[redacted]");
    await expectNoCredentialUnder(chat.contextRoot, [AUTH_JSON.tokens.access_token, AUTH_JSON.tokens.refresh_token]);
  });

  /** A runtime that runs the chat's commands on this machine, as the remote chat lane would. */
  function remoteChatSandbox(
    chat: Awaited<ReturnType<typeof chatRoots>>,
    options: { scrubLaunchFails?: boolean; cleanupHangs?: boolean; resendScrub?: boolean } = {},
  ) {
    const commands: Array<{ cmd: string; args: string[]; options: unknown }> = [];
    const privateWrites: string[] = [];
    const sandbox = {
      name: "vercel-personal-scrub",
      workspaceRoot: chat.root,
      isPersistent: true,
      allowProviderEgress: async () => null,
      writePrivateAuthFile: async () => undefined,
      writePrivateFile: async (path: string, content: Buffer) => {
        privateWrites.push(path);
        await writeFile(path, content, { mode: 0o600, flag: "wx" });
      },
      mkdir: async (path: string) => void (await mkdir(path, { recursive: true })),
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      runCommandDetached: async () => {
        throw new Error("the scrub reuses the chat's prepared lane");
      },
      runPreparedChatCommandDetached: async (cmd: string, args: string[], commandOptions: unknown) => {
        commands.push({ cmd, args, options: commandOptions });
        if (cmd === "bun" && options.scrubLaunchFails) throw new Error("synthetic launch failure");
        // A stalled runtime API: the launch never answers.
        if (cmd === "rm" && options.cleanupHangs) return new Promise<never>(() => undefined);
        // The same command the chat runs, executed here (Bun stands in for the runtime's `bun`).
        const spawn = () =>
          Bun.spawn(cmd === "bun" ? [process.execPath, ...args] : [cmd, ...args], {
            stdout: "ignore",
            stderr: "ignore",
          });
        // The Vercel SDK re-sends a launch whose answer it lost: the first run happened, only the second reports.
        if (cmd === "bun" && options.resendScrub) await spawn().exited;
        const child = spawn();
        return {
          cmdId: cmd,
          async *logs() {},
          wait: async () => ({ exitCode: await child.exited }),
          kill: async () => undefined,
        };
      },
    } as never as SandboxHandle;
    return { sandbox, commands, privateWrites };
  }

  async function remoteClaudeLease(
    chat: Awaited<ReturnType<typeof chatRoots>>,
    sandbox: SandboxHandle,
    operationTimeoutMs?: number,
  ) {
    return createProviderCredentialMaterializer(operationTimeoutMs ? { operationTimeoutMs } : {}).materialize({
      provider: "claude",
      scopeId: SESSION_ID,
      runtimeKind: "digitalocean",
      cwd: chat.projectRoot,
      filesystemPolicy: chat.policy,
      sandbox,
      credential: { bundle_version: 1, provider: "claude", setup_token: SETUP_TOKEN },
      marker: {
        ...codexMarker("50000000-0000-4000-8000-0000000000b3"),
        provider: "claude",
        runtimeKind: "digitalocean",
      },
    });
  }

  test("remote: the chat scrubs its own state with bun from a private forms file, never argv", async () => {
    const chat = await chatRoots();
    const configDir = join(chat.contextRoot, ".claude");
    await mkdir(join(configDir, "projects"), { recursive: true });
    await writeFile(join(configDir, "projects", "session.jsonl"), `env: ${SETUP_TOKEN}\n`);
    const remote = remoteChatSandbox(chat);
    const lease = await remoteClaudeLease(chat, remote.sandbox);

    await lease.scrubProviderTranscripts();

    // Bun is the runtime every chat lane script uses (as `codex/rollout-context.ts` does).
    const scrub = remote.commands.find((command) => command.cmd === "bun");
    // A DigitalOcean runner refuses a policy-bearing command anywhere but the policy's working root, and
    // refuses one whose auth roots are not exactly the session's live logins: the provider launch's policy.
    const launchPolicy = { ...chat.policy, authReadRoots: [lease.authHome] };
    expect(scrub?.options).toMatchObject({ cwd: chat.projectRoot, filesystemPolicy: launchPolicy });
    const cleanup = remote.commands.find((command) => command.cmd === "rm");
    expect(cleanup?.options).toMatchObject({ cwd: chat.projectRoot, filesystemPolicy: launchPolicy });
    expect(remote.commands.map((command) => command.args.join(" ")).join("\n")).not.toContain(SETUP_TOKEN);
    expect(remote.privateWrites).toHaveLength(1);
    expect(remote.privateWrites[0]?.startsWith(`${chat.temporaryRoot}/`)).toBe(true);
    expect(await exists(remote.privateWrites[0] as string)).toBe(false);
    expect(await readFile(join(configDir, "projects", "session.jsonl"), "utf8")).toBe("env: [redacted]\n");
  });

  test(`${RUNTIME_PROVIDER_CLOUD_RUNNER}: the runner admits the scrub and its cleanup under the mid-turn command authority`, async () => {
    // The runner's own view of this chat: its workspace root, and the authority it re-reads for every
    // command while the login is live (one materialization generation for this session).
    const workspaceRoot = "/workspace";
    const taskId = "60000000-0000-4000-8000-000000000006";
    const contextSlug = "chat-a";
    const generation = "50000000-0000-4000-8000-0000000000c7";
    const projectRoot = `${workspaceRoot}/artifacts/projects/${PROJECT_ID}`;
    const policy: AgentFilesystemPolicy = {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
      projectRoot,
      contextRoot: `${workspaceRoot}/artifacts/.somic-chat-contexts/${PROJECT_ID}/${contextSlug}`,
      temporaryRoot: runnerFilesystemTemporaryRoot(workspaceRoot, SESSION_ID),
      runtimeReadExecuteRoots: [],
      authReadRoots: [],
    };
    const authority = {
      projectId: PROJECT_ID,
      taskId,
      workspaceModelEnabled: true,
      sessionId: SESSION_ID,
      contextSlug,
      authMaterializationGenerations: [generation],
    };
    const admit = (options: unknown) => {
      const command = options as { cwd: string; filesystemPolicy: unknown };
      return parseRunnerFilesystemPolicy(command.filesystemPolicy, command.cwd, workspaceRoot, authority);
    };
    const launched: Array<{ cmd: string; options: unknown }> = [];
    const sandbox = {
      name: `${RUNTIME_PROVIDER_CLOUD_RUNNER}-personal-scrub`,
      workspaceRoot,
      isPersistent: true,
      allowProviderEgress: async () => null,
      writePrivateAuthFile: async () => undefined,
      writePrivateFile: async () => undefined,
      mkdir: async () => undefined,
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      // The runner daemon parses the policy of every detached command before it starts it.
      runCommandDetached: async (cmd: string, _args: string[], options: unknown) => {
        admit(options);
        launched.push({ cmd, options });
        return { cmdId: cmd, async *logs() {}, wait: async () => ({ exitCode: 0 }), kill: async () => undefined };
      },
    } as never as SandboxHandle;
    const lease = await createProviderCredentialMaterializer().materialize({
      provider: "claude",
      scopeId: SESSION_ID,
      runtimeKind: RUNTIME_PROVIDER_CLOUD_RUNNER,
      cwd: projectRoot,
      filesystemPolicy: policy,
      sandbox,
      credential: { bundle_version: 1, provider: "claude", setup_token: SETUP_TOKEN },
      marker: { ...codexMarker(generation), provider: "claude", runtimeKind: RUNTIME_PROVIDER_CLOUD_RUNNER },
    });

    // The provider launch's policy (`agent-worker.ts`: the base policy plus this login's home) passes.
    const launchPolicy = withAgentFilesystemAuthReadRoots(policy, [lease.authReadRoot ?? lease.authHome]);
    expect(admit({ cwd: projectRoot, filesystemPolicy: launchPolicy })).toEqual(launchPolicy);
    // The base policy alone is what the runner refused live: no auth root for a live login.
    expect(() => admit({ cwd: projectRoot, filesystemPolicy: policy })).toThrow("runner filesystem policy is invalid");

    await lease.scrubProviderTranscripts();

    expect(launched.map((command) => command.cmd)).toEqual(["bun", "rm"]);
    for (const command of launched) {
      expect(command.options).toMatchObject({ cwd: projectRoot, filesystemPolicy: launchPolicy });
    }
  });

  test("remote: a scrub launch the runtime API re-sends still succeeds, and the forms file is still removed", async () => {
    const chat = await chatRoots();
    const configDir = join(chat.contextRoot, ".claude");
    await mkdir(join(configDir, "projects"), { recursive: true });
    await writeFile(join(configDir, "projects", "session.jsonl"), `env: ${SETUP_TOKEN}\n`);
    const remote = remoteChatSandbox(chat, { resendScrub: true });
    const lease = await remoteClaudeLease(chat, remote.sandbox);

    await lease.scrubProviderTranscripts();

    expect(await readFile(join(configDir, "projects", "session.jsonl"), "utf8")).toBe("env: [redacted]\n");
    expect(remote.privateWrites).toHaveLength(1);
    expect(await exists(remote.privateWrites[0] as string)).toBe(false);
  });

  test("remote: a scrub that never starts still removes its forms file and fails closed", async () => {
    const chat = await chatRoots();
    const remote = remoteChatSandbox(chat, { scrubLaunchFails: true });
    const lease = await remoteClaudeLease(chat, remote.sandbox);

    await expect(lease.scrubProviderTranscripts()).rejects.toThrow("synthetic launch failure");

    expect(remote.privateWrites).toHaveLength(1);
    expect(await exists(remote.privateWrites[0] as string)).toBe(false);
    expect(remote.commands.map((command) => command.cmd)).toEqual(["bun", "rm"]);
  });

  /**
   * A runner (cloud runner, DigitalOcean) runs a trusted command as the chat's app user, which may
   * empty a session root but not unlink it: the turns directory above it belongs to the daemon
   * (0o710). Live: `rm: cannot remove '<session root>': Permission denied`, and every personal
   * turn retired its VM. The fake runs the trusted `rm` for real under that same parent mode.
   */
  test.each([
    RUNTIME_PROVIDER_CLOUD_RUNNER,
    "digitalocean",
  ] as const)("%s: the release removes the provider state and output, and leaves the session root it cannot unlink", async (runtimeKind) => {
    const chat = await chatRoots();
    const turnsRoot = join(chat.temporaryRoot, "..");
    const staleCopy = join(chat.temporaryRoot, "provider-state", "claude.stale-90000000-0000-4000-8000-000000000009");
    await mkdir(staleCopy, { recursive: true });
    await writeFile(join(staleCopy, ".claude.json"), "stale");
    await writeFile(join(chat.temporaryRoot, "agent-scratch.txt"), "keep me");
    const asRoot = process.getuid?.() === 0;
    const removals: string[][] = [];
    const sandbox = {
      name: `${runtimeKind}-personal-release`,
      workspaceRoot: chat.root,
      isPersistent: true,
      allowProviderEgress: async () => null,
      writePrivateAuthFile: async () => undefined,
      writePrivateFile: async () => undefined,
      mkdir: async (path: string) => void (await mkdir(path, { recursive: true })),
      runCommand: async (cmd: string, args: string[]) => {
        if (cmd !== "rm") return { exitCode: 0, stdout: "", stderr: "" };
        removals.push(args);
        // Root ignores the parent's mode; the runner's app user does not.
        if (asRoot && args.includes(chat.temporaryRoot)) {
          return { exitCode: 1, stdout: "", stderr: `rm: cannot remove '${chat.temporaryRoot}': Permission denied` };
        }
        const child = Bun.spawn(["rm", ...args], { stdout: "pipe", stderr: "pipe" });
        const stderr = await new Response(child.stderr).text();
        return { exitCode: await child.exited, stdout: "", stderr };
      },
      runCommandDetached: async () => {
        throw new Error("not used");
      },
    } as never as SandboxHandle;
    const lease = await createProviderCredentialMaterializer().materialize({
      provider: "claude",
      scopeId: SESSION_ID,
      runtimeKind,
      cwd: chat.projectRoot,
      filesystemPolicy: chat.policy,
      sandbox,
      credential: { bundle_version: 1, provider: "claude", setup_token: SETUP_TOKEN },
      marker: { ...codexMarker("50000000-0000-4000-8000-0000000000d1"), provider: "claude", runtimeKind },
    });
    await writeFile(join(chat.temporaryRoot, "provider-state", "claude", ".claude.json"), "turn state");
    // The CLI printed the login, and the output's own best-effort cleanup failed.
    const output = join(chat.temporaryRoot, "provider-output", "50000000-0000-4000-8000-0000000000e2");
    await mkdir(output, { recursive: true });
    await writeFile(join(output, "stdout"), `{"env":"CLAUDE_CODE_OAUTH_TOKEN=${SETUP_TOKEN}"}\n`);

    await chmod(turnsRoot, 0o555);
    let released: unknown = null;
    try {
      await lease.release().catch((error: unknown) => {
        released = error;
      });
    } finally {
      await chmod(turnsRoot, 0o755);
    }

    expect(String((released as Error | null)?.message ?? "")).not.toContain("Remote provider state release failed");
    expect(released).toBeNull();
    expect(removals).toEqual([
      ["-rf", "--", join(chat.temporaryRoot, "provider-state"), join(chat.temporaryRoot, "provider-output")],
    ]);
    expect(await exists(join(chat.temporaryRoot, "provider-state"))).toBe(false);
    expect(await exists(join(chat.temporaryRoot, "provider-output"))).toBe(false);
    expect(await exists(chat.temporaryRoot)).toBe(true);
    expect(await readFile(join(chat.temporaryRoot, "agent-scratch.txt"), "utf8")).toBe("keep me");
    await expectNoCredentialUnder(chat.temporaryRoot, [SETUP_TOKEN]);
  });

  test("remote: a stalled runtime cannot hold the turn end in the forms cleanup", async () => {
    const chat = await chatRoots();
    const remote = remoteChatSandbox(chat, { scrubLaunchFails: true, cleanupHangs: true });
    const lease = await remoteClaudeLease(chat, remote.sandbox, 200);

    const startedAt = Date.now();
    await expect(lease.scrubProviderTranscripts()).rejects.toThrow("synthetic launch failure");
    // Bounded by the operation deadline, so the login is still released on time.
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });
});
