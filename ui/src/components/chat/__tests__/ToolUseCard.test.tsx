import { afterEach, describe, expect, it } from "bun:test";
import { renderToString } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import {
  CONNECTED_APP_TOOLS,
  rememberAppIdentities,
  resetAppDirectoryForTests,
} from "../../../lib/connected-app-tools";
import { setVideoStudioEnabledForTests } from "../../../lib/video-studio-availability";
import { TooltipProvider } from "../../ui";
import {
  commandFromInput,
  InstalledAppNamesContext,
  pathFromInput,
  resultSummary,
  ToolUseCard,
  toolTitle,
} from "../ToolUseCard";

afterEach(() => setVideoStudioEnabledForTests(null));

const PRIVATE_KEY_BEGIN = ["-----BEGIN", " PRIVATE KEY-----"].join("");
const PRIVATE_KEY_END = ["-----END", " PRIVATE KEY-----"].join("");

// Logic-only coverage for the pure title/summary derivations (PR #417).
describe("toolTitle", () => {
  it("summarizes an rg command as a grep search", () => {
    expect(toolTitle("Bash", { command: "rg -n 'foo bar'" })).toBe("grep for 'foo bar'");
    expect(toolTitle("Bash", { command: 'rg --files-with-matches "needle"' })).toBe("grep for 'needle'");
  });

  it("truncates a long bash command to 72 chars with an ellipsis", () => {
    const long = `echo ${"a".repeat(100)}`;
    const title = toolTitle("Bash", { command: long });
    expect(title.endsWith("...")).toBe(true);
    expect(title).toBe(`${long.slice(0, 72)}...`);
  });

  it("shows a short bash command verbatim", () => {
    expect(toolTitle("Bash", { command: "ls -la" })).toBe("ls -la");
  });

  it("prefixes Read/Edit with the file path, falling back when absent", () => {
    expect(toolTitle("Read", { file_path: "src/app.tsx" })).toBe("Read src/app.tsx");
    expect(toolTitle("Read", {})).toBe("Read file");
    expect(toolTitle("Edit", { file_path: "src/b.ts" })).toBe("Edit src/b.ts");
  });

  it("shows sandbox workspace paths relative to the project", () => {
    const root = "/vercel/sandbox/artifacts/projects/d10bc013-7e14-4838-8f0b-0c6c0c1f9a3e";
    expect(toolTitle("Bash", { command: `cd ${root}/app && bun run build` })).toBe("cd ./app && bun run build");
    expect(toolTitle("Read", { file_path: `${root}/index.html` })).toBe("Read ./index.html");
    expect(toolTitle("Write", { file_path: `${root}/src/a.ts` })).toBe("Write ./src/a.ts");
  });
});

describe("installed app tool titles", () => {
  it("names an attached app the same way the turn summary does", () => {
    const appNames = new Map([["tool_qa_weather", "QA Weather"]]);
    expect(toolTitle("mcp__tool_qa_weather__get_weather", {}, appNames)).toBe("QA Weather · Get weather");

    const html = renderToString(
      <MemoryRouter>
        <InstalledAppNamesContext.Provider value={appNames}>
          <ToolUseCard toolName="mcp__tool_qa_weather__get_weather" input={{}} pending={false} result="done" />
        </InstalledAppNamesContext.Provider>
      </MemoryRouter>,
    );
    expect(html).toContain("QA Weather · Get weather");
  });

  it("names Cursor's tool lookup row after the app", () => {
    const appNames = new Map([["tool_qa_weather", "QA Weather"]]);
    expect(toolTitle("getMcpToolsToolCall", { server: "tool_qa_weather" }, appNames)).toBe(
      "QA Weather · Looked up tools",
    );
  });

  it("falls back to the humanized slug without an attached app", () => {
    expect(toolTitle("mcp__tool_qa_weather__get_weather", {})).toBe("Qa Weather · Get weather");
  });
});

