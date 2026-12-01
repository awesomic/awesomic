import { describe, expect, test } from "bun:test";
import {
  DECLARATIVE_WEB_PUSH_MAGIC,
  PUSH_TASK_TITLE_MAX_CODE_POINTS,
  renderTaskSettlementPayload,
} from "../task-settlement-payload.ts";

describe("renderTaskSettlementPayload", () => {
  test("renders fixed event copy, truncates by code point, and builds the L4 task route", () => {
    const taskId = "task / private";
    const payload = JSON.parse(
      renderTaskSettlementPayload({
        taskId,
        taskTitle: "🙂".repeat(PUSH_TASK_TITLE_MAX_CODE_POINTS + 10),
        outcome: "needs_input",
        hidePreview: false,
        publicAppUrl: "https://studio.example.com",
      }),
    ) as {
      web_push: number;
      notification: { title: string; body: string; navigate: string };
      title: string;
      body: string;
      route: string;
    };
    expect(payload.web_push).toBe(DECLARATIVE_WEB_PUSH_MAGIC);
    expect(payload.notification).toEqual({
      title: payload.title,
      body: payload.body,
      navigate: payload.route,
    });
    expect(Array.from(payload.title)).toHaveLength(PUSH_TASK_TITLE_MAX_CODE_POINTS);
    expect(payload.title.endsWith("…")).toBe(true);
    expect(payload.body).toBe("Your task needs input.");
    expect(payload.route).toBe("https://studio.example.com/tasks/task%20%2F%20private");
  });

  test.each([
    "needs_input",
    "failed",
    "finished",
  ] as const)("private %s payload omits title/event/content/capability sentinels", (outcome) => {
    const payload = renderTaskSettlementPayload({
      taskId: "raw-task-id",
      taskTitle: "private task title",
      outcome,
      hidePreview: true,
      publicAppUrl: "https://studio.example.com",
    });
    const visible = JSON.parse(payload) as {
      web_push: number;
      notification: { title: string; body: string; navigate: string };
      title: string;
      body: string;
      route: string;
    };
    expect(visible).toEqual({
      web_push: 8030,
      notification: {
        title: "Awesomic",
        body: "Your task has an update.",
        navigate: "https://studio.example.com/tasks/raw-task-id",
      },
      title: "Awesomic",
      body: "Your task has an update.",
      route: "https://studio.example.com/tasks/raw-task-id",
    });
    expect(`${visible.title} ${visible.body}`).not.toContain("private task title");
    expect(`${visible.title} ${visible.body}`).not.toContain(outcome);
    expect(payload).not.toContain("endpoint-secret");
    expect(payload).not.toContain("chat-secret");
    expect(payload).not.toContain("tool-secret");
  });
});
