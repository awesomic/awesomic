import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { LastRequestsTable } from "../LastRequestsTable";

describe("LastRequestsTable", () => {
  test("renders tool status without request contents", () => {
    const html = renderToString(
      <MemoryRouter>
        <LastRequestsTable
          items={[
            {
              at: "2026-10-16T12:00:00.000Z",
              toolSlug: "notion-search",
              status: "failed",
              errorCode: "rate_limited",
              durationMs: 420,
              sessionId: "session-1",
              projectId: null,
              taskId: "chat/1",
            },
          ]}
        />
      </MemoryRouter>,
    );
    expect(html).toContain("notion-search");
    expect(html).toContain("Failed · rate_limited");
    expect(html).toContain('href="/tasks/chat%2F1"');
    expect(html).toContain("Open chat");
    expect(html).not.toContain("arguments");
  });

  test("keeps activity without an authorized task as plain text", () => {
    const html = renderToString(
      <LastRequestsTable
        items={[
          {
            at: "2026-10-16T12:00:00.000Z",
            toolSlug: "notion-search",
            status: "ok",
            errorCode: null,
            durationMs: 120,
            sessionId: "private-session",
            projectId: "private-project",
            taskId: null,
          },
        ]}
      />,
    );
    expect(html).toContain("Chat unavailable");
    expect(html).not.toContain("href=");
    expect(html).not.toContain("private-session");
    expect(html).not.toContain("private-project");
  });

  test("renders an em dash when a failed request has no duration", () => {
    const html = renderToString(
      <LastRequestsTable
        items={[
          {
            at: "2026-10-16T12:00:00.000Z",
            toolSlug: "notion-search",
            status: "failed",
            errorCode: "provider_error",
            durationMs: null,
            sessionId: null,
            projectId: null,
            taskId: null,
          },
        ]}
      />,
    );
    expect(html).toContain("—");
    expect(html).not.toContain("null ms");
  });

  test("renders an empty state", () => {
    expect(renderToString(<LastRequestsTable items={[]} />)).toContain("No requests yet");
  });
});
