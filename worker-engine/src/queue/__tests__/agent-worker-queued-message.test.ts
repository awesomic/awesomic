import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { QueryFn } from "../../agent/loop.ts";
import type { PromptAttachment } from "../../agent/prompt-attachments.ts";
import type { VideoSelectionContext } from "../../agent/video-selection-context.ts";
import type { AgentTurnJobPayload } from "../agent-worker.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  assistantText,
  initMsg,
  installAgentWorkerEnvBaseline,
  mockQuery,
  resultSuccess,
} from "./agent-worker-test-fixtures.ts";
import {
  createAgentWorker,
  fakeBus,
  fakeQueue,
  fakeStore,
  installAgentWorkerTestHooks,
  MESSAGE_ID,
  payloadJob,
  SESSION_ID,
  TASK_ID,
  USER_ID,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();
installAgentWorkerEnvBaseline();

describe("createAgentWorker", () => {
  test("persists queued user message when the queued turn starts", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => {
        throw new Error("queued prompt should not resolve from agent_messages before it is persisted");
      },
      queryFn: mockQuery([initMsg("sdk-XYZ"), assistantText("queued response"), resultSuccess("sdk-XYZ")]),
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        queuedUserMessage: "follow up",
        queuedUserAuthor: {
          id: USER_ID,
          email: "riley@example.test",
          name: "Riley Smith",
          avatarUrl: `/api/users/${USER_ID}/avatar?v=1`,
        },
        queuedUserSkills: [{ id: "skill-1", slug: "artifact-planning", name: "Artifact Planning", insertAt: 7 }],
        requestedProvider: "claude",
        requestedModel: "claude-sonnet-5",
        routingReason: "cursor_unavailable",
        model: "claude-sonnet-5",
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(s.messages[0]).toMatchObject({
      id: MESSAGE_ID,
      session_id: SESSION_ID,
      seq: 1,
      role: "user",
      message_type: "message",
      content: {
        type: "message",
        role: "user",
        text: "follow up",
        author: {
          id: USER_ID,
          email: "riley@example.test",
          name: "Riley Smith",
          avatarUrl: `/api/users/${USER_ID}/avatar?v=1`,
        },
        skills: [{ id: "skill-1", slug: "artifact-planning", name: "Artifact Planning", insertAt: 7 }],
        executionContext: {
          provider: "claude",
          model: "claude-sonnet-5",
          requestedProvider: "claude",
          requestedModel: "claude-sonnet-5",
          routingReason: "cursor_unavailable",
          acceptedResponseQueued: true,
        },
      },
    });
    expect(b.published[0]?.id).toBe(MESSAGE_ID);
    expect(s.messages.some((env) => env.content.type === "message" && env.content.text === "queued response")).toBe(
      true,
    );
    expect(s.statusHistory).toEqual(["running", "idle"]);
  });

  test("a project-chat post queued behind a busy turn writes its labeled note first, and the agent reads its origin", async () => {
    const s = fakeStore("codex");
    const b = fakeBus();
    const q = fakeQueue();
    const prompts: unknown[] = [];
    const replies = [initMsg("sdk-handoff"), assistantText("on it"), resultSuccess("sdk-handoff")];
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => {
        throw new Error("queued prompt should come from the queued project-chat post");
      },
      queryFn: (params) => {
        prompts.push(params.prompt);
        return mockQuery(replies)(params);
      },
      authorizeQueuedAgentPost: async () => true,
      pollMs: 5,
    });
    const agentPost = {
      sourceTaskId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      sourceTitle: "Brand",
      sourceMessageId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      destinationTurnId: MESSAGE_ID,
      requestedBy: { id: USER_ID, name: "Riley" },
    };

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        queuedUserMessage: "Use navy.",
        queuedUserAuthor: { id: USER_ID, email: "riley@example.test", name: "Riley", avatarUrl: null },
        queuedAgentPost: agentPost,
        projectChatDeliveryDepth: 1,
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    // The note people read comes first, then the turn's input row under the queued id.
    expect(s.messages[0]).toMatchObject({
      role: "assistant",
      seq: 1,
      content: { type: "message", role: "assistant", text: "Use navy.", agentPost },
    });
    expect(s.messages[1]).toMatchObject({
      id: MESSAGE_ID,
      seq: 2,
      role: "user",
      content: { text: "Use navy.", projectChatDeliveryDepth: 1 },
    });
    expect(b.published.slice(0, 2).map((envelope) => envelope.role)).toEqual(["assistant", "user"]);
    expect(JSON.stringify(prompts)).toContain('the agent of the project chat \\"Brand\\", at Riley\'s request');
    expect(s.messages.some((env) => env.content.type === "message" && env.content.text === "on it")).toBe(true);
  });

  for (const [name, queuedAgentPost, authorize] of [
    [
      "the requester lost access to the target before pickup",
      {
        sourceTaskId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        sourceTitle: "Brand",
        sourceMessageId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        destinationTurnId: MESSAGE_ID,
        requestedBy: { id: USER_ID, name: "Riley" },
      },
      async () => false,
    ],
    ["its origin does not name its own turn", { sourceTitle: "Brand", destinationTurnId: "another-turn" }, undefined],
  ] as const) {
    test(`a queued project-chat post is dropped, not written or run, when ${name}`, async () => {
      const s = fakeStore("codex");
      s.session.requested_model = "gpt-6.1-sol";
      const b = fakeBus();
      const q = fakeQueue();
      let providerCalls = 0;
      const judged: unknown[] = [];
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "unused",
        queryFn: (params) => {
          providerCalls += 1;
          return mockQuery([initMsg("sdk-dropped"), assistantText("ok"), resultSuccess("sdk-dropped")])(params);
        },
        ...(authorize
          ? {
              authorizeQueuedAgentPost: async (input: { route: unknown }) => {
                judged.push(input.route);
                return authorize();
              },
            }
          : {}),
        pollMs: 5,
      });
      q.manager.enqueue(
        payloadJob({
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          messageId: MESSAGE_ID,
          queuedUserMessage: "Use navy.",
          queuedUserAuthor: { id: USER_ID, email: "", name: "Riley", avatarUrl: null },
          queuedAgentPost,
          projectChatDeliveryDepth: 1,
        }),
      );
      worker.start();
      await waitFor(() => worker.processed >= 1, 2000);
      await worker.stop();

      expect(s.messages).toHaveLength(0);
      expect(providerCalls).toBe(0);
      // The check is handed the session this job runs, as the worker loaded it.
      if (authorize) expect(judged).toEqual([{ provider: "codex", requested_model: "gpt-6.1-sol" }]);
    });
  }

  test("a queued project-chat post is judged on the model pinned on its job, not the session's newer one", async () => {
    const s = fakeStore("codex");
    // A user turn after the post moved the session to another model.
    s.session.requested_model = "gpt-6.1-sol";
    const b = fakeBus();
    const q = fakeQueue();
    const judged: unknown[] = [];
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "unused",
      queryFn: mockQuery([initMsg("sdk-pinned"), assistantText("ok"), resultSuccess("sdk-pinned")]),
      authorizeQueuedAgentPost: async (input: { route: unknown }) => {
        judged.push(input.route);
        return false;
      },
      pollMs: 5,
    });
    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        model: "gpt-5.5",
        queuedUserMessage: "Use navy.",
        queuedUserAuthor: { id: USER_ID, email: "", name: "Riley", avatarUrl: null },
        queuedAgentPost: {
          sourceTaskId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          sourceTitle: "Brand",
          sourceMessageId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          destinationTurnId: MESSAGE_ID,
          requestedBy: { id: USER_ID, name: "Riley" },
        },
        projectChatDeliveryDepth: 1,
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    // The turn would run the pinned model (`payload.model` wins), so that is the one judged.
    expect(judged).toEqual([{ provider: "codex", requested_model: "gpt-5.5" }]);
  });

  test("runs a project-chat queued message using the destination session route", async () => {
    const s = fakeStore("codex");
    const b = fakeBus();
    const q = fakeQueue();
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => {
        throw new Error("queued prompt should come from the persisted project-chat message");
      },
      queryFn: mockQuery([
        initMsg("sdk-project-chat"),
        assistantText("destination reply"),
        resultSuccess("sdk-project-chat"),
      ]),
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        queuedUserMessage: "Decision from the source chat: blue.",
        queuedUserAuthor: { id: USER_ID, email: "", name: "A teammate", avatarUrl: null },
        projectChatDeliveryDepth: 1,
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(s.messages[0]).toMatchObject({
      id: MESSAGE_ID,
      role: "user",
      content: {
        type: "message",
        role: "user",
        text: "Decision from the source chat: blue.",
        author: { id: USER_ID, email: "", name: "A teammate", avatarUrl: null },
        projectChatDeliveryDepth: 1,
        executionContext: {
          provider: "codex",
          acceptedResponseQueued: true,
        },
      },
    });
    expect(s.messages[0]?.content).not.toHaveProperty("executionContext.requestedProvider");
    expect(s.messages.some((env) => env.content.type === "message" && env.content.text === "destination reply")).toBe(
      true,
    );
    expect(s.statusHistory).toEqual(["running", "idle"]);
  });

  test("rejects missing queued user author before persistence", async () => {
    const attachment: PromptAttachment = {
      type: "file",
      fileId: "file-1",
      name: "brief.pdf",
      mimeType: "application/pdf",
      workspacePath: ".studio/refs/project-files/file-1-brief.pdf",
    };
    for (const queued of [{ queuedUserMessage: "follow up" }, { queuedUserAttachments: [attachment] }] satisfies Array<
      Pick<AgentTurnJobPayload, "queuedUserMessage" | "queuedUserAttachments">
    >) {
      const s = fakeStore();
      const b = fakeBus();
      const q = fakeQueue();
      let providerCalls = 0;
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "",
        queryFn: (input) => {
          providerCalls += 1;
          return mockQuery([])(input);
        },
        pollMs: 5,
      });

      q.manager.enqueue(
        payloadJob({
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          messageId: MESSAGE_ID,
          ...queued,
        }),
      );
      worker.start();
      await waitFor(() => q.nacked.length >= 1, 2000);
      await worker.stop();

      expect(s.messages.some((message) => message.role === "user")).toBe(false);
      expect(b.published.some((message) => message.role === "user")).toBe(false);
      expect(providerCalls).toBe(0);
    }
  });

  test("reuses an already persisted authored user message when queuedUserAuthor is absent", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const author = {
      id: USER_ID,
      email: "riley@example.test",
      name: "Riley Smith",
      avatarUrl: `/api/users/${USER_ID}/avatar?v=1`,
    };
    s.messages.push({
      id: MESSAGE_ID,
      session_id: SESSION_ID,
      seq: 1,
      role: "user",
      message_type: "message",
      content: {
        type: "message",
        role: "user",
        text: "follow up",
        author,
      },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => {
        throw new Error("queued prompt should not resolve from agent_messages before it is persisted");
      },
      queryFn: mockQuery([initMsg("sdk-XYZ"), assistantText("queued response"), resultSuccess("sdk-XYZ")]),
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        queuedUserMessage: "follow up",
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    const userMessages = s.messages.filter((message) => message.role === "user" && message.id === MESSAGE_ID);
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]).toMatchObject({
      content: {
        type: "message",
        role: "user",
        text: "follow up",
        author,
      },
    });
    expect(b.published.some((message) => message.id === MESSAGE_ID)).toBe(false);
    expect(s.messages.some((env) => env.content.type === "message" && env.content.text === "queued response")).toBe(
      true,
    );
    expect(s.statusHistory).toEqual(["running", "idle"]);
  });

  test("rejects malformed queued Studio media authority before persistence", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "",
      queryFn: mockQuery([]),
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        queuedUserMessage: "follow up",
        queuedUserAuthor: {
          id: USER_ID,
          email: "riley@example.test",
          name: "Riley Smith",
          avatarUrl: null,
        },
        studioMediaPolicy: { kind: "forged" } as never,
      }),
    );
    worker.start();
    await waitFor(() => q.nacked.length >= 1, 2000);
    await worker.stop();

    expect(s.messages.some((message) => message.role === "user")).toBe(false);
    expect(b.published.some((message) => message.role === "user")).toBe(false);
  });

  test("rejects partial or contradictory queued route receipts before persistence", async () => {
    for (const payload of [
      { requestedProvider: "claude" as const },
      {
        requestedProvider: "claude" as const,
        requestedModel: "claude-sonnet-5",
        routingReason: "cursor" as const,
        model: "claude-sonnet-5",
      },
    ]) {
      const s = fakeStore();
      const b = fakeBus();
      const q = fakeQueue();
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "",
        queryFn: mockQuery([]),
        pollMs: 5,
      });

      q.manager.enqueue(
        payloadJob({
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          messageId: MESSAGE_ID,
          queuedUserMessage: "follow up",
          queuedUserAuthor: {
            id: USER_ID,
            email: "riley@example.test",
            name: "Riley Smith",
            avatarUrl: null,
          },
          ...payload,
        }),
      );
      worker.start();
      await waitFor(() => q.nacked.length >= 1, 2000);
      await worker.stop();

      expect(s.messages.some((message) => message.role === "user")).toBe(false);
      expect(b.published.some((message) => message.role === "user")).toBe(false);
    }
  });

  test("preserves queued content and placement before adding provider-only markers", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const attachment: PromptAttachment = {
      type: "file",
      fileId: "file-1",
      name: "brief.pdf",
      mimeType: "application/pdf",
      workspacePath: ".studio/refs/project-files/file-1-brief.pdf",
      insertAt: 9,
    };
    let seenPrompt = "";
    const queryFn: QueryFn = (params) => {
      seenPrompt = typeof params.prompt === "string" ? params.prompt : "";
      async function* gen(): AsyncIterable<SDKMessage> {
        yield initMsg("sdk-XYZ");
        yield assistantText("queued response");
        yield resultSuccess("sdk-XYZ");
      }
      return gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => {
        throw new Error("queued prompt should not resolve from agent_messages before it is persisted");
      },
      queryFn,
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        queuedUserMessage: "  before after  ",
        queuedUserAuthor: {
          id: USER_ID,
          email: "riley@example.test",
          name: "Riley Smith",
          avatarUrl: null,
        },
        queuedUserAttachments: [attachment],
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(s.messages[0]).toMatchObject({
      id: MESSAGE_ID,
      content: {
        type: "message",
        role: "user",
        text: "  before after  ",
        attachments: [attachment],
      },
    });
    expect(b.published[0]?.id).toBe(MESSAGE_ID);
    expect(b.published[0]?.content).toMatchObject({ text: "  before after  ", attachments: [attachment] });
    expect(seenPrompt).toContain("<user_request>\n  before [Attachment 1]after  \n</user_request>");
    expect(s.statusHistory).toEqual(["running", "idle"]);
  });

  test("persists queued video context and injects it into the SDK prompt", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const videoContext = {
      videoProjectId: "11111111-2222-4333-8444-555555555555",
      nodeId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      nodeType: "video_generation" as const,
    };
    let seenPrompt = "";
    const seenRuntimeVideoContexts: VideoSelectionContext[] = [];
    const queryFn: QueryFn = (params) => {
      seenPrompt = typeof params.prompt === "string" ? params.prompt : "";
      async function* gen(): AsyncIterable<SDKMessage> {
        yield initMsg();
        yield resultSuccess();
      }
      return gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => {
        throw new Error("queued prompt should not resolve from agent_messages before it is persisted");
      },
      resolvePromptVideoContext: async () => {
        throw new Error("queued video context should not resolve from agent_messages");
      },
      resolveVideoStudioEnabled: async () => true,
      resolveRuntimeConfig: async (input) => {
        if (input.videoContext) seenRuntimeVideoContexts.push(input.videoContext);
        return {
          provider: "claude",
          allowedTools: [
            "mcp__video_studio__inspect_video_studio_project",
            "mcp__video_studio__preview_video_studio_composition",
            "mcp__video_studio__save_video_studio_composition",
            "mcp__video_studio__preview_video_studio_edit",
            "mcp__video_studio__apply_video_studio_edit",
            "mcp__video_studio__run_video_studio_node",
            "mcp__video_studio__export_video_studio_sequence",
          ],
          mcpServers: {
            video_studio: {
              type: "stdio",
              command: "bun",
              args: ["run", "src/tools/mcp-video-studio.ts"],
              alwaysLoad: true,
            },
          },
        };
      },
      queryFn,
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        queuedUserMessage: "make the intro shot longer",
        queuedUserAuthor: {
          id: USER_ID,
          email: "riley@example.test",
          name: "Riley Smith",
          avatarUrl: null,
        },
        queuedVideoContext: videoContext,
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(s.messages[0]).toMatchObject({
      id: MESSAGE_ID,
      content: { type: "message", role: "user", text: "make the intro shot longer", videoContext },
    });
    expect(seenPrompt).toContain("Native Video Studio canvas mode (system-owned routing):");
    expect(seenPrompt).toContain(videoContext.videoProjectId);
    expect(seenPrompt).toContain("mcp__video_studio__save_video_studio_composition");
    expect(seenRuntimeVideoContexts).toEqual([videoContext]);
  });

  test("persists queued artifact context and injects one sanitized block into the SDK prompt", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const artifactContext = {
      bundleRoot: "decks/sales",
      activeFile: "decks/sales/slides/slide-01/index.html",
    };
    let seenPrompt = "";
    const queryFn: QueryFn = (params) => {
      seenPrompt = typeof params.prompt === "string" ? params.prompt : "";
      async function* gen(): AsyncIterable<SDKMessage> {
        yield initMsg();
        yield resultSuccess();
      }
      return gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => {
        throw new Error("queued prompt should not resolve from agent_messages before it is persisted");
      },
      resolvePromptArtifactContext: async () => {
        throw new Error("queued artifact context should not resolve from agent_messages");
      },
      resolveRuntimeConfig: async () => ({
        provider: "claude",
        allowedTools: [],
        mcpServers: {},
      }),
      queryFn,
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        queuedUserMessage: "update this slide",
        queuedUserAuthor: {
          id: USER_ID,
          email: "riley@example.test",
          name: "Riley Smith",
          avatarUrl: null,
        },
        queuedArtifactContext: artifactContext,
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(s.messages[0]).toMatchObject({
      id: MESSAGE_ID,
      content: { type: "message", role: "user", text: "update this slide", artifactContext },
    });
    expect(seenPrompt.match(/Current artifact context:/g)).toHaveLength(1);
    expect(seenPrompt).toContain(
      'The user currently has the artifact bundle at "decks/sales" open, viewing "decks/sales/slides/slide-01/index.html".',
    );
  });

  test("resolves persisted artifact context for non-queued turns and injects it once", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const artifactContext = {
      bundleRoot: "decks/sales",
      activeFile: "decks/sales/slides/slide-02/index.html",
    };
    let seenPrompt = "";
    let artifactContextResolutions = 0;
    const queryFn: QueryFn = (params) => {
      seenPrompt = typeof params.prompt === "string" ? params.prompt : "";
      async function* gen(): AsyncIterable<SDKMessage> {
        yield initMsg();
        yield resultSuccess();
      }
      return gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "update the current slide",
      resolvePromptArtifactContext: async () => {
        artifactContextResolutions += 1;
        return artifactContext;
      },
      resolveRuntimeConfig: async () => ({
        provider: "claude",
        allowedTools: [],
        mcpServers: {},
      }),
      queryFn,
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(artifactContextResolutions).toBe(1);
    expect(seenPrompt.match(/Current artifact context:/g)).toHaveLength(1);
    expect(seenPrompt).toContain(
      'The user currently has the artifact bundle at "decks/sales" open, viewing "decks/sales/slides/slide-02/index.html".',
    );
  });

  test("resolves the persisted video context for non-queued turns and injects it into the SDK prompt", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let seenPrompt = "";
    const queryFn: QueryFn = (params) => {
      seenPrompt = typeof params.prompt === "string" ? params.prompt : "";
      async function* gen(): AsyncIterable<SDKMessage> {
        yield initMsg();
        yield resultSuccess();
      }
      return gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "swap the second take",
      resolvePromptVideoContext: async () => ({ videoProjectId: "11111111-2222-4333-8444-555555555555" }),
      resolveVideoStudioEnabled: async () => true,
      queryFn,
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(seenPrompt).toContain("Native Video Studio canvas mode (system-owned routing):");
    expect(seenPrompt).toContain("11111111-2222-4333-8444-555555555555");
  });

  for (const [label, seam] of [
    ["the switch is off", { resolveVideoStudioEnabled: async () => false }],
    ["no switch reader is wired (fails closed)", {}],
  ] as const) {
    test(`drops a persisted video selection and tells the runtime Video Studio is off when ${label}`, async () => {
      const s = fakeStore();
      const b = fakeBus();
      const q = fakeQueue();
      let seenPrompt = "";
      const seenRuntime: Array<{ videoContext: unknown; videoStudioEnabled: unknown }> = [];
      const queryFn: QueryFn = (params) => {
        seenPrompt = typeof params.prompt === "string" ? params.prompt : "";
        async function* gen(): AsyncIterable<SDKMessage> {
          yield initMsg();
          yield resultSuccess();
        }
        return gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
      };
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "swap the second take",
        resolvePromptVideoContext: async () => ({ videoProjectId: "11111111-2222-4333-8444-555555555555" }),
        resolveRuntimeConfig: async (input) => {
          seenRuntime.push({ videoContext: input.videoContext ?? null, videoStudioEnabled: input.videoStudioEnabled });
          return { provider: "claude", allowedTools: [] };
        },
        ...seam,
        queryFn,
        pollMs: 5,
      });

      q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
      worker.start();
      await waitFor(() => worker.processed >= 1, 2000);
      await worker.stop();

      expect(seenPrompt).not.toContain("Native Video Studio canvas mode");
      expect(seenPrompt).not.toContain("11111111-2222-4333-8444-555555555555");
      expect(seenRuntime).toEqual([{ videoContext: null, videoStudioEnabled: false }]);
    });
  }
});
