import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type { AgentEventEnvelope, AgentSessionStatus } from "../../../api/agent-session";
import {
  CONNECTED_APP_TOOLS,
  rememberAppIdentities,
  resetAppDirectoryForTests,
} from "../../../lib/connected-app-tools";
import { buildMobileActivityEntries } from "../../../lib/mobile-tool-activity";
import type { ReportedBackgroundWork } from "../../../lib/reported-background-work";
import { TooltipProvider } from "../../ui";
import { ActivityStepRow, mobileActivityDetail, presentMobileActivityRows } from "../MobileToolActivity";

function event(id: string, content: AgentEventEnvelope["content"]): AgentEventEnvelope {
  return {
    id,
    sessionId: "chat",
    seq: 1,
    role: "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: "2026-10-05T12:15:00Z",
  } as AgentEventEnvelope;
}

const NO_BACKGROUND_WORK: ReportedBackgroundWork = { activeTasks: [], stoppedAtTurnEnd: null };

describe("mobileActivityDetail", () => {
  const detailFor = (toolName: string, input: unknown) => {
    const [entry] = buildMobileActivityEntries(
      [event("a", { type: "tool_use", toolName, toolUseId: "a", input })],
      "running",
      NO_BACKGROUND_WORK,
    );
    if (!entry) throw new Error("expected one activity entry");
    return mobileActivityDetail(entry);
  };

  test("falls back to the tool subtitle when there is no command or path", () => {
    expect(detailFor("WebFetch", { url: "https://example.com/docs" })).toBe("https://example.com/docs");
    expect(detailFor("Bash", { command: "ls -la" })).toBe("ls -la");
    expect(detailFor("Read", {})).toBeNull();
  });

  test("shows sandbox workspace paths relative to the project", () => {
    const root = "/vercel/sandbox/artifacts/projects/d10bc013-7e14-4838-8f0b-0c6c0c1f9a3e";
    expect(detailFor("Bash", { command: `cd ${root} && ls` })).toBe("cd ./ && ls");
    expect(detailFor("Read", { file_path: `${root}/index.html` })).toBe("./index.html");
  });

  test("redacts secrets in the command preview", () => {
    expect(detailFor("Bash", { command: "deploy --token=secret123" })).toBe("deploy --token=[REDACTED]");
  });

  test("a failed subagent's row says why it failed", () => {
    const subagent = (kind: "completed" | "errored", failureCause?: string) => {
      const [entry] = buildMobileActivityEntries(
        [
          event("s", {
            type: "sub_agent",
            kind,
            agentName: "Fix the hero section",
            subagentId: "task-7",
            ...(failureCause ? { failureCause } : {}),
          }),
        ],
        "idle",
        NO_BACKGROUND_WORK,
      );
      if (!entry) throw new Error("expected one activity entry");
      return mobileActivityDetail(entry);
    };
    expect(subagent("errored", "Edit tool failed: string to replace not found in styles.css")).toBe(
      "Edit tool failed: string to replace not found in styles.css",
    );
    expect(
      subagent("errored", "ENOENT: /vercel/sandbox/artifacts/projects/d10bc013-7e14-4838-8f0b-0c6c0c1f9a3e/src/a.ts"),
    ).toBe("ENOENT: ./src/a.ts");
    expect(subagent("errored")).toBeNull();
    expect(subagent("completed")).toBeNull();
  });
});

describe("presentMobileActivityRows", () => {
  test("folds contiguous activity into one labelled summary row and keeps messages inline", () => {
    const reply = <p>Assistant reply</p>;
    const rows = presentMobileActivityRows(
      [
        {
          key: "thinking",
          kind: "message",
          content: <p>desktop thinking</p>,
          activityEnvelopes: [event("t", { type: "thinking", text: "Checking the build" })],
        },
        {
          key: "tools",
          kind: "activity",
          content: <p>desktop tools</p>,
          activityEnvelopes: [
            event("a", { type: "tool_use", toolName: "Bash", toolUseId: "a", input: { command: "ls" } }),
          ],
        },
        { key: "reply", kind: "message", content: reply },
      ],
      "running",
      () => null,
    );

    expect(rows.map((row) => [row.key, row.kind])).toEqual([
      ["thinking", "activity"],
      ["reply", "message"],
    ]);
    expect(rows[1]?.content).toBe(reply);
    const html = renderToString(rows[0]?.content ?? <span />);
    expect(html).toContain('data-testid="mobile-tool-activity"');
    expect(html).toContain("Working on your request");
    expect(html).toContain("2 steps");
    // A running turn's collapsed card says what is happening now and the newest thought in plain words.
    expect(html).toContain('data-testid="live-activity-card"');
    expect(html).toContain("Running a command");
    expect(html).toContain("Checking the build");
    expect(html).not.toContain("desktop tools");
  });

  test("titles the card from the turn's own status, so a finished turn never reads as running", () => {
    const html = (status: AgentSessionStatus) =>
      renderToString(
        presentMobileActivityRows(
          [
            {
              key: "turn",
              kind: "activity",
              content: <p />,
              activitySessionStatus: status,
              activityEnvelopes: [event("t", { type: "thinking", text: "Checking the build" })],
            },
          ],
          "running",
          () => null,
        )[0]?.content ?? <span />,
      );
    expect(html("idle")).toContain("Worked on your request");
    expect(html("idle")).not.toContain("Working on your request");
    expect(html("interrupted")).toContain("Stopped");
    expect(html("running")).toContain("Working on your request");
  });
});

describe("ActivityStepRow", () => {
  beforeEach(resetAppDirectoryForTests);
  afterEach(resetAppDirectoryForTests);

  const stepHtml = (envelope: AgentEventEnvelope) => {
    const [entry] = buildMobileActivityEntries([envelope], "running", NO_BACKGROUND_WORK);
    if (!entry) throw new Error("expected one activity entry");
    return renderToString(<ActivityStepRow entry={entry} />);
  };

  test("an app step shows its app's logo in place of the marker dot, like the desktop rows", () => {
    rememberAppIdentities([{ toolkit: "hackernews", name: "Hacker News", logoUrl: "https://logos.example/hn" }]);
    const html = stepHtml(
      event("a", {
        type: "tool_use",
        toolName: CONNECTED_APP_TOOLS.run,
        toolUseId: "a",
        input: { tool_slug: "HACKERNEWS_GET_FRONTPAGE" },
      }),
    );
    expect(html).toContain('src="https://logos.example/hn"');
    expect(html).not.toContain("rounded-full");
  });

  test("a step that ran with the sender's own key wears the ring and explains it", () => {
    const marked = event("k", {
      type: "tool_use",
      toolName: "Bash",
      toolUseId: "k",
      input: { command: "ls" },
      personalConnection: { kind: "key", ownerName: "Maya" },
    });
    const [entry] = buildMobileActivityEntries([marked], "running", NO_BACKGROUND_WORK);
    if (!entry) throw new Error("expected one activity entry");
    const html = renderToString(
      <TooltipProvider>
        <ActivityStepRow entry={entry} />
      </TooltipProvider>,
    );
    expect(html).toContain('data-personal-connection="key"');
    expect(html).toContain("Personal key — this step runs with Maya&#x27;s own keys in a shared project.");
  });

  test("any other step keeps the marker dot", () => {
    const html = stepHtml(event("b", { type: "tool_use", toolName: "Bash", toolUseId: "b", input: { command: "ls" } }));
    expect(html).not.toContain("<img");
    expect(html).toContain("rounded-full");
  });
});
