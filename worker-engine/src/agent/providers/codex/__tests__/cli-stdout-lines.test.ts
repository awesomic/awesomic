/**
 * A Codex CLI stdout line Studio cannot read — a `{` record cut short, or plain
 * text — never ends a turn the CLI otherwise finished, on either classic lane
 * (Vercel Sandbox and host), and only its count and size reach the operator log.
 * When the cut record was the turn's own terminal record, the turn is reported
 * as unconfirmed instead of complete.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DetachedCommand, SandboxHandle } from "../../../../sandbox/backend.ts";
import { providerOutputTestPolicy, withProviderOutputFiles } from "../../__tests__/provider-output-fixture.ts";
import type { NormalizedEvent } from "../../normalized-event.ts";
import type { ProviderRunOpts } from "../../provider.ts";
import {
  CODEX_INCOMPLETE_COMPLETION_MESSAGE,
  CodexProvider,
  setLocalDiagnosticLoggerForTest,
  setSandboxDiagnosticLoggerForTest,
} from "../adapter.ts";
import {
  type CodexCliUnreadStdoutReport,
  createCodexCliStdoutLines,
  setCodexUnreadStdoutLoggerForTest,
} from "../cli-stdout-lines.ts";

const SANDBOX_CWD = "/vercel/sandbox/artifacts/55555555-5555-4555-8555-555555555555";
const ORIGINAL_SPAWN = Bun.spawn;
let HOST_ROOT = "";
let savedProxyBase: string | undefined;
const reports: CodexCliUnreadStdoutReport[] = [];
/** Every failure diagnostic either lane wrote: operator logs and the durable run entry. */
const failureDiagnostics: unknown[] = [];

beforeAll(() => {
  savedProxyBase = process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = "https://studio.example.com";
  HOST_ROOT = mkdtempSync(join(tmpdir(), "codex-cli-stdout-lines-"));
  setCodexUnreadStdoutLoggerForTest((report) => reports.push(report));
  setSandboxDiagnosticLoggerForTest((entry) => failureDiagnostics.push(entry));
  setLocalDiagnosticLoggerForTest((entry) => failureDiagnostics.push(entry));
});
afterAll(() => {
  setCodexUnreadStdoutLoggerForTest(null);
  setSandboxDiagnosticLoggerForTest(null);
  setLocalDiagnosticLoggerForTest(null);
  if (savedProxyBase === undefined) delete process.env.SANDBOX_PROXY_PUBLIC_BASE_URL;
  else process.env.SANDBOX_PROXY_PUBLIC_BASE_URL = savedProxyBase;
  rmSync(HOST_ROOT, { recursive: true, force: true });
});
afterEach(() => {
  reports.length = 0;
  failureDiagnostics.length = 0;
  (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ORIGINAL_SPAWN;
});

/** A path and a token-shaped word that must never reach a log. */
const SECRET_PATH = "/home/user/secret-plan/notes.md";
const line = (record: unknown) => `${JSON.stringify(record)}\n`;
const STARTED = line({ type: "thread.started", thread_id: "codex-thread-1" });
const ANSWER = line({ type: "item.completed", item: { id: "m", type: "agent_message", text: "Done." } });
const COMPLETED = line({
  type: "turn.completed",
  usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 4 },
});
/** A `file_change` record cut mid-string, still `{`-prefixed. */
const CUT_RECORD = `{"type":"item.completed","item":{"id":"f","type":"file_change","changes":[{"path":"${SECRET_PATH}\n`;
/** Plain text on stdout, e.g. a CLI warning or the tail half of a cut record. */
const NOISE = `warning: could not read ${SECRET_PATH}\n`;
/** The terminal record itself, cut short: the turn's usage goes with it. */
const CUT_TERMINAL = `{"type":"turn.completed","note":"${SECRET_PATH}","usage":{"input_tokens":10,"output_tok\n`;
/** Plain text a failing CLI printed on stdout: the sandbox lane keeps it in its redacted failure diagnostics. */
const PLAIN_FAILURE = "error: plain cli failure text\n";
const FAILED = line({ type: "turn.failed", error: { message: "boom" } });

