import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { setupLinkedomDocument } from "../../../__tests__/linkedom-dom";
import type { AgentEventEnvelope } from "../../../api/agent-session";
import {
  CONNECTED_APP_TOOLS,
  rememberAppIdentities,
  resetAppDirectoryForTests,
} from "../../../lib/connected-app-tools";
import { LiveActivityCard } from "../LiveActivityCard";

afterEach(resetAppDirectoryForTests);

describe("LiveActivityCard", () => {
  test("a long plan keeps the step under way in view", () => {
    const todos = Array.from({ length: 10 }, (_, index) => ({
      content: `Step ${index + 1}`,
      status: index < 7 ? "completed" : index === 7 ? "in_progress" : "pending",
      activeForm: `Doing step ${index + 1}`,
    })) as const;
    const html = renderToString(
      <LiveActivityCard envelopes={[]} plan={{ firstEnvelopeId: "p", todos }} header={(now) => now} />,
    );
    expect(html).toContain("Step 8 of 10");
    expect(html).toContain("Doing step 8");
    expect(html).toContain("+<!-- -->4<!-- --> earlier <!-- -->steps");
    expect(html).not.toContain(">Step 4<");
    expect(html).toContain("Step 10");
    expect(html).toContain('<span class="sr-only">Now<!-- -->: </span>');
  });

  test("an app step takes its app's name as soon as the name arrives, without a new event", async () => {
    resetAppDirectoryForTests();
    const { container: host } = setupLinkedomDocument();
    const envelopes = [
      {
        id: "a",
        sessionId: "chat",
        seq: 1,
        role: "assistant",
        messageType: "tool_use",
        content: {
          type: "tool_use",
          toolName: CONNECTED_APP_TOOLS.run,
          toolUseId: "a",
          input: { tool_slug: "HACKERNEWS_GET_TOP_STORIES" },
        },
        parentId: null,
        subagentId: null,
        createdAt: new Date().toISOString(),
      },
    ] as AgentEventEnvelope[];
    const root = createRoot(host);
    try {
      await act(async () => root.render(<LiveActivityCard envelopes={envelopes} plan={null} header={(now) => now} />));
      expect(host.textContent).toContain("Using Hackernews");
      await act(async () =>
        rememberAppIdentities([{ toolkit: "hackernews", name: "Hacker News", logoUrl: "https://logos.example/hn" }]),
      );
      expect(host.textContent).toContain("Using Hacker News");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
