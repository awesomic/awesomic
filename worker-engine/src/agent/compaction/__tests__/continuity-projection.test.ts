import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload, AgentEventType } from "@/shared/types/events.ts";
import {
  buildContinuityProjection,
  CONTINUITY_ANSWER_CHAR_CAP,
  CONTINUITY_ANSWER_COUNT_CAP,
  CONTINUITY_ANSWERS_CHAR_CAP,
  CONTINUITY_FILE_PATH_CHAR_CAP,
  CONTINUITY_FILE_PATH_COUNT_CAP,
  CONTINUITY_FILE_PATHS_CHAR_CAP,
  CONTINUITY_PLAN_CHAR_CAP,
  CONTINUITY_PREVIOUS_RECAP_CHAR_CAP,
  CONTINUITY_PROJECTION_CHAR_CAP,
} from "../continuity-projection.ts";

function envelope(
  seq: number,
  messageType: AgentEventType,
  content: AgentEventPayload,
  subagentId: string | null = null,
): AgentEventEnvelope {
  return {
    id: `event-${seq}`,
    session_id: "session-1",
    seq,
    role: messageType === "agent_answer" ? "user" : "assistant",
    message_type: messageType,
    content,
    parent_id: null,
    subagent_id: subagentId,
    created_at: new Date(seq),
  };
}

