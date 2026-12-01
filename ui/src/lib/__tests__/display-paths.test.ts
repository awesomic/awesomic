import { describe, expect, it } from "bun:test";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { AgentNames, displayAgentName, displayPaths, nameTranscriptAgents } from "../display-paths";

const UUID = "3d72c41b-5c04-4b74-ae01-2f541cc4e24d";
const PROJECT = `/vercel/sandbox/artifacts/projects/${UUID}`;

describe("displayPaths: the project root", () => {
  it("reads the project root as ./ in commands and paths", () => {
    expect(displayPaths(`${PROJECT}/ui/src/a.tsx`)).toBe("./ui/src/a.tsx");
    expect(displayPaths(`cd ${PROJECT}/slides && bun run build`)).toBe("cd ./slides && bun run build");
    expect(displayPaths(`cd ${PROJECT} && ls`)).toBe("cd ./ && ls");
    expect(displayPaths(PROJECT)).toBe("./");
    expect(displayPaths(`ls ${PROJECT}/`)).toBe("ls ./");
  });

  it("reads legacy task roots and other machines' artifact roots the same way", () => {
    expect(
      displayPaths(
        `cp "/vercel/sandbox/artifacts/${UUID}/a.html" /app/worker-engine/artifacts/projects/${UUID}/b.html`,
      ),
    ).toBe('cp "./a.html" ./b.html');
    expect(displayPaths(`--out=${PROJECT}/dist`)).toBe("--out=./dist");
  });

  it("keeps a project path whole, however long", () => {
    const deep = `${PROJECT}/.awesomic/worktrees/bigchat-names/ui/src/components/chat/__tests__/AgentChatView.test.tsx`;
    expect(displayPaths(deep)).toBe(
      "./.awesomic/worktrees/bigchat-names/ui/src/components/chat/__tests__/AgentChatView.test.tsx",
    );
  });

  it("keeps a source position and a closing sentence dot outside the path", () => {
    expect(displayPaths(`Error at ${PROJECT}/src/app.ts:12:3.`)).toBe("Error at ./src/app.ts:12:3.");
    expect(displayPaths(`Saved ${PROJECT}/index.html.`)).toBe("Saved ./index.html.");
  });
});