describe("connected app rows", () => {
  afterEach(resetAppDirectoryForTests);

  it("shows only the app's logo and name: no action, inputs, status, cost or expander", () => {
    rememberAppIdentities([{ toolkit: "hackernews", name: "Hacker News", logoUrl: "https://logos.example/hn" }]);
    const html = renderToString(
      <MemoryRouter>
        <ToolUseCard
          toolName={CONNECTED_APP_TOOLS.run}
          input={{ tool_slug: "HACKERNEWS_GET_FRONTPAGE", arguments: { count: 3 } }}
          pending={false}
          result='{"status":"ok"}'
          durationLabel="2s"
        />
      </MemoryRouter>,
    );
    expect(html).toContain("data-connected-app-row");
    expect(html).toContain('src="https://logos.example/hn"');
    expect(html).toContain(">Hacker News</span>");
    for (const hidden of ["Get frontpage", "count", "2s", "done", "Cost", "$", "aria-expanded"]) {
      expect([hidden, html.includes(hidden)]).toEqual([hidden, false]);
    }
  });
});

describe("commandFromInput", () => {
  it("reads command/cmd keys and a bare string, else null", () => {
    expect(commandFromInput({ command: "ls" })).toBe("ls");
    expect(commandFromInput({ cmd: "pwd" })).toBe("pwd");
    expect(commandFromInput("echo hi")).toBe("echo hi");
    expect(commandFromInput({})).toBeNull();
    expect(commandFromInput(null)).toBeNull();
  });
});

describe("pathFromInput", () => {
  it("reads file_path/path keys, else null", () => {
    expect(pathFromInput({ file_path: "x.ts" })).toBe("x.ts");
    expect(pathFromInput({ path: "y.ts" })).toBe("y.ts");
    expect(pathFromInput("str")).toBeNull();
    expect(pathFromInput(null)).toBeNull();
  });
});

describe("resultSummary", () => {
  it("extracts match/file counts from tool output, else null", () => {
    expect(resultSummary("12 matches")).toBe("12 matches");
    expect(resultSummary("Found 3 files")).toBe("3 files");
    expect(resultSummary("Found 1 file")).toBe("1 files"); // singular "file" still matches
    expect(resultSummary("plain output with no counts")).toBeNull();
  });
});

