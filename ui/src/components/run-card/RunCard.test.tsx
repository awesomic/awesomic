import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RunSummary } from "../../api/chat-v1-types";
import { RunCard } from "./RunCard";
import { runCardDetail } from "./run-card-model";

const base: RunSummary = {
  taskId: "t",
  status: "done",
  cause: null,
  steps: 41,
  agent: { provider: "claude", model: "opus" },
  pendingQuestions: 2,
  turnAuthorId: "u",
  forYou: true,
  startedAt: "2026-01-01T00:00:00Z",
  settledAt: "2026-01-01T00:14:00Z",
  rev: 1,
};
for (const status of ["working", "needs_input", "done", "failed"] as const)
  test(`renders ${status} from summary only`, () => {
    const html = renderToStaticMarkup(<RunCard run={{ ...base, status }} onOpen={() => {}} />);
    expect(html).toContain(`data-run-status="${status}"`);
    expect(html).toContain("41 steps");
    expect(html).toContain(
      `aria-label="Open Claude Code · opus thread · ${runCardDetail({ ...base, status })} · 41 steps"`,
    );
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).not.toContain("Answer</");
  });