describe("displayPaths: the sandbox's own folders", () => {
  it("names each platform folder plainly and drops its id", () => {
    expect(displayPaths(`/vercel/sandbox/artifacts/.somic-chat-contexts/${UUID}/chat-a/notes.md`)).toBe(
      "chat context/notes.md",
    );
    expect(displayPaths(`/vercel/sandbox/artifacts/.somic-chat-contexts-v2/${UUID}/x.md`)).toBe("chat context/x.md");
    expect(displayPaths(`/vercel/sandbox/artifacts/.somic-agent-turns/${UUID}/out.txt`)).toBe(
      "agent workspace/out.txt",
    );
    expect(displayPaths(`/vercel/sandbox/artifacts/.somic-agent-children/${UUID}/a.md`)).toBe(
      "sub-agent workspace/a.md",
    );
    expect(displayPaths(`/vercel/sandbox/artifacts/.somic-app-runtimes/${UUID}/log.txt`)).toBe("app runtime/log.txt");
    expect(displayPaths("/vercel/sandbox/.somic-cache/bun")).toBe("cache/bun");
    expect(displayPaths("/vercel/sandbox/.somic-cursor-cfg/session/tmp")).toBe("agent workspace/session/tmp");
    expect(displayPaths("ls /vercel/sandbox/artifacts/.somic-agent-turns")).toBe("ls agent workspace");
  });

  it("shortens a long platform path but keeps its file name", () => {
    const shown = displayPaths(
      `/vercel/sandbox/artifacts/.somic-agent-turns/${UUID}/.claude/projects/-vercel-sandbox-artifacts-projects-x/${UUID}/tool-results/b3hlwiwl4.txt`,
    );
    expect(shown).toBe("agent workspace/…/tool-results/b3hlwiwl4.txt");
  });

  it("reads any other runtime path as the sandbox or the system", () => {
    expect(displayPaths("/vercel/sandbox/artifacts/task-1/a.txt")).toBe("sandbox/artifacts/task-1/a.txt");
    expect(displayPaths(`ls /vercel/sandbox/artifacts/projects/${UUID}-backup`)).toBe(`ls sandbox/…/${UUID}-backup`);
    expect(displayPaths("/vercel/runtimes/node22/bin/node")).toBe("system/runtimes/node22/bin/node");
    expect(displayPaths("deploy to /vercel today")).toBe("deploy to /vercel today");
    expect(displayPaths("/vercel/sandbox")).toBe("sandbox");
  });

  it("never leaves /vercel/ in a traceback", () => {
    const traceback = [
      "Traceback (most recent call last):",
      `  File "/vercel/sandbox/artifacts/.somic-chat-contexts/${UUID}/ctx/run.py", line 3, in <module>`,
      `  File "${PROJECT}/tools/build.py", line 12, in main`,
      "PermissionError: [Errno 13] Permission denied: '/vercel/sandbox/.somic-provider-state/x'",
      `    at render (file://${PROJECT}/ui/src/a.tsx:12:3)`,
      `    at file:///vercel/sandbox/.somic-cache/node_modules/vite/dist/node/chunks/dep.js:88:10`,
    ].join("\n");
    const shown = displayPaths(traceback);
    expect(shown).not.toContain("/vercel/");
    expect(shown).toContain('File "./tools/build.py", line 12');
    expect(shown).toContain('File "chat context/run.py", line 3');
    expect(shown).toContain("at render (./ui/src/a.tsx:12:3)");
    expect(shown).toContain("at cache/node_modules/vite/dist/node/chunks/dep.js:88:10");
    expect(shown.split("\n")).toHaveLength(6);
  });

  it("reads a file:// URL as its path, and a sandbox path given as a URL query value", () => {
    expect(displayPaths(`file://${PROJECT}/ui/src/a.ts`)).toBe("./ui/src/a.ts");
    expect(displayPaths("open file:///Users/me/a.ts")).toBe("open file:///Users/me/a.ts");
    expect(displayPaths(`http://localhost:3000/x?path=${PROJECT}/a.md&mode=edit`)).toBe(
      "http://localhost:3000/x?path=./a.md&mode=edit",
    );
    expect(displayPaths(`http://localhost:3000/x?a=1&log=/vercel/sandbox/.somic-cache/x.log`)).toBe(
      "http://localhost:3000/x?a=1&log=cache/x.log",
    );
  });
});

