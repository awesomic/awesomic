import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload, AgentSessionStatus } from "../../api/agent-session";
import { buildTurnWorkPreviews, collectMentionedAppNames } from "../turn-work-preview";

function env(
  seq: number,
  content: AgentEventPayload,
  options: { parentId?: string | null; subagentId?: string | null } = {},
): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "message" ? content.role : content.type === "tool_result" ? "tool" : "system",
    messageType: content.type,
    content,
    parentId: options.parentId ?? null,
    subagentId: options.subagentId ?? null,
    createdAt: new Date(Date.UTC(2026, 6, 27, 7, 0, 0, seq)).toISOString(),
  };
}

function user(seq: number, text = "Build it"): AgentEventEnvelope {
  return env(seq, { type: "message", role: "user", text });
}

function lifecycle(seq: number, status: AgentSessionStatus, failureStreak?: "reset" | "continued"): AgentEventEnvelope {
  return env(seq, { type: "lifecycle", status, ...(failureStreak ? { failureStreak } : {}) });
}

function tool(seq: number, toolName: string, toolUseId = `tool-${seq}`): AgentEventEnvelope {
  return env(seq, { type: "tool_use", toolName, toolUseId, input: { path: `file-${seq}.tsx` } });
}

function toolResult(seq: number, toolEnvelope: AgentEventEnvelope, output: string): AgentEventEnvelope {
  if (toolEnvelope.content.type !== "tool_use") throw new Error("tool result fixture requires a tool use");
  return env(
    seq,
    {
      type: "tool_result",
      toolUseId: toolEnvelope.content.toolUseId,
      output,
      isError: false,
    },
    { parentId: toolEnvelope.id },
  );
}

