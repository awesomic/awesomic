/**
 * Every sandbox provider reads its turn from the CLI's own output files, so no
 * live-stream fault can take part of a reply away.
 *
 * Each case drives the REAL Claude, Codex and OpenCode adapter over a sandbox
 * whose live log stream for the provider command is lossy in one of the ways
 * production saw, while the CLI's files hold everything it wrote. The
 * assertions are the user-visible outcome — one assistant message, one
 * completion, no error. Cursor's equivalent lives in
 * cursor/__tests__/adapter-sandbox.test.ts with its own scripted runtime.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { DetachedCommand, SandboxHandle } from "../../../sandbox/backend.ts";
import { ClaudeProvider } from "../claude/adapter.ts";
import { CodexProvider } from "../codex/adapter.ts";
import type { NormalizedEvent } from "../normalized-event.ts";
import { OpenCodeProvider } from "../opencode/adapter.ts";
import type { ProviderRunOpts } from "../provider.ts";
import { providerOutputTestPolicy, withProviderOutputFiles } from "./provider-output-fixture.ts";

const PROXY_BASE = "https://studio.example.com";
const CWD = "/vercel/sandbox/artifacts/44444444-4444-4444-8444-444444444444";
const EXIT_AFTER_MS = 300;
const SANDBOX_PROXY_TOKENS = {
  browser: "sbx_browser",
  llmOpenai: "sbx_openai",
  llmAnthropic: "sbx_anthropic",
  llmCursor: "sbx_cursor",
  llmOpenrouter: "sbx_openrouter_llm",
  openrouterImage: "sbx_openrouter_image",
  templatesRag: "sbx_templates",
  videoStudio: "sbx_video_studio",
  appRuntime: "sbx_app",
};

let savedProxyBase: string | undefined;
beforeAll(() => {
  savedProxyBase = process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = PROXY_BASE;
});
afterAll(() => {
  if (savedProxyBase === undefined) delete process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  else process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = savedProxyBase;
});

const line = (record: unknown) => `${JSON.stringify(record)}\n`;

/** What the live log stream of the provider command delivers, per attachment. */
type LossyTransport = (attachment: number) => AsyncGenerator<{ stream: "stdout"; data: string }>;

function lossySandbox(transport: LossyTransport) {
  let attachments = 0;
  const base: SandboxHandle = {
    name: "lossy-sandbox",
    workspaceRoot: "/vercel/sandbox",
    isPersistent: true,
    async readFile() {
      return null;
    },
    async writeFile() {},
    async removeFile() {},
    async exists() {
      return false;
    },
    async mkdir() {},
    async runCommand() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async runCommandDetached(): Promise<DetachedCommand> {
      const exit = Bun.sleep(EXIT_AFTER_MS).then(() => ({ exitCode: 0 }));
      return {
        cmdId: "cmd-lossy",
        logs() {
          attachments += 1;
          return transport(attachments);
        },
        wait: () => exit,
        async kill() {},
      };
    },
    async stop() {},
    async destroy() {},
    async extendTimeout() {},
    getActiveCpuUsageMs() {
      return null;
    },
  };
  return base;
}

function runOpts(handle: SandboxHandle): ProviderRunOpts {
  return {
    cwd: CWD,
    prompt: "hi",
    providerSessionId: null,
    abortSignal: new AbortController().signal,
    sandbox: handle,
    sandboxProxyToken: "sbx_token",
    sandboxProxyTokens: SANDBOX_PROXY_TOKENS,
    filesystemPolicy: providerOutputTestPolicy(CWD),
  };
}

async function collect(events: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

interface AdapterCase {
  id: string;
  /** Records the transport delivers before it fails. */
  head: string;
  /** The reply's last record: what the lossy transport never delivers. */
  finalRecord: string;
  run(handle: SandboxHandle): AsyncIterable<NormalizedEvent>;
}

const ADAPTERS: readonly AdapterCase[] = [
  {
    id: "claude",
    head: line({ type: "system", subtype: "init", session_id: "sess-1" }),
    finalRecord:
      line({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } }) +
      line({ type: "result", subtype: "success" }),
    run: (handle) => new ClaudeProvider().run(runOpts(handle)).events,
  },
  {
    id: "codex",
    head: line({ type: "thread.started", thread_id: "thread-1" }),
    finalRecord:
      line({ type: "item.completed", item: { id: "a-1", type: "agent_message", text: "done" } }) +
      line({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }),
    run: (handle) => new CodexProvider().run(runOpts(handle)).events,
  },
  {
    id: "opencode",
    head: line({ type: "step_start", sessionID: "ses_1", part: { type: "step-start" } }),
    // OpenCode has no terminal record: a lost tail used to read as a shorter,
    // "successful" reply.
    finalRecord: line({ type: "text", sessionID: "ses_1", part: { type: "text", text: "done" } }),
    run: (handle) => new OpenCodeProvider({ command: "opencode", env: {} }).run(runOpts(handle)).events,
  },
];

function assistantTexts(events: readonly NormalizedEvent[]): string[] {
  return events.flatMap((event) => (event.type === "message" && event.role === "assistant" ? [event.text] : []));
}

function expectWholeReply(events: readonly NormalizedEvent[]): void {
  expect(events.filter((event) => event.type === "session.error")).toEqual([]);
  expect(assistantTexts(events)).toEqual(["done"]);
  expect(events.filter((event) => event.type === "session.completed")).toHaveLength(1);
}

const TRANSPORTS: ReadonlyArray<[string, (head: string) => LossyTransport]> = [
  [
    "the live stream drops mid-turn and every reconnect drops again",
    (head) =>
      async function* () {
        yield { stream: "stdout", data: head };
        throw new Error("sandbox log transport closed");
      },
  ],
  [
    "the live stream ends at exit before the reply's last lines arrive",
    (head) =>
      async function* () {
        yield { stream: "stdout", data: head };
      },
  ],
  [
    "every reconnect replays the log from its first byte and stops short again",
    (head) =>
      async function* () {
        yield { stream: "stdout", data: head };
        yield { stream: "stdout", data: head };
      },
  ],
];

describe("provider output — every sandbox adapter keeps the whole reply", () => {
  for (const adapter of ADAPTERS) {
    describe(adapter.id, () => {
      for (const [fault, transport] of TRANSPORTS) {
        test(fault, async () => {
          const sandbox = withProviderOutputFiles(lossySandbox(transport(adapter.head)), {
            cliWrites: [{ stream: "stdout", data: adapter.head + adapter.finalRecord }],
          });

          const events = await collect(adapter.run(sandbox));

          expectWholeReply(events);
        });
      }
    });
  }
});