describe("displayPaths: other absolute paths", () => {
  it("shortens a long /tmp path in the middle and keeps the file name", () => {
    expect(displayPaths("python3 /tmp/pytest-of-root/pytest-12/test_build0/output/report/summary.json")).toBe(
      "python3 /tmp/…/test_build0/output/report/summary.json",
    );
    const long = `/tmp/${"a".repeat(30)}/${"b".repeat(30)}/very-long-file-name-that-is-longer-than-the-limit.json`;
    expect(displayPaths(long)).toBe("/tmp/…/very-long-file-name-that-is-longer-than-the-limit.json");
  });

  it("shortens macOS scratch folders the same way", () => {
    expect(displayPaths("/private/tmp/pytest-of-root/pytest-12/test_build0/output/report/summary.json")).toBe(
      "/private/…/output/report/summary.json",
    );
    expect(displayPaths("/var/folders/x8/abcdefgh12345/T/vite-build-cache/report/summary.json")).toBe(
      "/var/…/T/vite-build-cache/report/summary.json",
    );
  });

  it("keeps any other absolute path whole, however long", () => {
    for (const text of [
      "cp /Users/someone/Documents/projects/client-site/src/components/Header.tsx .",
      "/home/runner/work/somic/somic/ui/node_modules/.bin/playwright test",
      "/opt/somic-pw/chromium_headless_shell-1169/chrome-linux/headless_shell",
    ]) {
      expect(displayPaths(text)).toBe(text);
    }
  });

  it("never cuts a path with { shorten: false }, but still reads the sandbox plainly", () => {
    const tmp = "/tmp/pytest-of-root/pytest-12/test_build0/output/report/summary.json";
    expect(displayPaths(tmp, { shorten: false })).toBe(tmp);
    const turns = `/vercel/sandbox/artifacts/.somic-agent-turns/${UUID}/.claude/projects/p/${UUID}/tool-results/b3hlwiwl4.txt`;
    expect(displayPaths(`cat ${PROJECT}/a.ts ${turns}`, { shorten: false })).toBe(
      `cat ./a.ts agent workspace/.claude/projects/p/${UUID}/tool-results/b3hlwiwl4.txt`,
    );
  });

  it("stays linear on a long dotted run", () => {
    const text = `${"a.".repeat(100_000)} /tmp/x`;
    const started = performance.now();
    expect(displayPaths(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("leaves short absolute paths alone", () => {
    expect(displayPaths("mkdir -p /tmp/qa && cd /tmp/qa")).toBe("mkdir -p /tmp/qa && cd /tmp/qa");
    expect(displayPaths("use /help for commands")).toBe("use /help for commands");
  });
});

describe("displayPaths: what it never touches", () => {
  it("leaves prose, relative paths and URLs alone", () => {
    for (const text of [
      "Plain words and/or prose, 1/2 done.",
      "./ui/src/a.tsx and src/b.ts and ~/notes/x.md",
      "https://github.com/vercel/next.js/blob/canary/packages/next/src/server/base-server.ts",
      "See http://localhost:5765/vercel/sandbox/artifacts/x for the page",
      "https://example.com/a?next=/app/worker-engine/x&log=/app/worker-engine/very/long/debug/folder/debug.log",
      `echo x/artifacts/${UUID}`,
    ]) {
      expect(displayPaths(text)).toBe(text);
    }
  });

  it("is idempotent", () => {
    for (const text of [
      `cd ${PROJECT}/slides && bun run build`,
      `/vercel/sandbox/artifacts/.somic-agent-turns/${UUID}/.claude/projects/p/${UUID}/tool-results/b3hlwiwl4.txt`,
      "python3 /tmp/pytest-of-root/pytest-12/test_build0/output/report/summary.json",
      `/tmp/${"a".repeat(30)}/${"b".repeat(30)}/very-long-file-name-that-is-longer-than-the-limit.json`,
      "/vercel/sandbox/artifacts/task-1/a.txt",
      `at x (file://${PROJECT}/a.ts:3:5)`,
      `http://localhost:3000/x?path=/vercel/sandbox/.somic-cache/x.log`,
    ]) {
      const once = displayPaths(text);
      expect(displayPaths(once)).toBe(once);
    }
  });
});

describe("displayAgentName", () => {
  it("uses the agent's own description first", () => {
    expect(displayAgentName({ description: "Explore chat renderers", name: "Explore" })).toBe("Explore chat renderers");
    expect(displayAgentName({ name: "Dev server" })).toBe("Dev server");
  });

  it("shows a description's paths readably", () => {
    expect(displayAgentName({ description: `Review ${PROJECT}/ui/src/a.tsx` })).toBe("Review ./ui/src/a.tsx");
  });

  it("turns a raw command into a short title without paths or flags", () => {
    expect(displayAgentName({ name: `cd ${PROJECT} && bun test src/a.test.ts --watch` })).toBe("Run bun test");
    expect(displayAgentName({ name: "/vercel/sandbox/.somic-cache/tools/run-e2e.sh --headed" })).toBe("Run run-e2e.sh");
    expect(displayAgentName({ name: "bash -lc 'npx playwright test e2e/a.spec.ts --project=chromium'" })).toBe(
      "Run npx playwright test",
    );
    expect(displayAgentName({ name: "python3 /tmp/x/y/z.py" })).toBe("Run z.py");
    expect(displayAgentName({ name: `S=${PROJECT}; python3 $S/gen.py --act 1` })).toBe("Run gen.py");
    expect(displayAgentName({ name: `export S=${PROJECT}\ncd $S && bun run build` })).toBe("Run bun run build");
    expect(displayAgentName({ name: "PLAYWRIGHT_BROWSERS_PATH=/opt/pw ./node_modules/.bin/playwright test" })).toBe(
      "Run playwright test",
    );
    expect(displayAgentName({ name: `S=${PROJECT} python3 gen.py` })).toBe("Run gen.py");
    for (const name of [`cd ${PROJECT} && ls -la`, "/vercel/sandbox/x/y"]) {
      expect(displayAgentName({ name })).not.toContain("/");
    }
  });

  it("names an agent known only by its definition file after that file", () => {
    expect(
      displayAgentName({ name: `/vercel/sandbox/artifacts/.somic-chat-contexts/${UUID}/agents/code-review.md` }),
    ).toBe("Code review");
    expect(displayAgentName({ name: `/vercel/sandbox/artifacts/.somic-chat-contexts/${UUID}/agents/review.md` })).toBe(
      "Review agent",
    );
    expect(displayAgentName({ name: `/vercel/sandbox/artifacts/.somic-agent-turns/${UUID}` })).toBe("Agent");
  });

  it("reads an opaque id or nothing as Agent", () => {
    expect(displayAgentName({ name: UUID })).toBe("Agent");
    expect(displayAgentName({ name: "toolu_01AbCdEf234" })).toBe("Agent");
    expect(displayAgentName({ name: "  " })).toBe("Agent");
    expect(displayAgentName({})).toBe("Agent");
    expect(displayAgentName({ description: "", name: "Code reviewer" })).toBe("Code reviewer");
  });

  it("reads a provider's placeholder name as no name", () => {
    expect(displayAgentName({ name: "task" })).toBe("Agent");
    expect(displayAgentName({ name: "local_bash" })).toBe("Agent");
  });

  it("derives a two-to-five word title from the prompt when nothing else names the agent", () => {
    expect(displayAgentName({ prompt: `Generate the Act 1 video using ${PROJECT}/storyboard.md` })).toBe(
      "Generate Act 1 video",
    );
    expect(displayAgentName({ name: "task", prompt: "Please write unit tests for the parser and run them" })).toBe(
      "Write unit tests",
    );
    expect(displayAgentName({ prompt: "You are a code reviewer. Review the diff." })).toBe("Code reviewer");
    expect(displayAgentName({ description: "Audit the API", prompt: "Generate the video" })).toBe("Audit the API");
    expect(displayAgentName({ prompt: `${PROJECT}/brief.md` })).toBe("Agent");
    expect(displayAgentName({ prompt: `cd ${PROJECT}/.awesomic/worktrees/mentions-unread; git push` })).toBe(
      "Run git push",
    );
  });

  it("keeps a prose description as written, whatever its first word", () => {
    expect(displayAgentName({ description: "Review `auth.ts` changes" })).toBe("Review auth.ts changes");
    expect(displayAgentName({ description: "Run tests && lint" })).toBe("Run tests && lint");
    // Codex / OpenCode style: lowercase, opening with an English verb that is also a program.
    expect(displayAgentName({ description: "find dead exports" })).toBe("find dead exports");
    expect(displayAgentName({ description: "make hero responsive" })).toBe("make hero responsive");
    expect(displayAgentName({ description: "review `auth.ts` changes" })).toBe("review auth.ts changes");
    expect(displayAgentName({ description: "touch up the hero copy" })).toBe("touch up the hero copy");
    expect(displayAgentName({ description: "tail the deploy logs; report errors" })).toBe(
      "tail the deploy logs; report errors",
    );
    expect(displayAgentName({ description: "cat facts research for the deck" })).toBe(
      "cat facts research for the deck",
    );
  });

  it("reads a description that opens with a path or an assignment as a command", () => {
    expect(displayAgentName({ description: `S=${PROJECT}; python3 $S/gen.py` })).toBe("Run gen.py");
    expect(displayAgentName({ description: `${PROJECT}/scripts/build.sh --all` })).toBe("Run build.sh");
  });

  it("reads a reported English-verb name as a command only with command evidence", () => {
    expect(displayAgentName({ name: "find dead exports" })).toBe("find dead exports");
    expect(displayAgentName({ name: "make hero responsive" })).toBe("make hero responsive");
    expect(displayAgentName({ name: "Review `auth.ts` changes" })).toBe("Review auth.ts changes");
    expect(displayAgentName({ name: "Run tests && lint" })).toBe("Run tests && lint");
    expect(displayAgentName({ name: "go over the onboarding flow" })).toBe("go over the onboarding flow");
    expect(displayAgentName({ name: "find . -name '*.tsx'" })).toBe("Run find");
    expect(displayAgentName({ name: "make -C ui build" })).toBe("Run make");
    expect(displayAgentName({ name: "tail -f /tmp/dev.log" })).toBe("Run tail");
    expect(displayAgentName({ name: "sleep 30 && curl localhost:3000" })).toBe("Run curl");
    expect(displayAgentName({ name: "go test ./..." })).toBe("Run go test");
    expect(displayAgentName({ name: "kill $PID" })).toBe("Run kill");
    expect(displayAgentName({ name: "bun run build" })).toBe("Run bun run build");
  });

  it("skips a prompt's opener and its headings to find the task", () => {
    expect(displayAgentName({ prompt: "I need you to fix the login bug in the auth flow" })).toBe("Fix login bug");
    expect(displayAgentName({ prompt: "Your task is to generate a launch checklist for the team" })).toBe(
      "Generate launch checklist",
    );
    expect(displayAgentName({ prompt: "## Task\n\nAudit the pricing page copy and report" })).toBe(
      "Audit pricing page copy",
    );
    expect(displayAgentName({ prompt: "Can you please review the onboarding emails?" })).toBe(
      "Review onboarding emails",
    );
    expect(displayAgentName({ prompt: "Please, hi. You are an expert copywriter. Rewrite the hero." })).toBe(
      "Expert copywriter",
    );
    expect(displayAgentName({ prompt: `Go. ${PROJECT}/brief.md. Summarize the brief for the client` })).toBe(
      "Summarize brief",
    );
  });

  it("bounds a long description", () => {
    const title = displayAgentName({ description: "word ".repeat(40) });
    expect(title.length).toBeLessThanOrEqual(80);
    expect(title.endsWith("…")).toBe(true);
  });
});

describe("AgentNames", () => {
  it("names an agent by its spawn call, and numbers the ones with no name", () => {
    const names = new AgentNames();
    names.noteToolUse("Task", "call-1", { prompt: "Generate the Act 1 video using the storyboard" });
    names.noteToolUse("Bash", "call-2", { command: "ls" });
    expect(names.name("call-1", "task")).toBe("Generate Act 1 video");
    expect(names.name("agent-a", "task")).toBe("Agent");
    expect(names.name("agent-b", "local_bash")).toBe("Agent 2");
    expect(names.name("agent-a")).toBe("Agent");
    expect(names.name("agent-c", "Codex")).toBe("Codex");
    expect(names.name("agent-d")).toBe("Agent 3");
  });

  it("names every sub_agent row of a transcript the same way", () => {
    let seq = 0;
    const envelope = (content: AgentEventEnvelope["content"]) =>
      ({ id: `e${++seq}`, sessionId: "s", seq, content }) as AgentEventEnvelope;
    const names = nameTranscriptAgents([
      envelope({ type: "tool_use", toolName: "task", toolUseId: "call-1", input: { description: "Audit the API" } }),
      envelope({ type: "sub_agent", kind: "started", agentName: "task", subagentId: "call-1" }),
      envelope({ type: "sub_agent", kind: "started", agentName: "task", subagentId: "x-1" }),
      envelope({ type: "sub_agent", kind: "started", agentName: "", subagentId: "x-2" }),
      envelope({ type: "sub_agent", kind: "completed", agentName: "", subagentId: "x-1" }),
    ]);
    expect([...names.entries()]).toEqual([
      ["e2", "Audit the API"],
      ["e3", "Agent"],
      ["e4", "Agent 2"],
      ["e5", "Agent"],
    ]);
  });
});

describe("the agent rows people reported", () => {
  const ROOT = "/vercel/sandbox/artifacts/projects/d10bc013-7e14-4838-8f0b-3302a7b80f23";
  const GH_POLL = `G=${ROOT}/.awesomic/gh-cli/bin/gh; sleep 240; GH_TOKEN=$GITHUB_TOKEN $G pr checks 3994 --repo example-org/example-app`;
  const WORKTREE = `cd ${ROOT}/.awesomic/worktrees/mentions-unread; bun test ui/src/lib`;

  it("names a background shell by what it runs, never by its command", () => {
    expect(displayAgentName({ name: GH_POLL })).toBe("Run gh pr checks");
    expect(displayAgentName({ name: WORKTREE })).toBe("Run bun test");
    // Setup alone says nothing about the work: a neutral name, numbered when several.
    expect(displayAgentName({ name: `cd ${ROOT}/.awesomic/w` })).toBe("Agent");
    const names = new AgentNames();
    expect([names.name("a", `cd ${ROOT}`), names.name("b", "")]).toEqual(["Agent", "Agent 2"]);
  });

  it("prefers the spawn description, then a gist of the prompt", () => {
    expect(displayAgentName({ description: "Review the diff", name: GH_POLL })).toBe("Review the diff");
    expect(
      displayAgentName({ prompt: `You are a reviewer. Review ${ROOT}/ui/src/a.ts for bugs.`, name: GH_POLL }),
    ).toBe("Review for bugs");
  });

  it("shows the commands themselves with project-relative paths", () => {
    expect(displayPaths(GH_POLL)).toBe(
      "G=./.awesomic/gh-cli/bin/gh; sleep 240; GH_TOKEN=$GITHUB_TOKEN $G pr checks 3994 --repo example-org/example-app",
    );
    expect(displayPaths(WORKTREE)).toBe("cd ./.awesomic/worktrees/mentions-unread; bun test ui/src/lib");
  });

  it("reads chat-context roots and paths inside prose, and leaves URLs alone", () => {
    const context = "/vercel/sandbox/artifacts/.somic-chat-contexts/d10bc013-7e14-4838-8f0b-3302a7b80f23/agent-names";
    expect(displayPaths(`Notes are in ${context}/notes.md, see ${ROOT}.`)).toBe(
      "Notes are in chat context/notes.md, see ./.",
    );
    expect(displayPaths("Open https://github.com/vercel/sandbox/artifacts/projects/x now")).toBe(
      "Open https://github.com/vercel/sandbox/artifacts/projects/x now",
    );
  });
});

describe("a description that is a command", () => {
  it("reads as what it runs, while prose descriptions stay as written", () => {
    expect(displayAgentName({ description: `cd ${PROJECT} && bun test ui/src` })).toBe("Run bun test");
    expect(displayAgentName({ description: "gh pr checks 3994 --watch" })).toBe("Run gh pr checks");
    expect(displayAgentName({ description: "find dead exports" })).toBe("find dead exports");
    expect(displayAgentName({ description: "Run tests && lint" })).toBe("Run tests && lint");
  });
});

describe("nameTranscriptAgents across turns", () => {
  const at = (seq: number, content: unknown) =>
    ({
      id: `e${seq}`,
      seq,
      sessionId: "s",
      createdAt: "2026-10-23T00:00:00Z",
      content,
    }) as unknown as AgentEventEnvelope;
  it("numbers unnamed agents per turn, as each turn's activity card does", () => {
    const names = nameTranscriptAgents([
      at(1, { type: "message", role: "user", text: "one" }),
      at(2, { type: "sub_agent", kind: "started", agentName: "", subagentId: "a" }),
      at(3, { type: "message", role: "user", text: "two" }),
      at(4, { type: "sub_agent", kind: "started", agentName: "", subagentId: "b" }),
      at(5, { type: "sub_agent", kind: "started", agentName: "", subagentId: "c" }),
    ]);
    expect([names.get("e2"), names.get("e4"), names.get("e5")]).toEqual(["Agent", "Agent", "Agent 2"]);
  });

  it("names an agent still reporting in a later turn as that turn's card does, its earlier rows unchanged", () => {
    const names = nameTranscriptAgents([
      at(1, { type: "message", role: "user", text: "one" }),
      at(2, { type: "sub_agent", kind: "started", agentName: "", subagentId: "a1" }),
      at(3, { type: "message", role: "user", text: "two" }),
      at(4, { type: "sub_agent", kind: "started", agentName: "", subagentId: "b1" }),
      at(5, { type: "sub_agent", kind: "completed", agentName: "", subagentId: "a1" }),
    ]);
    // Turn 1's row keeps "Agent"; in turn 2, b1 appears first, so a1's completion reads "Agent 2".
    expect([names.get("e2"), names.get("e4"), names.get("e5")]).toEqual(["Agent", "Agent", "Agent 2"]);
  });

  it("does not start a turn at a sub-agent's own user message", () => {
    const names = nameTranscriptAgents([
      at(1, { type: "message", role: "user", text: "one" }),
      at(2, { type: "sub_agent", kind: "started", agentName: "", subagentId: "a" }),
      { ...at(3, { type: "message", role: "user", text: "brief" }), subagentId: "a" },
      at(4, { type: "sub_agent", kind: "started", agentName: "", subagentId: "b" }),
    ]);
    expect([names.get("e2"), names.get("e4")]).toEqual(["Agent", "Agent 2"]);
  });

  it("falls back to the spawn call's agent type before a number", () => {
    const names = nameTranscriptAgents([
      at(1, { type: "tool_use", toolName: "Task", toolUseId: "t1", input: { subagent_type: "Explore" } }),
      at(2, { type: "sub_agent", kind: "started", agentName: "", subagentId: "t1" }),
    ]);
    expect(names.get("e2")).toBe("Explore");
  });
});