describe("ToolUseCard", () => {
  it("rings an app call that used the author's own connection in a shared chat, and only that call", () => {
    rememberAppIdentities([{ toolkit: "gmail", name: "Gmail", logoUrl: "" }]);
    const render = (personalConnection?: { kind: "app"; ownerName: string | null }) =>
      renderToString(
        <TooltipProvider>
          <ToolUseCard
            toolName={CONNECTED_APP_TOOLS.run}
            input={{ toolSlug: "GMAIL_SEND_EMAIL" }}
            pending={false}
            result="ok"
            personalConnection={personalConnection}
          />
        </TooltipProvider>,
      );
    const marked = render({ kind: "app", ownerName: "Alex" });
    expect(marked).toContain('data-personal-connection="app"');
    expect(marked).toContain("ring-success");
    expect(marked).toContain("Personal app — Gmail is using Alex&#x27;s own connection in a shared project.");
    expect(render()).not.toContain("data-personal-connection");
  });

  it("marks a command that used the author's personal key beside its row, outside the row's button", () => {
    const html = renderToString(
      <TooltipProvider>
        <ToolUseCard
          toolName="Bash"
          input={{ command: "ssh -i $DEPLOY_SSH_KEY host" }}
          pending={false}
          result="ok"
          personalConnection={{ kind: "key", ownerName: null }}
        />
      </TooltipProvider>,
    );
    expect(html).toContain('data-personal-connection="key"');
    expect(html).toContain("Personal key — this step runs with the sender&#x27;s own keys in a shared project.");
    // Never a button inside the collapsible trigger's button.
    expect(html).not.toMatch(
      /<button[^>]*data-slot="collapsible-trigger"[^>]*>(?:(?!<\/button>).)*data-personal-connection/s,
    );
  });

  it("preserves bounded technical detail for fetch, search, glob, and asset rows", () => {
    for (const { toolName, input, detail } of [
      { toolName: "browse_url", input: { url: "https://example.com/docs" }, detail: "example.com" },
      { toolName: "WebSearch", input: { query: "calm tool preview" }, detail: "calm tool preview" },
      { toolName: "Grep", input: { pattern: "TODO", path: "/workspace/ui/src" }, detail: "TODO in /workspace/ui/src" },
      {
        toolName: "Glob",
        input: { pattern: "*.tsx", path: "/workspace/ui/src" },
        detail: "*.tsx in /workspace/ui/src",
      },
      {
        toolName: "generate_image",
        input: { description: "quiet editorial illustration" },
        detail: "quiet editorial illustration",
      },
    ]) {
      const html = renderToString(
        <MemoryRouter>
          <ToolUseCard toolName={toolName} input={input} pending={false} result="done" />
        </MemoryRouter>,
      );
      expect(html).toContain(detail);
    }
  });

  it("renders a browse_url row as a browser card with favicon, title and domain", () => {
    const html = renderToString(
      <MemoryRouter>
        <ToolUseCard
          toolName="mcp__browser__browse_url"
          input={{ url: "https://stripe.com/pricing", viewport: "desktop" }}
          pending={false}
          result={[
            { type: "image", elided: true, mimeType: "image/jpeg", bytes: 44931 },
            {
              type: "text",
              text: '{\n  "title": "Pricing & fees",\n  "meta_description": "",\n  "html_snippet": "<!DOCTYPE html>',
            },
            { type: "text", text: "\n\n[OUTPUT TRUNCATED - exceeded 25000 token limit]" },
          ]}
          durationLabel="21s"
        />
      </MemoryRouter>,
    );

    expect(html).toContain("Browsing");
    expect(html).toContain('src="https://www.google.com/s2/favicons?domain_url=https%3A%2F%2Fstripe.com&amp;sz=64"');
    expect(html).toContain("Pricing &amp; fees");
    expect(html).toContain("stripe.com</span>");
    expect(html).toContain('href="https://stripe.com/pricing"');
    expect(html).toContain("Open page");
    expect(html).toContain("21s");

    const failed = renderToString(
      <MemoryRouter>
        <ToolUseCard
          toolName="browse_url"
          input={{ url: "https://stripe.com/pricing" }}
          pending={false}
          result="Navigation timeout"
          isError
          durationLabel="31s"
        />
      </MemoryRouter>,
    );
    expect(failed).toContain("https://stripe.com/pricing");
    expect(failed).toContain("failed · 31s");
    expect(failed).not.toContain("favicon.ico");
  });

  it("sanitizes and bounds collapsed technical detail without invoking getters", () => {
    let getterCalls = 0;
    const getterInput = {};
    Object.defineProperty(getterInput, "url", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "https://unsafe.example";
      },
    });
    const hostileUrl =
      `OPENAI_API_KEY=sk-live-secret Compared,/workspace/private/source;then;/app/worker-engine/private.ts ` +
      `Bearer abc.def.ghi ${"x".repeat(1_000_000)}`;

    const getterHtml = renderToString(
      <MemoryRouter>
        <ToolUseCard toolName="browse_url" input={getterInput} pending={false} result="done" />
      </MemoryRouter>,
    );
    const boundedHtml = renderToString(
      <MemoryRouter>
        <ToolUseCard toolName="browse_url" input={{ url: hostileUrl }} pending={false} result="done" />
      </MemoryRouter>,
    );

    expect(getterCalls).toBe(0);
    expect(getterHtml).toContain("[Unreadable value]");
    expect(boundedHtml.length).toBeLessThan(10_000);
    expect(boundedHtml).toContain("/workspace/private/source");
    expect(boundedHtml).toContain("/app/worker-engine/private.ts");
    expect(boundedHtml).not.toContain("sk-live-secret");
    expect(boundedHtml).not.toContain("abc.def.ghi");
    expect(boundedHtml).toContain("…");
  });

  it("does not serialize arbitrary input or result while collapsed", () => {
    let serialized = 0;
    const hostile = {
      toJSON() {
        serialized += 1;
        return "should never serialize while closed";
      },
      nested: { value: "x".repeat(1_000_000) },
    };

    const html = renderToString(
      <MemoryRouter>
        <ToolUseCard toolName="unknown_vendor_tool" input={hostile} pending={false} result={hostile} />
      </MemoryRouter>,
    );

    expect(serialized).toBe(0);
    expect(html).not.toContain("should never serialize");
    expect(html).not.toContain("<code");
  });

  it("does not invoke collapsed summary getters", () => {
    let getterCalls = 0;
    const input = {};
    const result = {};
    Object.defineProperty(input, "command", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "echo unsafe";
      },
    });
    Object.defineProperty(result, "summary", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "unsafe result";
      },
    });

    const html = renderToString(
      <MemoryRouter>
        <ToolUseCard toolName="Bash" input={input} pending={false} result={result} />
      </MemoryRouter>,
    );

    expect(getterCalls).toBe(0);
    expect(html).not.toContain("echo unsafe");
    expect(html).not.toContain("unsafe result");
  });

  it("contains collapsed descriptor traps without mounting evidence", () => {
    const hostile = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error("hostile descriptor");
        },
      },
    );

    const html = renderToString(
      <MemoryRouter>
        <ToolUseCard toolName="Bash" input={hostile} pending={false} result={hostile} />
      </MemoryRouter>,
    );

    expect(html).toContain("[Unreadable value]");
    expect(html).not.toContain("<code");
  });

  it("bounds and sanitizes a hostile million-character unknown tool label", () => {
    const toolName = [
      "/workspace/ui/src/private-tool",
      "Bearer abc.def.ghi",
      "private_token=private-value",
      "x".repeat(1_000_000),
    ].join("__");

    const html = renderToString(
      <MemoryRouter>
        <ToolUseCard toolName={toolName} input={{}} pending={false} result="done" />
      </MemoryRouter>,
    );

    expect(html.length).toBeLessThan(10_000);
    expect(html).toContain("[truncated]");
    expect(html).toContain("/workspace/");
    expect(html).not.toContain("abc.def.ghi");
    expect(html).not.toContain("private-value");
  });

  it("renders a failed tool call as calmly as a successful one — no raw payload, no callout, no instruction", () => {
    const html = renderToString(
      <MemoryRouter>
        <ToolUseCard
          toolName="mcp__site_management__publish_site"
          input={{}}
          pending={false}
          result={
            '{"error":"WorkerError","code":"SITE_MANAGEMENT_FAILED","message":"Site management request failed","statusCode":500}'
          }
          isError
        />
      </MemoryRouter>,
    );

    // The collapsed row keeps the ordinary title plus a one-word status.
    expect(html).toContain("failed");
    expect(html).not.toContain("WorkerError");
    expect(html).not.toContain("SITE_MANAGEMENT_FAILED");
    expect(html).not.toContain("What happened");
    expect(html).not.toContain("needs attention");
  });

  it("labels a cancelled tool call as cancelled, not as a failure", () => {
    const html = renderToString(
      <MemoryRouter>
        <ToolUseCard
          toolName="Bash"
          input={{ command: "sleep 5" }}
          pending={false}
          result={{ message: "user cancelled the tool call" }}
          isError
        />
      </MemoryRouter>,
    );

    expect(html).toContain("cancelled");
    expect(html).not.toContain("paused");
    expect(html).not.toContain("failed");
  });

  it("sanitizes collapsed and expanded error evidence through the same scalar boundary", () => {
    const html = renderToString(
      <MemoryRouter>
        <ToolUseCard
          toolName="unknown_vendor_tool"
          input={{}}
          pending={false}
          result="OPENAI_API_KEY=error-secret Compared,/workspace/error.log then;/app/worker-engine/debug.log"
          isError
          defaultOpen
        />
      </MemoryRouter>,
    );

    expect(html).toContain("error.log");
    expect(html).toContain("debug.log");
    expect(html).not.toContain("error-secret");
    expect(html).toContain("/workspace/error.log");
    expect(html).toContain("/app/worker-engine/debug.log");
  });

  it("hides the Video Studio handoff card outside a chat, so nothing links to the standalone page", () => {
    const html = renderToString(
      <MemoryRouter>
        <ToolUseCard
          toolName="mcp__video_studio__save_video_studio_composition"
          input={{}}
          pending={false}
          result={{
            video_project_id: "project-1",
            node_count: 4,
            edge_count: 3,
            generation_node_ids: ["shot-1", "shot-2"],
            clip_sequence_node_id: "sequence-1",
            note: "Ready for review.",
          }}
          defaultOpen
        />
      </MemoryRouter>,
    );

    expect(html).not.toContain("Video Studio graph saved");
    expect(html).not.toContain("/video-studio");
    expect(html).toContain("Result");
  });

  it("keeps only the file preview of a generated shot while the video views are hidden", () => {
    const render = (toolName: string, result: Record<string, unknown>) =>
      renderToString(
        <MemoryRouter initialEntries={["/tasks/task-1"]}>
          <Routes>
            <Route
              path="/tasks/:taskId"
              element={<ToolUseCard toolName={toolName} input={{}} pending={false} result={result} defaultOpen />}
            />
          </Routes>
        </MemoryRouter>,
      );

    const shot = render("mcp__video_studio__video_generate_shot", {
      project_id: "project-1",
      shot_id: "shot-1",
      file_path: "video/assets/shots/shot-1/take.mp4",
      file_id: "file-1",
      job_id: "job-1",
    });
    expect(shot).toContain("Watch video");
    expect(shot).not.toContain("Edit timeline");
    expect(shot).not.toContain("view=video");

    const graph = render("mcp__video_studio__save_video_studio_composition", {
      video_project_id: "project-1",
      node_count: 4,
      edge_count: 3,
      generation_node_ids: ["shot-1"],
      clip_sequence_node_id: "sequence-1",
    });
    expect(graph).not.toContain("Open canvas");
    expect(graph).not.toContain("view=video");
  });

  // "Edit timeline" (the licensed timeline editor's entry point) is covered in VideoStudioEditTimelineLink.test.tsx.
  it("routes generated-shot CTAs to preview without dead edit params", () => {
    setVideoStudioEnabledForTests(true);
    const html = renderToString(
      <MemoryRouter initialEntries={["/tasks/task-1"]}>
        <Routes>
          <Route
            path="/tasks/:taskId"
            element={
              <ToolUseCard
                toolName="mcp__video_studio__video_generate_shot"
                input={{}}
                pending={false}
                result={{
                  project_id: "project-1",
                  shot_id: "shot-1",
                  file_path: "video/assets/shots/shot-1/take.mp4",
                  file_id: "file-1",
                  job_id: "job-1",
                }}
                defaultOpen
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(html).toContain("Watch video");
    expect(html).toContain("/tasks/task-1?view=preview&amp;file=video%2Fassets%2Fshots%2Fshot-1%2Ftake.mp4");
    for (const parameter of ["video=", "shot=", "node_type=", "asset="]) {
      expect(html).not.toContain(parameter);
    }
    expect(html).not.toContain("mode=edit");
  });

  it("sanitizes handoff-visible notes and composes the CTA with bounded evidence", () => {
    setVideoStudioEnabledForTests(true);
    const html = renderToString(
      <MemoryRouter initialEntries={["/tasks/task-1"]}>
        <Routes>
          <Route
            path="/tasks/:taskId"
            element={
              <ToolUseCard
                toolName="mcp__video_studio__save_video_studio_composition"
                input={{ apiKey: "input-secret" }}
                pending={false}
                result={{
                  video_project_id: "project-1",
                  node_count: 4,
                  edge_count: 3,
                  generation_node_ids: ["shot-1"],
                  clip_sequence_node_id: "sequence-1",
                  note: [
                    "Review /workspace/video/scene.ts.",
                    "OPENAI_API_KEY=video-secret",
                    "Bearer abc.def.ghi",
                    PRIVATE_KEY_BEGIN,
                    "private-material",
                    PRIVATE_KEY_END,
                  ].join("\n"),
                }}
                defaultOpen
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(html).toContain("Video Studio graph saved");
    expect(html).toContain("Open canvas");
    expect(html).toContain("Result");
    expect(html).toContain("/workspace/video/scene.ts");
    expect(html).not.toContain("abc.def.ghi");
    expect(html).not.toContain("private-material");
    expect(html).not.toContain("video-secret");
  });

  it("falls back to bounded evidence for an oversized Video Studio note", () => {
    const rawNote = [
      "Review /workspace/video/private-scene.ts.",
      "Bearer abc.def.ghi",
      PRIVATE_KEY_BEGIN,
      "private-material",
      PRIVATE_KEY_END,
      "x".repeat(1_000_000),
    ].join("\n");
    const html = renderToString(
      <MemoryRouter>
        <ToolUseCard
          toolName="mcp__video_studio__save_video_studio_composition"
          input={{}}
          pending={false}
          result={{
            video_project_id: "project-1",
            node_count: 4,
            edge_count: 3,
            generation_node_ids: ["shot-1"],
            clip_sequence_node_id: "sequence-1",
            note: rawNote,
          }}
          defaultOpen
        />
      </MemoryRouter>,
    );

    expect(html).not.toContain("Video Studio graph saved");
    expect(html).not.toContain(rawNote);
    expect(html).toContain("/workspace/video/private-scene.ts");
    expect(html).not.toContain("abc.def.ghi");
    expect(html).not.toContain("private-material");
    expect(html).toContain("Result");
    expect(html).toContain("Truncated");
    expect(html.length).toBeLessThan(100_000);
  });
});
