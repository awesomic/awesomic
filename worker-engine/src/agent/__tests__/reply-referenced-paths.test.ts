import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import {
  MAX_REPLY_REFERENCED_PATHS,
  replyReferencedWorkspacePaths,
  replyReferencedWorkspacePathsOfEvent,
} from "../reply-referenced-paths.ts";

const PROJECT_ROOT = "/vercel/sandbox/artifacts/projects/51a86f15-eaa0-4fd0-8124-986c15d1189c";

describe("replyReferencedWorkspacePaths", () => {
  test("names the project files a reply's images and links point at", () => {
    const reply = [
      "![A DM rings](chat-ux/calls/shots/02-ring.png)",
      '![After the call](<chat-ux/calls/shots/07 after.png> "title")',
      `See [the plan](${PROJECT_ROOT}/docs/plan.md) and [code](./src/app.ts:12:3).`,
      "[encoded](images/hero%20shot.png)",
    ].join("\n");
    expect(replyReferencedWorkspacePaths(reply)).toEqual([
      "chat-ux/calls/shots/02-ring.png",
      "chat-ux/calls/shots/07 after.png",
      "docs/plan.md",
      "src/app.ts:12:3",
      "src/app.ts",
      "images/hero shot.png",
    ]);
  });

  test("skips URLs, anchors, folders, escapes, platform folders and paths outside the project", () => {
    const reply = [
      "[site](https://example.com/a.png)",
      "[mail](mailto:a@b.c)",
      "[anchor](#top)",
      "[folder](chat-ux/calls/)",
      "[escape](../secret.txt)",
      "[context](.somic-chat-contexts/task/plan.md)",
      `[elsewhere](/etc/passwd) [turn](${PROJECT_ROOT}/../../.somic-agent-turns/x/a.png)`,
      "[bad](%E0%A4%A)",
      "plain text chat-ux/a.png",
    ].join("\n");
    expect(replyReferencedWorkspacePaths(reply)).toEqual([]);
  });

  test("skips link-shaped text inside code", () => {
    const reply = [
      "Index with `a[i](x)` in code.",
      "```ts",
      "const shot = list[0](y.png);",
      "```",
      "![real](shots/real.png)",
    ].join("\n");
    expect(replyReferencedWorkspacePaths(reply)).toEqual(["shots/real.png"]);
  });

  test("caps how many paths one reply can name", () => {
    const reply = Array.from({ length: MAX_REPLY_REFERENCED_PATHS + 10 }, (_, i) => `![s](shots/${i}.png)`).join("\n");
    expect(replyReferencedWorkspacePaths(reply)).toHaveLength(MAX_REPLY_REFERENCED_PATHS);
  });
});

describe("replyReferencedWorkspacePathsOfEvent", () => {
  const event = (role: AgentEventEnvelope["role"], type: AgentEventEnvelope["message_type"], text: string) =>
    ({
      id: "e",
      session_id: "s",
      seq: 1,
      role,
      message_type: type,
      content: { type, role, text },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(0),
    }) as unknown as AgentEventEnvelope;

  test("reads only assistant replies", () => {
    expect(replyReferencedWorkspacePathsOfEvent(event("assistant", "message", "![a](a.png)"))).toEqual(["a.png"]);
    expect(replyReferencedWorkspacePathsOfEvent(event("user", "message", "![a](a.png)"))).toEqual([]);
    expect(replyReferencedWorkspacePathsOfEvent(event("assistant", "thinking", "![a](a.png)"))).toEqual([]);
  });
});