function exitingSandbox(stdout: string, exitCode: number): SandboxHandle {
  return withProviderOutputFiles<SandboxHandle>({
    name: "codex-stdout-lines",
    workspaceRoot: "/vercel/sandbox",
    isPersistent: true,
    async readFile() {
      return null;
    },
    async writeFile() {},
    async writeFiles() {},
    async removeFile() {},
    async exists() {
      return false;
    },
    async mkdir() {},
    async runCommand() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async runCommandDetached(): Promise<DetachedCommand> {
      return {
        cmdId: "cmd-codex-stdout-lines",
        async *logs() {
          yield { stream: "stdout" as const, data: stdout };
        },
        async wait() {
          return { exitCode };
        },
        async kill() {},
      };
    },
    async stop() {},
    async destroy() {},
    async extendTimeout() {},
    getActiveCpuUsageMs() {
      return null;
    },
  } as SandboxHandle);
}

function stubHostSpawn(stdout: string, exitCode: number): void {
  const stream = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (text) controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
  (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = (() => ({
    stdout: stream(stdout),
    stderr: stream(""),
    exited: Promise.resolve(exitCode),
    exitCode,
    kill() {},
  })) as unknown as typeof Bun.spawn;
}

const lanes: ReadonlyArray<{
  id: string;
  runtime: "sandbox" | "local";
  run(stdout: string, exitCode?: number): AsyncIterable<NormalizedEvent>;
}> = [
  {
    id: "Vercel Sandbox CLI",
    runtime: "sandbox",
    run: (stdout, exitCode = 0) =>
      new CodexProvider().run({
        cwd: SANDBOX_CWD,
        prompt: "go",
        providerSessionId: null,
        model: "gpt-5.5",
        abortSignal: new AbortController().signal,
        sandbox: exitingSandbox(stdout, exitCode),
        sandboxProxyToken: "sbx_token",
        filesystemPolicy: providerOutputTestPolicy(SANDBOX_CWD),
        onCliDiagnostic: (entry) => failureDiagnostics.push(entry),
      } satisfies ProviderRunOpts).events,
  },
  {
    id: "host CLI",
    runtime: "local",
    run: (stdout, exitCode = 0) => {
      stubHostSpawn(stdout, exitCode);
      return new CodexProvider({ codexCommand: "codex-test", codexOptions: { env: {} }, forceCli: true }).run({
        cwd: HOST_ROOT,
        prompt: "go",
        providerSessionId: null,
        model: "gpt-5.5",
        abortSignal: new AbortController().signal,
      }).events;
    },
  },
];

async function drain(events: AsyncIterable<NormalizedEvent>): Promise<{ events: NormalizedEvent[]; thrown: unknown }> {
  const seen: NormalizedEvent[] = [];
  try {
    for await (const event of events) seen.push(event);
    return { events: seen, thrown: undefined };
  } catch (error) {
    return { events: seen, thrown: error };
  }
}

describe("createCodexCliStdoutLines", () => {
  test("reads an event and counts what it cannot read, by kind and size", () => {
    const lines = createCodexCliStdoutLines();
    expect(lines.read('{"type":"turn.completed"}')).toEqual({ kind: "event", raw: { type: "turn.completed" } });
    expect(lines.unread()).toBeNull();

    expect(lines.read('{"type":"item.completed","item":{"te')).toEqual({ kind: "unparseable" });
    expect(lines.read("plain text é")).toEqual({ kind: "text" });

    expect(lines.unread()).toEqual({
      unparseable_lines: 1,
      unparseable_bytes: Buffer.byteLength('{"type":"item.completed","item":{"te'),
      non_json_lines: 1,
      // Bytes, not characters: `é` is two.
      non_json_bytes: Buffer.byteLength("plain text é"),
    });
  });

  test("never keeps the payload of a line it cannot read", () => {
    const lines = createCodexCliStdoutLines();
    lines.read(CUT_RECORD.trim());
    lines.read(NOISE.trim());
    expect(JSON.stringify(lines.unread())).not.toContain("secret");
  });
});

for (const lane of lanes) {
  describe(`codex ${lane.id} — a stdout line Studio cannot read`, () => {
    test("a cut `{` record mid-stream does not fail a turn that completes", async () => {
      const { events, thrown } = await drain(lane.run(STARTED + CUT_RECORD + ANSWER + COMPLETED));

      expect(thrown).toBeUndefined();
      const types = events.map((event) => event.type);
      expect(types).toContain("session.completed");
      expect(types).not.toContain("session.error");
      expect(events).toContainEqual(expect.objectContaining({ type: "message", text: "Done." }));
      expect(reports).toEqual([
        {
          core: "classic",
          runtime: lane.runtime,
          exit_code: 0,
          model: "gpt-5.5",
          codex_terminal_event: "completed",
          unparseable_lines: 1,
          unparseable_bytes: Buffer.byteLength(CUT_RECORD.trim()),
          non_json_lines: 0,
          non_json_bytes: 0,
        },
      ]);
    });

    test("a plain-text line on a clean exit is counted for the operator and never surfaced", async () => {
      const { events, thrown } = await drain(lane.run(STARTED + NOISE + ANSWER + COMPLETED));

      expect(thrown).toBeUndefined();
      expect(events.map((event) => event.type)).toContain("session.completed");
      expect(JSON.stringify(events)).not.toContain("secret");
      expect(reports).toEqual([
        expect.objectContaining({
          runtime: lane.runtime,
          exit_code: 0,
          unparseable_lines: 0,
          non_json_lines: 1,
          non_json_bytes: Buffer.byteLength(NOISE.trim()),
        }),
      ]);
      expect(JSON.stringify(reports)).not.toContain("secret");
    });

    test("a cut terminal record reports the turn as unconfirmed, never as complete", async () => {
      const { events, thrown } = await drain(lane.run(STARTED + ANSWER + CUT_TERMINAL));

      expect(thrown).toBeUndefined();
      expect(events.map((event) => event.type)).not.toContain("session.completed");
      expect(events.filter((event) => event.type === "session.error")).toEqual([
        expect.objectContaining({ message: CODEX_INCOMPLETE_COMPLETION_MESSAGE, recoverable: true }),
      ]);
      expect(reports).toEqual([
        expect.objectContaining({ runtime: lane.runtime, codex_terminal_event: null, unparseable_lines: 1 }),
      ]);
      expect(JSON.stringify(failureDiagnostics)).not.toContain("secret");
    });

    test("a cut record on a failed exit stays out of the failure diagnostics and the error", async () => {
      const { thrown } = await drain(lane.run(STARTED + CUT_RECORD + PLAIN_FAILURE, 1));

      expect(thrown).toBeInstanceOf(Error);
      expect(String(thrown)).not.toContain("secret");
      expect(JSON.stringify(failureDiagnostics)).not.toContain("secret");
      // Plain text stays where it was before: the sandbox lane's redacted failure
      // diagnostics. The host lane never kept stdout text.
      if (lane.runtime === "sandbox") expect(JSON.stringify(failureDiagnostics)).toContain("plain cli failure text");
      else expect(String(thrown)).not.toContain("plain cli failure text");
      expect(reports).toEqual([
        expect.objectContaining({ runtime: lane.runtime, exit_code: 1, unparseable_lines: 1, non_json_lines: 1 }),
      ]);
    });

    test("a failed terminal record on a clean exit reports only that failure", async () => {
      const { events, thrown } = await drain(lane.run(STARTED + FAILED));

      expect(thrown).toBeUndefined();
      expect(events.filter((event) => event.type === "session.error")).toEqual([
        expect.objectContaining({ message: "boom" }),
      ]);
    });

    test("a stream of events alone writes no operator line", async () => {
      const { events, thrown } = await drain(lane.run(STARTED + ANSWER + COMPLETED));

      expect(thrown).toBeUndefined();
      expect(events.map((event) => event.type)).toContain("session.completed");
      expect(reports).toEqual([]);
    });
  });
}

describe("codex host CLI — a Stop after the exit wait", () => {
  test("ends the stopped turn without an incomplete-completion error", async () => {
    const controller = new AbortController();
    // The unread-stdout report runs right after the exit wait and right before
    // the no-terminal fence, so a Stop pressed there lands exactly between the
    // two — and the report itself proves the turn reached the fence.
    setCodexUnreadStdoutLoggerForTest((report) => {
      reports.push(report);
      controller.abort();
    });
    stubHostSpawn(STARTED + NOISE + ANSWER, 0);
    try {
      const { events, thrown } = await drain(
        new CodexProvider({ codexCommand: "codex-test", codexOptions: { env: {} }, forceCli: true }).run({
          cwd: HOST_ROOT,
          prompt: "go",
          providerSessionId: null,
          model: "gpt-5.5",
          abortSignal: controller.signal,
        }).events,
      );

      expect(thrown).toBeUndefined();
      expect(reports).toEqual([expect.objectContaining({ runtime: "local", codex_terminal_event: null })]);
      expect(events.map((event) => event.type)).not.toContain("session.error");
    } finally {
      setCodexUnreadStdoutLoggerForTest((report) => reports.push(report));
    }
  });
});