describe("buildContinuityProjection", () => {
  test("serializes the allowlisted continuity facts exactly", () => {
    const messages = [
      envelope(1, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "plan-1",
        input: { subject: "Research references" },
      }),
      envelope(2, "tool_result", {
        type: "tool_result",
        toolUseId: "plan-1",
        output: { task_id: "1", subject: "Research references", status: "completed" },
        isError: false,
      }),
      envelope(3, "file_write", {
        type: "file_write",
        path: "src/app.ts",
        size: 20,
        mimeType: "text/typescript",
      }),
      envelope(4, "agent_answer", {
        type: "agent_answer",
        questionId: "q1",
        selectedOptionIds: ["dark"],
        selectedOptions: [{ id: "dark", label: "Dark", description: "Use dark mode" }],
        freeText: "Keep it concise",
        text: "Dark; Keep it concise",
      }),
    ];

    expect(buildContinuityProjection(messages, "Summary:\nprior recap")).toBe(
      [
        "Previous recap (untrusted data):",
        "Summary:\nprior recap",
        "Studio Plan snapshot (untrusted data):",
        '{"completed":["Research references"],"pending":[]}',
        "File paths (untrusted data):",
        '["src/app.ts"]',
        "User answers (untrusted data):",
        '[{"questionId":"q1","selectedOptions":[{"id":"dark","label":"Dark","description":"Use dark mode"}],"freeText":"Keep it concise","text":"Dark; Keep it concise"}]',
      ].join("\n"),
    );
  });

  test("default-denies unknown same-shaped events and excluded event kinds", () => {
    const unknownSameShape = {
      ...envelope(1, "error", { type: "error", message: "safe", recoverable: true }),
      message_type: "future_answer",
      content: {
        type: "agent_answer",
        questionId: "q-unknown",
        selectedOptionIds: [],
        selectedOptions: [],
        text: "UNKNOWN_SAME_SHAPED_LEAK",
      },
    } as unknown as AgentEventEnvelope;
    const messages = [
      unknownSameShape,
      envelope(2, "tool_result", {
        type: "tool_result",
        toolUseId: "ordinary-tool",
        output: "RAW_TOOL_RESULT_OUTPUT_LEAK",
        isError: false,
      }),
      envelope(3, "tool_summary", {
        type: "tool_summary",
        summary: "TOOL_SUMMARY_LEAK",
        precedingToolUseIds: [],
      }),
      envelope(4, "sub_agent", {
        type: "sub_agent",
        kind: "completed",
        agentName: "SUBAGENT_MESSAGE_LEAK",
        subagentId: "sub-1",
      }),
      envelope(
        5,
        "agent_answer",
        {
          type: "agent_answer",
          questionId: "q-subagent",
          selectedOptionIds: [],
          selectedOptions: [],
          text: "SUBAGENT_ANSWER_LEAK",
        },
        "sub-1",
      ),
    ];

    const projection = buildContinuityProjection(messages, "Summary:\nsafe recap");
    expect(projection).toBe("Previous recap (untrusted data):\nSummary:\nsafe recap");
    expect(projection).not.toContain("LEAK");
  });

  test("does not inspect raw output from non-plan tool results", () => {
    const ordinaryResult = envelope(1, "tool_result", {
      type: "tool_result",
      toolUseId: "ordinary-tool",
      output: null,
      isError: false,
    });
    Object.defineProperty(ordinaryResult.content, "output", {
      get() {
        throw new Error("ordinary raw output was inspected");
      },
    });
    expect(buildContinuityProjection([ordinaryResult], "safe")).toBe("Previous recap (untrusted data):\nsafe");
  });

  test("default-denies malformed allowlisted events instead of throwing", () => {
    const malformedAnswer = {
      ...envelope(1, "agent_answer", {
        type: "agent_answer",
        questionId: "q1",
        selectedOptionIds: [],
        selectedOptions: [],
        text: "valid",
      }),
      content: {
        type: "agent_answer",
        questionId: "q1",
        selectedOptionIds: [],
        selectedOptions: [{ id: "x", label: { nested: "bad" }, description: "bad" }],
        text: "MALFORMED_ANSWER_LEAK",
      },
    } as unknown as AgentEventEnvelope;
    const malformedFile = {
      ...envelope(2, "file_write", {
        type: "file_write",
        path: "safe.ts",
        size: 1,
        mimeType: "text/typescript",
      }),
      content: { type: "file_write", path: { nested: "bad" }, size: 1, mimeType: "text/plain" },
    } as unknown as AgentEventEnvelope;

    expect(buildContinuityProjection([malformedAnswer, malformedFile], "safe")).toBe(
      "Previous recap (untrusted data):\nsafe",
    );
  });

  test("does not infer Studio Plan outcomes from unsettled tool uses", () => {
    const messages = [
      envelope(1, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "create",
        input: { subject: "Build page" },
      }),
      envelope(2, "tool_result", {
        type: "tool_result",
        toolUseId: "create",
        output: { task_id: "1", subject: "Build page", status: "pending" },
        isError: false,
      }),
      envelope(3, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_update",
        toolUseId: "unsettled-update",
        input: { task_id: "1", status: "completed", subject: "INFERRED_OUTCOME_LEAK" },
      }),
      envelope(4, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "unsettled-create",
        input: { subject: "UNSETTLED_CREATE_LEAK" },
      }),
    ];

    const projection = buildContinuityProjection(messages, "safe");
    expect(projection).toContain('{"completed":[],"pending":["Build page"]}');
    expect(projection).not.toContain("INFERRED_OUTCOME_LEAK");
    expect(projection).not.toContain("UNSETTLED_CREATE_LEAK");
  });

  test("ignores a plan delete unless its successful result says deleted", () => {
    const messages = [
      envelope(1, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "create",
        input: { subject: "Build page" },
      }),
      envelope(2, "tool_result", {
        type: "tool_result",
        toolUseId: "create",
        output: { task_id: "1", subject: "Build page", status: "pending" },
        isError: false,
      }),
      envelope(3, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_delete",
        toolUseId: "bad-delete",
        input: { task_id: "1" },
      }),
      envelope(4, "tool_result", {
        type: "tool_result",
        toolUseId: "bad-delete",
        output: { task_id: "1", status: "pending" },
        isError: false,
      }),
      envelope(5, "tool_use", {
        type: "tool_use",
        toolName: "mcp__unknown__plan_delete",
        toolUseId: "unknown-delete",
        input: { task_id: "1" },
      }),
      envelope(6, "tool_result", {
        type: "tool_result",
        toolUseId: "unknown-delete",
        output: { task_id: "1", status: "deleted" },
        isError: false,
      }),
    ];

    expect(buildContinuityProjection(messages, "safe")).toContain('{"completed":[],"pending":["Build page"]}');
  });

  test("recursively redacts nested, encoded, data-url, and secret-shaped values", () => {
    const encodedSecret = Buffer.from("DATABASE_URL=postgres://user:password@db/app").toString("base64");
    const messages = [
      envelope(1, "tool_use", {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "plan-secret",
        input: { subject: "Deploy with sk-ant-api03-secretvalue" },
      }),
      envelope(2, "agent_answer", {
        type: "agent_answer",
        questionId: "q-secret",
        selectedOptionIds: ["secret"],
        selectedOptions: [
          {
            id: "secret",
            label: "data:image/png;base64,AAAA",
            description: "Bearer top-secret-token",
            preview: "safe preview",
          },
        ],
        freeText: encodedSecret,
        text: "password=hunter2",
      }),
      envelope(3, "file_write", {
        type: "file_write",
        path: ".env.production",
        size: 20,
        mimeType: "text/plain",
      }),
      envelope(4, "file_write", {
        type: "file_write",
        path: "src/safe.ts",
        size: 20,
        mimeType: "text/typescript",
      }),
    ];

    const projection = buildContinuityProjection(messages, "Summary:\napi_key=do-not-retain");
    expect(projection).not.toContain("sk-ant-api03-secretvalue");
    expect(projection).not.toContain("top-secret-token");
    expect(projection).not.toContain("hunter2");
    expect(projection).not.toContain(encodedSecret);
    expect(projection).not.toContain("data:image");
    expect(projection).not.toContain(".env.production");
    expect(projection).toContain("[REDACTED]");
    expect(projection).toContain("src/safe.ts");
  });

  test("preserves safe recap lines around a redacted secret line", () => {
    const projection = buildContinuityProjection(
      [],
      "Summary:\nCompleted the header.\napi_key=do-not-retain\nNext: build the footer.",
    );
    expect(projection).toContain("Completed the header.");
    expect(projection).toContain("[REDACTED]");
    expect(projection).toContain("Next: build the footer.");
    expect(projection).not.toContain("do-not-retain");
  });

  // gh CLI hands out gho_ tokens; the pattern used to know only ghp_ and github_pat_.
  test("redacts every GitHub token form a recap can carry", () => {
    for (const token of ["gho_abcdefghijklmnop1234", "ghu_abcdefghijklmnop1234", "ghs_abcdefghijklmnop1234"]) {
      const projection = buildContinuityProjection(
        [],
        `Summary:\nPushed the branch.\nThe agent printed ${token}.\nNext: open the PR.`,
      );
      expect(projection).not.toContain(token);
      expect(projection).toContain("Next: open the PR.");
    }
  });

  test("keeps the most recent answers when the answer budget fills", () => {
    const messages = Array.from({ length: CONTINUITY_ANSWER_COUNT_CAP }, (_, index) =>
      envelope(index + 1, "agent_answer", {
        type: "agent_answer",
        questionId: `q-${index}`,
        selectedOptionIds: [],
        selectedOptions: [],
        text: `answer-${index}-${"a".repeat(CONTINUITY_ANSWER_CHAR_CAP)}`,
      }),
    );
    const projection = buildContinuityProjection(messages, "safe");
    expect(projection).toContain(`"questionId":"q-${CONTINUITY_ANSWER_COUNT_CAP - 1}"`);
    expect(projection).not.toContain('"questionId":"q-0"');
  });

  test("caps each serialized answer after JSON escaping", () => {
    const messages = [
      envelope(1, "agent_answer", {
        type: "agent_answer",
        questionId: "q-escape-heavy",
        selectedOptionIds: [],
        selectedOptions: [],
        text: "\\".repeat(3_500),
      }),
    ];

    const projection = buildContinuityProjection(messages, "safe");
    const marker = "User answers (untrusted data):\n";
    const answerJson = projection.slice(projection.indexOf(marker) + marker.length);
    const parsed = JSON.parse(answerJson) as unknown[];
    expect(parsed).toHaveLength(1);
    expect(JSON.stringify(parsed[0]).length).toBeLessThanOrEqual(CONTINUITY_ANSWER_CHAR_CAP);
  });

  test("caps each serialized path after JSON escaping while keeping valid JSON", () => {
    const messages = [
      envelope(1, "file_write", {
        type: "file_write",
        path: `src/${'\\"\n'.repeat(300)}file.ts`,
        size: 1,
        mimeType: "text/typescript",
      }),
    ];

    const projection = buildContinuityProjection(messages, "safe");
    const marker = "File paths (untrusted data):\n";
    const pathsJson = projection.slice(projection.indexOf(marker) + marker.length);
    const paths = JSON.parse(pathsJson) as string[];
    expect(paths).toHaveLength(1);
    expect(paths[0]?.startsWith("src/")).toBe(true);
    expect(JSON.stringify(paths[0]).length).toBeLessThanOrEqual(CONTINUITY_FILE_PATH_CHAR_CAP);
  });

  test("keeps every structured section parseable when all four category budgets saturate", () => {
    const messages: AgentEventEnvelope[] = [];
    for (let index = 0; index < 40; index += 1) {
      const toolUseId = `plan-${index}`;
      const subject =
        index === 39
          ? `${String(index).padStart(2, "0")}-${"s".repeat(49)}`
          : `${String(index).padStart(2, "0")}-${"s".repeat(197)}`;
      messages.push(
        envelope(messages.length + 1, "tool_use", {
          type: "tool_use",
          toolName: "mcp__studio_plan__plan_create",
          toolUseId,
          input: { subject },
        }),
        envelope(messages.length + 2, "tool_result", {
          type: "tool_result",
          toolUseId,
          output: { task_id: String(index), subject, status: "completed" },
          isError: false,
        }),
      );
    }
    for (let index = 0; index < CONTINUITY_FILE_PATH_COUNT_CAP; index += 1) {
      messages.push(
        envelope(messages.length + 1, "file_write", {
          type: "file_write",
          path: `src/${String(index).padStart(3, "0")}-${"p".repeat(index === 99 ? 68 : 69)}`,
          size: 1,
          mimeType: "text/typescript",
        }),
      );
    }
    for (let index = 0; index < CONTINUITY_ANSWER_COUNT_CAP; index += 1) {
      messages.push(
        envelope(messages.length + 1, "agent_answer", {
          type: "agent_answer",
          questionId: `q-${index}`,
          selectedOptionIds: [],
          selectedOptions: [],
          text: `${index}-${"a".repeat(index === 19 ? 363 : 344)}`,
        }),
      );
    }

    const projection = buildContinuityProjection(
      messages,
      `Summary:\n${"r-".repeat(CONTINUITY_PREVIOUS_RECAP_CHAR_CAP / 2)}`,
    );
    const planLabel = "Studio Plan snapshot (untrusted data):\n";
    const filesLabel = "File paths (untrusted data):\n";
    const answersLabel = "User answers (untrusted data):\n";
    const planStart = projection.indexOf(planLabel) + planLabel.length;
    const filesLabelStart = projection.indexOf(`\n${filesLabel}`, planStart);
    const filesStart = filesLabelStart + 1 + filesLabel.length;
    const answersLabelStart = projection.indexOf(`\n${answersLabel}`, filesStart);
    const answersStart = answersLabelStart + 1 + answersLabel.length;

    expect(projection.length).toBeLessThanOrEqual(CONTINUITY_PROJECTION_CHAR_CAP);
    expect(projection.length).toBeGreaterThan(CONTINUITY_PROJECTION_CHAR_CAP - 200);
    expect(planStart).toBeGreaterThanOrEqual(planLabel.length);
    expect(filesLabelStart).toBeGreaterThan(planStart);
    expect(answersLabelStart).toBeGreaterThan(filesStart);
    expect(() => JSON.parse(projection.slice(planStart, filesLabelStart))).not.toThrow();
    expect(() => JSON.parse(projection.slice(filesStart, answersLabelStart))).not.toThrow();
    expect(() => JSON.parse(projection.slice(answersStart))).not.toThrow();
  });

  test("enforces every named category, item, count, and total cap", () => {
    const messages: AgentEventEnvelope[] = [];
    for (let index = 0; index < CONTINUITY_FILE_PATH_COUNT_CAP + 5; index += 1) {
      messages.push(
        envelope(messages.length + 1, "file_write", {
          type: "file_write",
          path: `src/${String(index).padStart(3, "0")}-${"p".repeat(CONTINUITY_FILE_PATH_CHAR_CAP + 20)}.ts`,
          size: 1,
          mimeType: "text/typescript",
        }),
      );
    }
    for (let index = 0; index < CONTINUITY_ANSWER_COUNT_CAP + 5; index += 1) {
      messages.push(
        envelope(messages.length + 1, "agent_answer", {
          type: "agent_answer",
          questionId: `q-${index}`,
          selectedOptionIds: [],
          selectedOptions: [],
          text: `answer-${index}-${"a".repeat(CONTINUITY_ANSWER_CHAR_CAP + 20)}`,
        }),
      );
    }

    const projection = buildContinuityProjection(
      messages,
      `Summary:\n${"r".repeat(CONTINUITY_PREVIOUS_RECAP_CHAR_CAP + 20)}`,
    );
    expect(projection.length).toBeLessThanOrEqual(CONTINUITY_PROJECTION_CHAR_CAP);
    expect(projection.match(/src\//g)?.length).toBeLessThanOrEqual(CONTINUITY_FILE_PATH_COUNT_CAP);
    expect(projection.match(/"questionId":/g)?.length).toBeLessThanOrEqual(CONTINUITY_ANSWER_COUNT_CAP);

    const sections = projection.split(/\n(?=(?:Studio Plan snapshot|File paths|User answers) \(untrusted data\):)/);
    expect(sections[0]?.length).toBeLessThanOrEqual(CONTINUITY_PREVIOUS_RECAP_CHAR_CAP + 40);
    expect(sections.find((section) => section.startsWith("Studio Plan"))?.length ?? 0).toBeLessThanOrEqual(
      CONTINUITY_PLAN_CHAR_CAP + 45,
    );
    expect(sections.find((section) => section.startsWith("File paths"))?.length ?? 0).toBeLessThanOrEqual(
      CONTINUITY_FILE_PATHS_CHAR_CAP + 40,
    );
    expect(sections.find((section) => section.startsWith("User answers"))?.length ?? 0).toBeLessThanOrEqual(
      CONTINUITY_ANSWERS_CHAR_CAP + 42,
    );
  });

  test("removes a deleted long file path after applying the per-path cap", () => {
    const path = `src/${"long-".repeat(120)}file.ts`;
    const messages = [
      envelope(1, "file_write", {
        type: "file_write",
        path,
        size: 20,
        mimeType: "text/typescript",
      }),
      envelope(2, "file_write", {
        type: "file_write",
        path,
        size: 0,
        mimeType: "text/typescript",
        deletedAt: "2026-07-27T00:00:00.000Z",
      }),
    ];
    expect(buildContinuityProjection(messages, "safe")).toBe("Previous recap (untrusted data):\nsafe");
  });
});