describe("buildTurnWorkPreviews", () => {
  test("F1: anchors one stable preview id to the root user turn while live envelopes append", () => {
    const initial = [user(1), lifecycle(2, "running"), env(3, { type: "thinking", text: "Reviewing files." })];
    const next = [...initial, tool(4, "Read"), tool(5, "Grep")];

    expect(buildTurnWorkPreviews(initial)).toHaveLength(1);
    expect(buildTurnWorkPreviews(initial)[0]?.id).toBe("work-preview:env-1");
    expect(buildTurnWorkPreviews(next)[0]?.id).toBe("work-preview:env-1");
    expect(buildTurnWorkPreviews(next)[0]?.rootUserEnvelopeId).toBe("env-1");
    expect(buildTurnWorkPreviews(next)[0]?.startedAtMs).toBe(Date.parse(initial[0]?.createdAt ?? ""));
    expect(buildTurnWorkPreviews(next)[0]?.durationMs).toBeNull();
  });

  test("keeps a lifecycle-only accepted turn stable when it completes without tools or thinking", () => {
    const live = buildTurnWorkPreviews([user(1), lifecycle(2, "queued")]);
    const completed = buildTurnWorkPreviews([
      user(1),
      lifecycle(2, "queued"),
      env(3, { type: "message", role: "assistant", text: "Done" }),
      lifecycle(4, "idle"),
    ]);

    expect(live[0]?.id).toBe("work-preview:env-1");
    expect(completed[0]?.id).toBe(live[0]?.id);
    expect(completed[0]?.status).toBe("completed");
    expect(completed[0]?.summaryText).toBe("Work completed");
  });

  test("projects unfinished background work while running and only a cleanup notice after the turn ends", () => {
    const started = env(3, {
      type: "sub_agent",
      kind: "started",
      subagentId: "background-build",
      agentName: "Build the preview",
    });
    const running = buildTurnWorkPreviews([user(1), lifecycle(2, "running"), started])[0];
    const ended = buildTurnWorkPreviews([
      user(1),
      lifecycle(2, "running"),
      started,
      lifecycle(4, "awaiting_user", "reset"),
    ])[0];

    expect(running?.reportedBackgroundWork.activeTasks.map((task) => task.description)).toEqual(["Build the preview"]);
    expect(running?.reportedBackgroundWork.stoppedAtTurnEnd).toBeNull();
    expect(ended?.reportedBackgroundWork.activeTasks).toEqual([]);
    expect(ended?.reportedBackgroundWork.stoppedAtTurnEnd?.envelope.id).toBe("env-4");
    expect(ended?.consequentialEnvelopes).toContain(started);
  });

  test("a provider_limit error lifecycle does not leave a working preview", () => {
    const previews = buildTurnWorkPreviews([
      user(1),
      env(2, {
        type: "lifecycle",
        status: "error",
        authSource: "user_subscription",
        provider: "codex",
        errorCode: "provider_limit",
      }),
    ]);

    expect(previews).toHaveLength(1);
    expect(previews[0]?.status).not.toBe("working");
  });

  test("does not synthesize work for ordinary user-assistant history or a session-wide idle fallback", () => {
    const history = [user(1), env(2, { type: "message", role: "assistant", text: "Hello" })];

    expect(buildTurnWorkPreviews(history)).toEqual([]);
    expect(buildTurnWorkPreviews(history, { resolvedCurrentStatus: "idle" })).toEqual([]);
    expect(buildTurnWorkPreviews([user(1)], { resolvedCurrentStatus: "running" })[0]?.status).toBe("working");
  });

  test("lets the centralized resolved status override stale lifecycle only on the current turn", () => {
    const previews = buildTurnWorkPreviews(
      [
        user(1, "Earlier turn"),
        env(2, { type: "error", message: "Earlier turn failed", recoverable: true }),
        lifecycle(3, "error"),
        user(4, "Current turn"),
        lifecycle(5, "running"),
      ],
      { resolvedCurrentStatus: "idle" },
    );

    expect(previews[0]?.status).toBe("attention");
    expect(previews[1]?.status).toBe("completed");
    expect(previews[1]?.announcement.stateText).toBe("Completed");
  });

  test("does not let an unresolved null status erase a truthful transcript lifecycle", () => {
    const preview = buildTurnWorkPreviews([user(1), lifecycle(2, "interrupted")], {
      resolvedCurrentStatus: null,
    })[0];

    expect(preview?.status).toBe("stopped");
    expect(preview?.announcement.stateText).toBe("Stopped");
  });

  test("shows a turn a Studio update cut off as interrupted, not as the user's Stop", () => {
    const [updated] = buildTurnWorkPreviews([
      user(1),
      env(2, { type: "lifecycle", status: "interrupted", interruptReason: "worker_restart" }),
    ]);
    const [stopped] = buildTurnWorkPreviews([user(1), lifecycle(2, "interrupted")]);

    expect(updated?.status).toBe("interrupted");
    expect(updated?.announcement.stateText).toBe("Interrupted");
    expect(updated?.summaryText).toBe(
      "Interrupted by a Studio update. If Studio does not continue on its own, send your message again.",
    );
    expect(updated?.durationMs).not.toBeNull();
    expect(stopped?.status).toBe("stopped");
    expect(stopped?.summaryText).toBe("Work stopped");
  });

  test("shows a turn its project computer restarted under as interrupted, in its own words", () => {
    const [restarted] = buildTurnWorkPreviews([
      user(1),
      env(2, { type: "lifecycle", status: "interrupted", interruptReason: "project_vm_session_limit" }),
    ]);
    const [unnamed] = buildTurnWorkPreviews([
      user(1),
      env(2, { type: "lifecycle", status: "interrupted", interruptReason: "unknown" }),
    ]);

    expect(restarted?.status).toBe("interrupted");
    expect(restarted?.summaryText).toBe(
      "Interrupted when the project computer restarted. If Studio does not continue on its own, send your message again.",
    );
    expect(unnamed?.status).toBe("interrupted");
    expect(unnamed?.summaryText).toBe(
      "Interrupted by Studio. If Studio does not continue on its own, send your message again.",
    );
  });

  test("a Stop pressed after a Studio update still reads as the user's Stop", () => {
    const [preview] = buildTurnWorkPreviews([
      user(1),
      env(2, { type: "lifecycle", status: "interrupted", interruptReason: "worker_restart" }),
      lifecycle(3, "interrupted"),
    ]);

    expect(preview?.status).toBe("stopped");
  });

  test("trusts the seq-ordered store precondition and never defensively reorders input", () => {
    const previews = buildTurnWorkPreviews([user(10), tool(12, "Bash"), tool(11, "Write"), lifecycle(13, "running")]);

    expect(previews[0]?.consequentialEnvelopes.map((envelope) => envelope.id)).toEqual(["env-12", "env-11"]);
  });

  test("F3: groups only known routine tools and caps the collapsed summary at three categories", () => {
    const previews = buildTurnWorkPreviews([
      user(1),
      tool(2, "Read"),
      tool(3, "readToolCall"),
      tool(4, "Grep"),
      tool(5, "WebFetch"),
      tool(6, "Glob"),
      lifecycle(7, "running"),
    ]);
    const preview = previews[0];

    expect(preview?.routineGroups.map(({ category, count }) => [category, count])).toEqual([
      ["read", 2],
      ["search", 1],
      ["fetch", 1],
      ["glob", 1],
    ]);
    expect(preview?.summaryText).toContain("1 more activity");
  });

  test("F4: preserves consequential commands, writes, questions, assets, and unknown tools in order", () => {
    const previews = buildTurnWorkPreviews([
      user(1),
      tool(2, "Bash"),
      tool(3, "Write"),
      env(4, { type: "error", message: "Command failed", recoverable: true }),
      env(5, {
        type: "agent_question",
        questionId: "q-1",
        header: "Choose direction",
        question: "Which direction?",
        options: [],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      }),
      tool(6, "mcp__imagegen__generate_image"),
      tool(7, "vendor__mystery_action"),
      lifecycle(8, "awaiting_user"),
    ]);

    expect(previews[0]?.consequentialEnvelopes.map((envelope) => envelope.id)).toEqual([
      "env-2",
      "env-3",
      "env-5",
      "env-6",
      "env-7",
    ]);
    expect(previews[0]?.status).toBe("waiting");
  });

  test("promotes a failed routine tool to consequential without hiding its result", () => {
    const read = tool(2, "Read", "read-1");
    const result = env(
      3,
      { type: "tool_result", toolUseId: "read-1", output: "permission denied", isError: true },
      { parentId: read.id },
    );
    const preview = buildTurnWorkPreviews([user(1), read, result, lifecycle(4, "error")])[0];

    expect(preview?.routineGroups).toEqual([]);
    expect(preview?.consequentialEnvelopes.map((envelope) => envelope.id)).toEqual(["env-2"]);
    expect(preview?.status).toBe("attention");
    expect(preview?.announcement).toEqual({
      stateKey: "work-preview:env-1:attention",
      stateText: "",
      blockingText: null,
      blockingEventId: "env-2",
    });
  });

  test("lets a later terminal lifecycle complete a turn after an earlier recoverable error", () => {
    const preview = buildTurnWorkPreviews([
      user(1),
      env(2, { type: "error", message: "First attempt failed", recoverable: true }),
      lifecycle(3, "running"),
      tool(4, "Read"),
      lifecycle(5, "idle"),
    ])[0];

    expect(preview?.status).toBe("completed");
    expect(preview?.durationMs).toBe(4);
    expect(preview?.announcement).toMatchObject({
      stateText: "Completed",
      blockingText: null,
      blockingEventId: null,
    });
    expect(preview?.consequentialEnvelopes.map((envelope) => envelope.id)).not.toContain("env-2");
  });

  test("clears a matching pending question after its answer in replay", () => {
    const preview = buildTurnWorkPreviews([
      user(1),
      env(2, {
        type: "agent_question",
        questionId: "q-1",
        header: "Choose direction",
        question: "Which direction?",
        options: [],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      }),
      env(3, {
        type: "agent_answer",
        questionId: "q-1",
        selectedOptionIds: [],
        selectedOptions: [],
        freeText: "Continue",
        text: "Continue",
      }),
      lifecycle(4, "idle"),
    ])[0];

    expect(preview?.status).toBe("completed");
    expect(preview?.announcement.stateText).toBe("Completed");
  });

  test("does not keep a stale question waiting after a newer user turn", () => {
    const previews = buildTurnWorkPreviews([
      user(1),
      env(2, {
        type: "agent_question",
        questionId: "q-1",
        header: "Choose direction",
        question: "Which direction?",
        options: [],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      }),
      lifecycle(3, "interrupted"),
      user(4, "Actually, do this instead"),
      lifecycle(5, "running"),
    ]);

    expect(previews[0]?.status).toBe("stopped");
    expect(previews[1]?.status).toBe("working");
  });

  test("keeps an errored subagent lifecycle individually consequential", () => {
    const preview = buildTurnWorkPreviews([
      user(1),
      env(2, {
        type: "sub_agent",
        kind: "errored",
        agentName: "Reviewer",
        subagentId: "child-1",
      }),
      lifecycle(3, "running"),
    ])[0];

    expect(preview?.consequentialEnvelopes.map((envelope) => envelope.id)).toEqual(["env-2"]);
    expect(preview?.status).toBe("attention");
  });

  test("F5: maps live, blocking, attention, stopped, and completed turns to human states", () => {
    const cases: Array<[AgentSessionStatus, string]> = [
      ["running", "working"],
      ["awaiting_user", "waiting"],
      ["error", "attention"],
      ["interrupted", "stopped"],
      ["idle", "completed"],
    ];

    for (const [status, expected] of cases) {
      const preview = buildTurnWorkPreviews([
        user(1),
        env(2, { type: "thinking", text: "Reviewing files." }),
        lifecycle(3, status),
      ])[0];
      expect(preview?.status).toBe(expected);
      expect(preview?.live).toBe(expected === "working");
    }
  });

  test("a command that failed mid-turn flags attention but keeps the turn live until it ends", () => {
    const command = tool(2, "Bash");
    const failed = env(
      3,
      { type: "tool_result", toolUseId: "tool-2", output: "exit 1", isError: true },
      { parentId: command.id },
    );
    const running = buildTurnWorkPreviews([user(1), lifecycle(2, "running"), command, failed])[0];
    expect(running?.status).toBe("attention");
    expect(running?.live).toBe(true);

    for (const end of ["queued", "error", "idle", "interrupted"] as const) {
      const preview = buildTurnWorkPreviews([user(1), command, failed, lifecycle(4, end)])[0];
      expect(preview?.live).toBe(end === "queued");
    }
    const answered = buildTurnWorkPreviews([user(1), command, failed, user(5, "Next")])[0];
    expect(answered?.live).toBe(false);
  });

  test("derives the same final preview from incremental live input and stored replay", () => {
    const transcript = [
      user(1),
      lifecycle(2, "running"),
      env(3, { type: "thinking", text: "Review" }),
      env(4, { type: "thinking", text: "ing the files." }),
      tool(5, "Read"),
      tool(6, "Bash"),
      env(7, { type: "message", role: "assistant", text: "Done." }),
      lifecycle(8, "idle"),
    ];
    let live = buildTurnWorkPreviews(transcript.slice(0, 1));
    for (let index = 2; index <= transcript.length; index += 1) {
      live = buildTurnWorkPreviews(transcript.slice(0, index));
    }

    expect(live).toEqual(buildTurnWorkPreviews(transcript));
  });

  test("uses a nonempty root assistant message as completed narration authority for the exact production canary", () => {
    const productionPhrase =
      'wanting to see "Now I\'ll" in the diary final, but it might be okay for my commentary. I’ll double-check that.';
    const readOne = tool(6, "readToolCall", "read-1");
    const readTwo = tool(8, "read_file", "read-2");
    const readThree = tool(10, "Read", "read-3");
    const glob = tool(12, "globToolCall", "glob-1");
    const shell = env(14, {
      type: "tool_use",
      toolName: "shellToolCall",
      toolUseId: "shell-1",
      input: { command: "pwd" },
    });
    const transcript = [
      user(1, "Inspect only the requested paths"),
      lifecycle(2, "running"),
      env(3, { type: "thinking", text: "I’ll inspect only the requested files and report what I find." }),
      env(4, { type: "thinking", text: productionPhrase }),
      env(5, {
        type: "message",
        role: "assistant",
        text: "I’m reading only the requested paths, scanning Markdown once, and running `pwd`.",
      }),
      readOne,
      toolResult(7, readOne, "first file"),
      readTwo,
      toolResult(9, readTwo, "second file"),
      readThree,
      toolResult(11, readThree, "third file"),
      glob,
      toolResult(13, glob, "README.md"),
      shell,
      toolResult(15, shell, "/workspace"),
      env(16, {
        type: "message",
        role: "assistant",
        text: "Done. I reviewed the three requested files, scanned Markdown once, and confirmed the workspace path.",
      }),
      lifecycle(17, "idle"),
    ];

    const livePreview = buildTurnWorkPreviews(transcript.slice(0, 4))[0];
    const livePreviewWithAssistant = buildTurnWorkPreviews(transcript.slice(0, 6))[0];
    const completedPreview = buildTurnWorkPreviews(transcript)[0];
    let incrementalPreview = buildTurnWorkPreviews(transcript.slice(0, 1));
    for (let index = 2; index <= transcript.length; index += 1) {
      incrementalPreview = buildTurnWorkPreviews(transcript.slice(0, index));
    }

    expect(livePreview?.narration?.text).toBe(productionPhrase);
    expect(livePreviewWithAssistant?.status).toBe("working");
    expect(livePreviewWithAssistant?.narration?.text).toBe(productionPhrase);
    expect(completedPreview?.narration).toBeNull();
    expect(completedPreview).toMatchObject({
      status: "completed",
      summaryText: "Reviewed 3 files · Scanned files 1 time · Ran 1 command",
      durationMs: 16,
      announcement: {
        stateText: "Completed",
        blockingText: null,
        blockingEventId: null,
      },
    });
    expect(completedPreview?.routineGroups.map(({ category, count }) => [category, count])).toEqual([
      ["read", 3],
      ["glob", 1],
    ]);
    expect(completedPreview?.consequentialEnvelopes.map((envelope) => envelope.id)).toEqual(["env-14"]);
    expect(completedPreview?.consumedEnvelopeIds).toEqual([
      "env-3",
      "env-4",
      "env-6",
      "env-7",
      "env-8",
      "env-9",
      "env-10",
      "env-11",
      "env-12",
      "env-13",
      "env-14",
      "env-15",
    ]);
    expect(completedPreview?.evidenceRevision).toBe(
      "env-6:env-7:ok|env-8:env-9:ok|env-10:env-11:ok|env-12:env-13:ok|env-14:env-15:ok",
    );
    expect(incrementalPreview).toEqual([completedPreview]);
  });

  test("keeps completed narration fallback for lifecycle-only and empty assistant output without changing status", () => {
    const narration = env(3, { type: "thinking", text: "Useful bounded narration." });
    const lifecycleOnly = buildTurnWorkPreviews([user(1), lifecycle(2, "running"), narration, lifecycle(4, "idle")])[0];
    const emptyAssistant = buildTurnWorkPreviews([
      user(1),
      lifecycle(2, "running"),
      narration,
      env(4, { type: "message", role: "assistant", text: "" }),
      lifecycle(5, "idle"),
    ])[0];
    const whitespaceAssistantCompletion = buildTurnWorkPreviews([
      user(1),
      narration,
      env(4, { type: "message", role: "assistant", text: " \n\t " }),
    ])[0];

    expect(lifecycleOnly?.status).toBe("completed");
    expect(lifecycleOnly?.narration?.text).toBe("Useful bounded narration.");
    expect(emptyAssistant?.status).toBe("completed");
    expect(emptyAssistant?.narration?.text).toBe("Useful bounded narration.");
    expect(whitespaceAssistantCompletion?.status).toBe("completed");
    expect(whitespaceAssistantCompletion?.narration?.text).toBe("Useful bounded narration.");
  });

  test("keeps narration for non-completed terminal states even when assistant output exists", () => {
    for (const status of ["awaiting_user", "interrupted", "error"] as const) {
      const preview = buildTurnWorkPreviews([
        user(1),
        env(2, { type: "thinking", text: "Current bounded narration." }),
        env(3, { type: "message", role: "assistant", text: "A user-facing update." }),
        lifecycle(4, status),
      ])[0];

      expect(preview?.narration?.text).toBe("Current bounded narration.");
    }
  });

  test("keeps equivalent Claude, Codex, OpenCode, and Cursor aliases in provider-neutral categories", () => {
    const aliases = ["Read", "read_file", "readToolCall", "mcp__quality__read_file"];
    const previews = buildTurnWorkPreviews([user(1), ...aliases.map((alias, index) => tool(index + 2, alias))]);

    expect(previews[0]?.routineGroups).toHaveLength(1);
    expect(previews[0]?.routineGroups[0]).toMatchObject({ category: "read", count: aliases.length });
  });

  test("handles a 5,032-fragment and 269-tool Cursor-shaped turn as one bounded preview", () => {
    const fragments = Array.from({ length: 5_032 }, (_, index) =>
      env(index + 3, {
        type: "thinking",
        text: index === 5_031 ? "Reviewing the project is complete." : ".",
      }),
    );
    const aliases = ["Read", "Grep", "WebFetch", "Glob"] as const;
    const tools = Array.from({ length: 269 }, (_, index) =>
      tool(fragments.length + index + 3, aliases[index % aliases.length] ?? "Read"),
    );
    const previews = buildTurnWorkPreviews([
      user(1),
      lifecycle(2, "running"),
      ...fragments,
      ...tools,
      lifecycle(6_000, "idle"),
    ]);
    const preview = previews[0];

    expect(previews).toHaveLength(1);
    expect(preview?.id).toBe("work-preview:env-1");
    expect(preview?.routineGroups.reduce((total, group) => total + group.count, 0)).toBe(269);
    expect(preview?.narration?.text).toBe("Reviewing the project is complete.");
    expect(preview?.narration?.text.length).toBeLessThanOrEqual(8_192);
    expect(preview?.status).toBe("completed");
  });

  test("keeps subagent reasoning out of the root narration while the turn's Summary owns it", () => {
    const childThinking = env(3, { type: "thinking", text: "Child private chain" }, { subagentId: "child-1" });
    const preview = buildTurnWorkPreviews([
      user(1),
      env(2, { type: "thinking", text: "Root narration." }),
      childThinking,
      lifecycle(4, "running"),
    ])[0];

    expect(preview?.narration?.text).toBe("Root narration.");
    expect(preview?.consumedEnvelopeIds).toContain(childThinking.id);
  });

  describe("subagent work", () => {
    function child(seq: number, content: AgentEventPayload, subagentId = "toolu_task"): AgentEventEnvelope {
      return env(seq, content, { subagentId });
    }

    test("folds a Claude Task subagent's work into the turn without steering its state", () => {
      const childTool = child(4, { type: "tool_use", toolName: "Bash", toolUseId: "child-bash", input: {} });
      const childFailure = child(5, { type: "tool_result", toolUseId: "child-bash", output: "boom", isError: true });
      const childWork = [
        child(3, { type: "message", role: "user", text: "Map the config paths" }),
        childTool,
        childFailure,
        child(6, { type: "thinking", text: "Grepping the sandbox." }),
        child(7, { type: "message", role: "assistant", text: "Found three readers." }),
        child(8, { type: "error", message: "child hiccup", recoverable: true }),
      ];
      const preview = buildTurnWorkPreviews([
        user(1),
        env(2, { type: "thinking", text: "Root narration." }),
        ...childWork,
        lifecycle(9, "running"),
      ])[0];

      expect(preview?.consumedEnvelopeIds).toEqual(expect.arrayContaining(childWork.map((envelope) => envelope.id)));
      expect(preview?.status).toBe("working");
      expect(preview?.narration?.text).toBe("Root narration.");
      expect(preview?.summaryText).toBe("Getting the work ready");
      expect(preview?.consequentialEnvelopes).toEqual([]);
    });

    test("keeps a file a subagent wrote as the turn's file card", () => {
      const childWrite = child(3, {
        type: "file_write",
        path: "docs/rename.md",
        size: 12,
        mimeType: "text/markdown",
        subagentId: "toolu_task",
      });
      const preview = buildTurnWorkPreviews([user(1), childWrite, lifecycle(4, "running")])[0];

      expect(preview?.consumedEnvelopeIds).toContain(childWrite.id);
      expect(preview?.consequentialEnvelopes.map((envelope) => envelope.id)).toEqual([childWrite.id]);
      expect(preview?.summaryText).toBe("Updated 1 file");
    });

    test("leaves a subagent's question in the chat", () => {
      const question = child(3, {
        type: "agent_question",
        questionId: "q-1",
        header: "Choose direction",
        question: "Which direction?",
        options: [],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      });
      const preview = buildTurnWorkPreviews([user(1), question, lifecycle(4, "running")])[0];

      expect(preview?.consumedEnvelopeIds).not.toContain(question.id);
    });

    test("leaves Fusion participants to their own chat timeline", () => {
      const fusionWork = [
        child(3, { type: "thinking", text: "Codex reading.", subagentId: "codex-a" }, "codex-a"),
        child(4, { type: "tool_use", toolName: "Read", toolUseId: "codex-read", input: {} }, "codex-a"),
        child(
          5,
          { type: "file_write", path: "a.ts", size: 1, mimeType: "text/plain", subagentId: "claude-a" },
          "claude-a",
        ),
      ];
      const preview = buildTurnWorkPreviews([user(1), ...fusionWork, lifecycle(6, "running")])[0];

      for (const envelope of fusionWork) expect(preview?.consumedEnvelopeIds).not.toContain(envelope.id);
      expect(preview?.consequentialEnvelopes).toEqual([]);
    });
  });

  describe("installed app attribution", () => {
    function userWithApps(seq: number): AgentEventEnvelope {
      return env(seq, {
        type: "message",
        role: "user",
        text: "Weather?",
        apps: [{ installationId: "install-1", slug: "qa-weather", displayName: "QA Weather" }],
      });
    }

    test("attributes a custom app call to the mentioned app's display name", () => {
      const [preview] = buildTurnWorkPreviews([userWithApps(1), tool(2, "mcp__tool_qa_weather__get_weather")]);

      expect(preview?.summaryText).toBe("Used QA Weather");
    });

    test("falls back to the humanized slug when the app was not mentioned", () => {
      const [preview] = buildTurnWorkPreviews([user(1), tool(2, "mcp__tool_qa_weather__get_weather")]);

      expect(preview?.summaryText).toBe("Used Qa Weather");
    });

    test("folds unclassified tools into one other-tools part", () => {
      const [preview] = buildTurnWorkPreviews([
        user(1),
        tool(2, "vendor__mystery_action"),
        tool(3, "mcp__quality__score_html"),
        tool(4, "mcp__tool_qa_weather__get_weather"),
      ]);

      expect(preview?.summaryText).toBe("Used 2 other tools · Used Qa Weather");
    });

    test("collects every attached app in the transcript for tool cards", () => {
      const names = collectMentionedAppNames([user(1), userWithApps(2), tool(3, "mcp__tool_qa_weather__get_weather")]);

      expect([...names]).toEqual([["tool_qa_weather", "QA Weather"]]);
    });

    test("counts every call to one app as one part, whatever tools it used", () => {
      const [preview] = buildTurnWorkPreviews([
        userWithApps(1),
        tool(2, "mcp__tool_qa_weather__get_weather"),
        tool(3, "mcp__tool_qa_weather__get_weather"),
        tool(4, "mcp__tool_qa_weather__get_forecast"),
        tool(5, "Bash"),
      ]);

      expect(preview?.summaryText).toBe("Used QA Weather ×3 · Ran 1 command");
    });

    test("summarizes a Claude-style app call as the app alone", () => {
      const [preview] = buildTurnWorkPreviews([userWithApps(1), tool(2, "mcp__tool_qa_weather__get_weather")]);

      expect(preview?.summaryText).toBe("Used QA Weather");
    });

    test("folds Cursor's tool lookup into the app without counting it as a call", () => {
      const [preview] = buildTurnWorkPreviews([
        userWithApps(1),
        env(2, {
          type: "tool_use",
          toolName: "getMcpToolsToolCall",
          toolUseId: "lookup-1",
          input: { server: "tool_qa_weather" },
        }),
        tool(3, "mcp__tool_qa_weather__get_weather"),
      ]);

      expect(preview?.summaryText).toBe("Used QA Weather");
    });

    test("says an app was only checked when the turn looked up its tools without calling one", () => {
      const [preview] = buildTurnWorkPreviews([
        userWithApps(1),
        env(2, {
          type: "tool_use",
          toolName: "getMcpToolsToolCall",
          toolUseId: "lookup-1",
          input: { server: "tool_qa_weather" },
        }),
      ]);

      expect(preview?.summaryText).toBe("Checked QA Weather");
    });

    test("names an app attached in an earlier turn, as the tool cards do", () => {
      const previews = buildTurnWorkPreviews([
        userWithApps(1),
        lifecycle(2, "idle"),
        user(3, "Again"),
        tool(4, "mcp__tool_qa_weather__get_weather"),
      ]);

      expect(previews.at(-1)?.summaryText).toBe("Used QA Weather");
    });
  });

  describe("file cards", () => {
    function fileWrite(seq: number, path: string, size: number, deletedAt: string | null = null): AgentEventEnvelope {
      return env(seq, { type: "file_write", path, size, mimeType: "text/html", deletedAt });
    }

    test("keeps one card per file — the latest write — when a turn writes the same file three times", () => {
      const [preview] = buildTurnWorkPreviews([
        user(1),
        fileWrite(2, "index.html", 100),
        fileWrite(3, "styles.css", 40),
        fileWrite(4, "index.html", 200),
        fileWrite(5, "index.html", 300),
        env(6, { type: "message", role: "assistant", text: "Done" }),
        lifecycle(7, "idle"),
      ]);

      const cards = preview?.consequentialEnvelopes.flatMap((envelope) =>
        envelope.content.type === "file_write" ? [[envelope.content.path, envelope.content.size]] : [],
      );
      expect(cards).toEqual([
        ["styles.css", 40],
        ["index.html", 300],
      ]);
      expect(preview?.summaryText).toBe("Updated 2 files");
      // Superseded writes stay owned by the turn, so they never fall out into the transcript.
      expect(preview?.consumedEnvelopeIds).toEqual(["env-2", "env-3", "env-4", "env-5"]);
    });

    test("a write followed by a delete leaves only the deleted card", () => {
      const [preview] = buildTurnWorkPreviews([
        user(1),
        fileWrite(2, "draft.html", 120),
        fileWrite(3, "draft.html", 0, "2026-07-27T07:00:00.003Z"),
        lifecycle(4, "idle"),
      ]);

      expect(preview?.consequentialEnvelopes.map((envelope) => envelope.id)).toEqual(["env-3"]);
      expect(preview?.summaryText).toBe("Updated 1 file");
    });
  });
});
