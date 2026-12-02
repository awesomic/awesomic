import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AGENT_TURN_FAILURE_CAUSES, WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX } from "@/shared/types/events.ts";
import { INSTANT_READ_MAX_CHARS } from "../instant-read.ts";
import { sanitizeTaskConversationError } from "../public-agent-envelope.ts";
import {
  countsTowardConversationPage,
  serializeTaskConversationRow,
  TASK_CONVERSATION_AGENT_POST_TITLE_MAX_LENGTH,
  TASK_CONVERSATION_AUTHOR_AVATAR_URL_MAX_LENGTH,
  TASK_CONVERSATION_AUTHOR_NAME_MAX_LENGTH,
} from "../task-conversation-display.ts";
import type { TaskConversationRow } from "../task-conversation-query.ts";

const sessionId = randomUUID();
const sessionCreatedAt = new Date("2026-07-20T10:00:00.000Z");

function row(messageType: string, content: unknown, override: Partial<TaskConversationRow> = {}): TaskConversationRow {
  return {
    id: randomUUID(),
    sessionId,
    sessionCreatedAt,
    epochIndex: 2,
    seq: 7,
    role: "assistant",
    messageType,
    content,
    parentId: null,
    subagentId: null,
    createdAt: new Date("2026-07-20T10:01:00.000Z"),
    pairedToolResultContent: null,
    settlement: null,
    ...override,
  };
}

describe("task conversation display projection", () => {
  test("classifies every display kind by whether it counts toward a page", () => {
    const counted = ["message", "instant_read", "question", "file", "error", "plan_card"];
    const notCounted = ["answer", "lifecycle", "compact_marker", "model_fallback", "tool_group"];

    for (const type of counted) expect(countsTowardConversationPage({ type } as never)).toBe(true);
    for (const type of notCounted) expect(countsTowardConversationPage({ type } as never)).toBe(false);
  });

  test("projects the accepted route and Studio media funding without inferring a media charge", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "Make an image",
          executionContext: {
            provider: "cursor",
            model: "cursor/gpt-5.6-terra-high",
            requestedProvider: "codex",
            requestedModel: "gpt-5.6-terra",
            routingReason: "cursor",
            reasoningEffort: "high",
            studioMediaPolicy: { kind: "standard" },
          },
        },
        { role: "user" },
      ),
    );

    expect(projected).toMatchObject({
      type: "message",
      receipt: {
        requested_provider: "codex",
        requested_model: "gpt-5.6-terra",
        effective_provider: "cursor",
        effective_model: "cursor/gpt-5.6-terra-high",
        reasoning_effort: "high",
        reason: "cursor",
        studio_media_funding: "studio",
      },
    });
    expect(JSON.stringify(projected)).not.toContain("charge");
    expect(JSON.stringify(projected)).not.toContain("cost");
  });

  test("projects an ImageGen model only from a host-observed exact-turn occurrence", () => {
    const context = {
      type: "message",
      role: "user",
      text: "Make an image",
      executionContext: {
        provider: "cursor",
        model: "cursor/gpt-5.6-terra-high",
        imageModel: "openai/gpt-5-image",
        studioMediaPolicy: { kind: "standard" },
      },
    };
    const absent = serializeTaskConversationRow(row("message", context, { role: "user" }));
    const observed = serializeTaskConversationRow(
      row("message", context, {
        role: "user",
        hostObservedImageGen: { model: "google/gemini-3-pro-image", funding: "studio" },
      }),
    );

    expect(absent).not.toHaveProperty("receipt.host_observed_image_gen");
    expect(observed).toMatchObject({
      receipt: { host_observed_image_gen: { model: "google/gemini-3-pro-image", funding: "studio" } },
    });
    expect(JSON.stringify(observed)).not.toContain("openai/gpt-5-image");
  });

  test("keeps the default user message projection unchanged", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "Default response",
          author: {
            id: randomUUID(),
            email: "private@example.test",
            name: "Ada",
            avatarUrl: "/api/users/ada/avatar",
          },
        },
        { role: "user" },
      ),
    );

    expect(projected).toEqual({
      id: expect.any(String),
      epoch_index: 2,
      seq: 7,
      created_at: "2026-07-20T10:01:00.000Z",
      type: "message",
      source_session_id: sessionId,
      role: "user",
      text: "Default response",
      model: null,
      author_via: null,
    });
    expect(projected).not.toHaveProperty("author");
  });

  test("carries a user message's skill, app, attachment and comment chips snake_case and drops malformed ones", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "Use the brief",
          skills: [{ id: "skill-1", slug: "brand", name: "Brand", insertAt: 3 }, { slug: "missing-id" }],
          apps: [{ installationId: "install-1", slug: "linear", displayName: "Linear", secret: "x" }],
          attachments: [
            {
              type: "image",
              fileId: "file-1",
              name: "brief.png",
              mimeType: "image/png",
              workspacePath: "references/brief.png",
              mask: { fileId: "file-2", name: "mask.png", mimeType: "image/png", workspacePath: "references/mask.png" },
            },
            { type: "video", fileId: "file-3", name: "clip.mp4", mimeType: null },
          ],
          comments: [{ id: "comment-1", text: "Bigger logo", x: 10, y: 20, page: null, viewport: "desktop" }],
        },
        { role: "user" },
      ),
    );

    expect(projected).toMatchObject({
      skills: [{ id: "skill-1", slug: "brand", name: "Brand", insert_at: 3 }],
      apps: [{ installation_id: "install-1", slug: "linear", display_name: "Linear" }],
      attachments: [
        {
          type: "image",
          file_id: "file-1",
          name: "brief.png",
          mime_type: "image/png",
          workspace_path: "references/brief.png",
          mask: { file_id: "file-2", name: "mask.png", mime_type: "image/png", workspace_path: "references/mask.png" },
        },
      ],
      comments: [{ id: "comment-1", text: "Bigger logo", x: 10, y: 20, page: null, viewport: "desktop" }],
    });
    expect(JSON.stringify(projected)).not.toContain("secret");
    expect(JSON.stringify(projected)).not.toContain("missing-id");
    expect(JSON.stringify(projected)).not.toContain("clip.mp4");
  });

  test("keeps a chip whose stored insertAt is not a number, as the client schema does", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "Use these",
          skills: [{ id: "skill-1", slug: "brand", name: "Brand", insertAt: null }],
          attachments: [
            { type: "image", fileId: "file-1", name: "a.png", mimeType: "image/png", insertAt: null },
            { type: "file", fileId: "file-2", name: "b.pdf", mimeType: null, insertAt: "4" },
            // The client rejects a mask without mimeType, so the whole attachment is dropped here too.
            { type: "image", fileId: "file-3", name: "c.png", mimeType: "image/png", mask: { fileId: "m", name: "m" } },
          ],
        },
        { role: "user" },
      ),
    );

    const wire = JSON.parse(JSON.stringify(projected)) as Record<string, unknown>;
    expect(wire.skills).toEqual([{ id: "skill-1", slug: "brand", name: "Brand" }]);
    expect(wire.attachments).toEqual([
      { type: "image", file_id: "file-1", name: "a.png", mime_type: "image/png" },
      { type: "file", file_id: "file-2", name: "b.pdf", mime_type: null },
    ]);
  });

  test("carries a planned task's brief snake_case so Your brief renders after a reload, and drops a malformed one", () => {
    const brief = {
      deliverable: "landing_page",
      summary: "A playful landing page",
      outcome: "build",
      rounds: [
        {
          questions: [
            {
              id: "mainGoal",
              topic: "goal",
              header: "Goal",
              text: "What should it do?",
              kind: "choice",
              options: [{ id: "signups", label: "Get signups" }],
              allowOther: true,
            },
          ],
          answers: [{ question_id: "mainGoal", option_ids: ["signups"] }],
        },
      ],
    };
    const projected = serializeTaskConversationRow(
      row("message", { type: "message", role: "user", text: "Build it", brief }, { role: "user" }),
    );
    expect(projected).toMatchObject({
      brief: {
        deliverable: "landing_page",
        summary: "A playful landing page",
        outcome: "build",
        rounds: [
          {
            questions: [{ id: "mainGoal", options: [{ id: "signups", label: "Get signups" }], allow_other: true }],
            answers: [{ question_id: "mainGoal", option_ids: ["signups"] }],
          },
        ],
      },
    });

    const malformed = serializeTaskConversationRow(
      row(
        "message",
        { type: "message", role: "user", text: "Build it", brief: { ...brief, outcome: "maybe" } },
        {
          role: "user",
        },
      ),
    );
    expect(malformed).not.toHaveProperty("brief");
  });

  test("never puts chips on an assistant reply", () => {
    const projected = serializeTaskConversationRow(
      row("message", { type: "message", role: "assistant", text: "Done", skills: [{ id: "s", slug: "s", name: "s" }] }),
    );
    expect(projected).not.toHaveProperty("skills");
  });

  test("projects only the external client label from user-message author metadata", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "External request",
          author: { via: { grantId: randomUUID(), clientLabel: "Desktop helper" } },
        },
        { role: "user" },
      ),
    );

    expect(projected).toMatchObject({ author_via: { client_label: "Desktop helper" } });
    expect(JSON.stringify(projected)).not.toContain("grantId");
  });

  /**
   * The requested/effective pair is durable in `agent_messages.content` and has
   * never reached the browser: this serializer rebuilds the item from a field
   * list and the pair was not on it. A user who asked for Claude and had the
   * turn run on Cursor saw only the Cursor name, with nothing saying a
   * substitution had happened.
   */
  test("carries the requested and effective route on a user message", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "edit the README",
          executionContext: {
            provider: "cursor",
            model: "cursor/claude-sonnet-5-high",
            requestedProvider: "claude",
            requestedModel: "claude-sonnet-5",
            routingReason: "explicit_binding",
            reasoningEffort: "high",
          },
        },
        { role: "user" },
      ),
    );

    expect(projected).toMatchObject({
      role: "user",
      route: {
        requested_provider: "claude",
        requested_model: "claude-sonnet-5",
        effective_provider: "cursor",
        effective_model: "cursor/claude-sonnet-5-high",
        reasoning_effort: "high",
        reason: "explicit_binding",
      },
    });
  });

  test("carries the route even when nothing was substituted", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "edit the README",
          executionContext: {
            provider: "claude",
            model: "claude-sonnet-5",
            requestedProvider: "claude",
            requestedModel: "claude-sonnet-5",
            reasoningEffort: "high",
          },
        },
        { role: "user" },
      ),
    );

    expect(projected).toMatchObject({
      route: {
        requested_provider: "claude",
        requested_model: "claude-sonnet-5",
        effective_provider: "claude",
        effective_model: "claude-sonnet-5",
        reason: null,
      },
    });
  });

  /** A transcript written before Cursor-first provenance has no requested
   *  tuple. Inventing one would be the impersonation this contract exists to
   *  prevent, so the field is absent rather than guessed from the effective. */
  test("omits the route when the stored context never recorded a request", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "edit the README",
          executionContext: { provider: "claude", model: "claude-sonnet-5" },
        },
        { role: "user" },
      ),
    );

    expect(projected).not.toHaveProperty("route");
  });

  test("omits the route when the stored context is unreadable", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "edit the README",
          executionContext: { provider: "not-a-provider", requestedProvider: "claude" },
        },
        { role: "user" },
      ),
    );

    expect(projected).not.toHaveProperty("route");
    expect(projected).toMatchObject({ role: "user", text: "edit the README" });
  });

  test("never puts a route on an assistant reply", () => {
    const projected = serializeTaskConversationRow(
      row("message", {
        type: "message",
        role: "assistant",
        text: "done",
        model: "cursor/claude-sonnet-5-high",
        executionContext: {
          provider: "cursor",
          model: "cursor/claude-sonnet-5-high",
          requestedProvider: "claude",
          requestedModel: "claude-sonnet-5",
        },
      }),
    );

    expect(projected).not.toHaveProperty("route");
  });

  test("opted-in user messages expose only a bounded safe author", () => {
    const authorId = randomUUID();
    const projected = serializeTaskConversationRow(
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "Authored response",
          author: {
            id: authorId,
            email: "private@example.test",
            name: "Ada",
            avatarUrl: "/api/users/ada/avatar",
            unknown: "private",
          },
        },
        { role: "user" },
      ),
      { includeAuthor: true },
    );

    expect(projected).toMatchObject({
      type: "message",
      role: "user",
      author: {
        id: authorId,
        name: "Ada",
        avatar_url: "/api/users/ada/avatar",
      },
    });
    expect(JSON.stringify(projected)).not.toContain("private@example.test");
    expect(JSON.stringify(projected)).not.toContain("unknown");

    const nullableAvatar = serializeTaskConversationRow(
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "No avatar",
          author: { id: authorId, name: "Ada", avatarUrl: null },
        },
        { role: "user" },
      ),
      { includeAuthor: true },
    );
    expect(nullableAvatar).toMatchObject({ author: { avatar_url: null } });
  });

  test("a user message stored without an author falls back to the task creator, as the session replay does", () => {
    const creator = { id: randomUUID(), name: "Olivia", avatarUrl: null };
    const legacy = serializeTaskConversationRow(
      row("message", { type: "message", role: "user", text: "Legacy prompt" }, { role: "user", legacyAuthor: creator }),
      { includeAuthor: true },
    );
    expect(legacy).toMatchObject({ author: { id: creator.id, name: "Olivia", avatar_url: null } });

    // A recorded author, even one that no longer parses, is never replaced by the creator.
    const recorded = serializeTaskConversationRow(
      row(
        "message",
        { type: "message", role: "user", text: "Recorded", author: null },
        { role: "user", legacyAuthor: creator },
      ),
      { includeAuthor: true },
    );
    expect(recorded).toMatchObject({ author: null });
  });

  test("a detached retained author is exactly Former teammate with no recoverable identity", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        { type: "message", role: "user", text: "Shared history", author: { detached: true } },
        { role: "user" },
      ),
      { includeAuthor: true },
    );
    expect(projected).toMatchObject({
      author: { detached: true, name: "Former teammate", avatar_url: null },
    });
    expect(projected?.type).toBe("message");
    if (!projected || projected.type !== "message") throw new Error("expected a message projection");
    expect(projected.author).not.toHaveProperty("id");
    expect(projected.author).not.toHaveProperty("user_id");
    expect(projected.author).not.toHaveProperty("userId");
    expect(projected.author).not.toHaveProperty("email");
    expect(projected.author).not.toHaveProperty("profile_url");
    expect(projected.author).not.toHaveProperty("profileUrl");
  });

  test("keeps user messages with author null when persisted author data is missing or malformed", () => {
    const validAuthor = {
      id: randomUUID(),
      name: "Ada",
      avatarUrl: null,
    };
    const malformedAuthors = [
      undefined,
      { ...validAuthor, id: "not-a-uuid" },
      { ...validAuthor, name: "" },
      { ...validAuthor, name: "x".repeat(TASK_CONVERSATION_AUTHOR_NAME_MAX_LENGTH + 1) },
      { ...validAuthor, avatarUrl: "x".repeat(TASK_CONVERSATION_AUTHOR_AVATAR_URL_MAX_LENGTH + 1) },
      { id: validAuthor.id, name: validAuthor.name },
    ];

    for (const author of malformedAuthors) {
      const projected = serializeTaskConversationRow(
        row(
          "message",
          {
            type: "message",
            role: "user",
            text: "Keep this message",
            ...(author === undefined ? {} : { author }),
          },
          { role: "user" },
        ),
        { includeAuthor: true },
      );

      expect(projected).toMatchObject({
        type: "message",
        role: "user",
        text: "Keep this message",
        author: null,
      });
    }
  });

  test("never adds an author field to assistant messages", () => {
    const projected = serializeTaskConversationRow(
      row("message", {
        type: "message",
        role: "assistant",
        text: "Assistant response",
        author: { id: randomUUID(), name: "Not a user", avatarUrl: null },
      }),
      { includeAuthor: true },
    );

    expect(projected).not.toHaveProperty("author");
  });

  test("labels a note another chat's agent posted with only its bounded origin", () => {
    const sourceTaskId = randomUUID();
    const note = (sourceTitle: string) =>
      serializeTaskConversationRow(
        row("message", {
          type: "message",
          role: "assistant",
          text: "Decision: navy primary.",
          agentPost: {
            sourceTaskId,
            sourceTitle,
            sourceMessageId: randomUUID(),
            requestedBy: { id: randomUUID(), name: "Roman" },
          },
        }),
      );
    const projected = note("Brand");

    expect(projected).toMatchObject({
      agent_post: { source_chat_id: sourceTaskId, source_title: "Brand", requested_by_name: "Roman" },
    });
    expect(JSON.stringify(projected)).not.toContain("sourceMessageId");
    expect(note("B".repeat(TASK_CONVERSATION_AGENT_POST_TITLE_MAX_LENGTH + 1))).not.toHaveProperty("agent_post");
  });

  test("marks the user row Studio wrote to continue a reply it cut off, naming the cut", () => {
    const userRow = (continuation: unknown) =>
      serializeTaskConversationRow(
        row("message", { type: "message", role: "user", text: "Continue", continuation }, { role: "user" }),
      );

    expect(userRow("worker_restart")).toMatchObject({ continuation: "worker_restart" });
    expect(userRow("project_vm_session_limit")).toMatchObject({ continuation: "project_vm_session_limit" });
    expect(userRow("something_else")).not.toHaveProperty("continuation");
    expect(userRow(undefined)).not.toHaveProperty("continuation");
  });

  test("renders a malformed or user-side agent post as an ordinary message", () => {
    const malformed = serializeTaskConversationRow(
      row("message", {
        type: "message",
        role: "assistant",
        text: "Reply",
        agentPost: { sourceTaskId: "not-a-uuid", sourceTitle: "Brand" },
      }),
    );
    const onUser = serializeTaskConversationRow(
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "Hi",
          agentPost: { sourceTaskId: randomUUID(), sourceTitle: "Brand" },
        },
        { role: "user" },
      ),
    );

    expect(malformed).not.toHaveProperty("agent_post");
    expect(onUser).not.toHaveProperty("agent_post");
  });

  test("preserves assistant paths exactly in persisted messages and file events", () => {
    const projectId = "801ddd14-1111-4111-8111-111111111111";
    const root = `/vercel/sandbox/artifacts/projects/${projectId}`;
    const assistant = serializeTaskConversationRow(
      row("message", {
        type: "message",
        role: "assistant",
        text: `[Open the moved slide](${root}/deck/slide-1.html) and ${root}/src/nested/app.ts`,
      }),
    );
    const file = serializeTaskConversationRow(
      row("file_write", {
        type: "file_write",
        path: `${root}/deck/slide-1.html`,
        size: 100,
        mimeType: "text/html",
        deletedAt: null,
      }),
    );

    expect(assistant).toMatchObject({
      type: "message",
      text: `[Open the moved slide](${root}/deck/slide-1.html) and ${root}/src/nested/app.ts`,
    });
    expect(file).toMatchObject({ type: "file", path: `${root}/deck/slide-1.html` });
    expect(JSON.stringify([assistant, file])).toContain("/vercel/sandbox");
  });

  test("keeps user-authored absolute path evidence unchanged in REST conversation history", () => {
    const text = "/vercel/sandbox/artifacts/projects/801ddd14-1111-4111-8111-111111111111/example.html";
    const projected = serializeTaskConversationRow(
      row("message", { type: "message", role: "user", text }, { role: "user" }),
    );
    expect(projected).toMatchObject({ type: "message", role: "user", text });
  });

  test("keeps repeated assistant path-only lines byte-exact in REST conversation history", () => {
    const root = "/vercel/sandbox/artifacts/projects/801ddd14-1111-4111-8111-111111111111";
    const text = `${root}/src/app.ts\n/etc/passwd\n/etc/passwd\n[slug]`;
    const projected = serializeTaskConversationRow(row("message", { type: "message", role: "assistant", text }));

    expect(projected).toMatchObject({ type: "message", role: "assistant", text });
  });

  test("preserves provider-authored question paths in REST conversation history", () => {
    const root = "/vercel/sandbox/artifacts/projects/801ddd14-1111-4111-8111-111111111111";
    const projected = serializeTaskConversationRow(
      row("agent_question", {
        type: "agent_question",
        questionId: "q1",
        header: `Open ${root}/deck/slide-1.html?`,
        question: `Use ${root}/.codex/session.jsonl?`,
        options: [{ id: "a", label: `${root}/src/nested/app.ts`, description: `${root}/.claude/log` }],
        multiSelect: false,
        allowFreeText: false,
        status: "pending",
      }),
    );

    expect(projected).toMatchObject({
      type: "question",
      header: `Open ${root}/deck/slide-1.html?`,
      question: `Use ${root}/.codex/session.jsonl?`,
      options: [{ label: `${root}/src/nested/app.ts`, description: `${root}/.claude/log` }],
    });
    expect(JSON.stringify(projected)).not.toContain("[internal path hidden]");
  });

  test("preserves provider-derived answer paths in REST conversation history", () => {
    const root = "/vercel/sandbox/artifacts/projects/801ddd14-1111-4111-8111-111111111111";
    const projected = serializeTaskConversationRow(
      row("agent_answer", {
        type: "agent_answer",
        questionId: "q1",
        selectedOptionIds: ["a"],
        selectedOptions: [
          {
            id: "a",
            label: `${root}/deck/slide-1.html`,
            description: `${root}/.codex/session.jsonl`,
            preview: `${root}/src/nested/app.ts`,
          },
        ],
        freeText: "User quoted /etc/passwd",
        text: `Selected ${root}/deck/slide-1.html`,
      }),
    );

    expect(projected).toMatchObject({
      type: "answer",
      selected_options: [
        {
          label: `${root}/deck/slide-1.html`,
          description: `${root}/.codex/session.jsonl`,
          preview: `${root}/src/nested/app.ts`,
        },
      ],
      free_text: "User quoted /etc/passwd",
      text: `Selected ${root}/deck/slide-1.html`,
    });
    expect(JSON.stringify(projected)).not.toContain("[internal path hidden]");
  });

  test("allowlists exact safe variants without raw envelope fields", () => {
    const cases = [
      row(
        "message",
        {
          type: "message",
          role: "user",
          text: "Please keep this decision.",
          messageId: "native-message-id",
          skills: [{ id: "s", slug: "private", name: "private" }],
          comments: [{ text: "private" }],
          author: { id: "u", email: "secret@example.com", name: "Ada", avatarUrl: "https://avatar.test/a.png" },
        },
        { role: "user" },
      ),
      row("message", {
        type: "message",
        role: "assistant",
        text: "Outcome: Needs work - presentation quality gate FAILED.",
        model: "claude-sonnet-4-6",
        subagentId: "private-subagent",
      }),
      row("lifecycle", {
        type: "lifecycle",
        status: "running",
        provider_init: { provider: "cursor", tool_names: ["credential_reader"] },
        timing: { first_assistant_ms: 42 },
        usage: { inputTokens: 9, costUsd: 99 },
      }),
      row("agent_question", {
        type: "agent_question",
        questionId: "q1",
        toolUseId: "private-tool-id",
        header: "Choice",
        question: "Which option?",
        options: [{ id: "a", label: "A", description: "Choose A", preview: "Preview" }],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      }),
      row("agent_answer", {
        type: "agent_answer",
        questionId: "q1",
        selectedOptionIds: ["a"],
        selectedOptions: [{ id: "a", label: "A", description: "Choose A" }],
        freeText: "My answer",
        text: "A",
      }),
      row("file_write", {
        type: "file_write",
        path: "slides/slide-01/index.html",
        size: 1234,
        mimeType: "text/html",
        deletedAt: null,
        subagentId: "private-subagent",
        bytes: "raw-media",
      }),
      row("compact_boundary", {
        type: "compact_boundary",
        summary: "PRIVATE COMPACT SUMMARY",
        compactedThroughSeq: 12,
        trigger: "deferred",
        requestId: "private-compaction-request-id",
      }),
      row("model_fallback", {
        type: "model_fallback",
        trigger: "refusal",
        direction: "retry",
        originalModel: "model-a",
        fallbackModel: "model-b",
        category: "safety",
        explanation: "A safe fallback was selected.",
      }),
      row("error", {
        type: "error",
        message: "request timed out Authorization: Bearer secret-jwt",
        recoverable: true,
      }),
    ];

    const projected = cases.map((value) => serializeTaskConversationRow(value));
    expect(projected.every(Boolean)).toBe(true);
    expect(projected.map((item) => item?.type)).toEqual([
      "message",
      "message",
      "lifecycle",
      "question",
      "answer",
      "file",
      "compact_marker",
      "model_fallback",
      "error",
    ]);

    const serialized = JSON.stringify(projected);
    for (const forbidden of [
      "native-message-id",
      "secret@example.com",
      "credential_reader",
      "inputTokens",
      "costUsd",
      "private-tool-id",
      "private-subagent",
      "raw-media",
      "PRIVATE COMPACT SUMMARY",
      "private-compaction-request-id",
      "secret-jwt",
      "provider_init",
      "timing",
      "usage",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(serialized).toContain("presentation quality gate FAILED");
  });

  test("emits only validated Studio Plan actions and never raw tool input/results", () => {
    const secret = "broker-token-and-billing-spend";
    const create = row(
      "tool_use",
      {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "native-tool-id",
        input: { subject: "Research", active_form: "Researching", description: secret },
      },
      {
        pairedToolResultContent: {
          type: "tool_result",
          toolUseId: "native-tool-id",
          isError: false,
          output: { content: [{ type: "text", text: JSON.stringify({ task_id: "1", status: "pending" }) }] },
        },
      },
    );
    const update = row("tool_use", {
      type: "tool_use",
      toolName: "mcp__studio_plan__plan_update",
      toolUseId: "native-update-id",
      input: { task_id: "1", status: "completed", subject: "Research" },
    });

    expect(serializeTaskConversationRow(create)).toMatchObject({
      type: "plan_card",
      action: "create",
      plan_item_id: "1",
      subject: "Research",
      active_form: "Researching",
      status: "pending",
    });
    expect(serializeTaskConversationRow(update)).toMatchObject({
      type: "plan_card",
      action: "update",
      plan_item_id: "1",
      subject: "Research",
      status: "completed",
    });
    expect(JSON.stringify([serializeTaskConversationRow(create), serializeTaskConversationRow(update)])).not.toContain(
      secret,
    );

    expect(
      serializeTaskConversationRow(
        row("tool_use", {
          type: "tool_use",
          toolName: "mcp__browser__browse_url",
          toolUseId: "secret",
          input: { Authorization: "Bearer secret", broker_token: "sbx_secret" },
        }),
      ),
    ).toBeNull();
    expect(
      serializeTaskConversationRow(
        row("tool_use", {
          type: "tool_use",
          toolName: "mcp__studio_plan__plan_create",
          toolUseId: "secret",
          input: { subject: "", credential: "secret" },
        }),
      ),
    ).toBeNull();
  });

  test("projects Studio Plan results from the Cursor MCP success wrapper", () => {
    const create = row(
      "tool_use",
      {
        type: "tool_use",
        toolName: "mcp__studio_plan__plan_create",
        toolUseId: "cursor-plan-create",
        input: { subject: "First checkpoint", active_form: "Creating first checkpoint" },
      },
      {
        pairedToolResultContent: {
          type: "tool_result",
          toolUseId: "cursor-plan-create",
          isError: false,
          output: {
            success: {
              content: [
                {
                  text: {
                    text: JSON.stringify({
                      task_id: "1",
                      subject: "First checkpoint",
                      active_form: "Creating first checkpoint",
                      status: "completed",
                    }),
                  },
                },
              ],
              isError: false,
            },
          },
        },
      },
    );

    expect(serializeTaskConversationRow(create)).toMatchObject({
      type: "plan_card",
      action: "create",
      plan_item_id: "1",
      subject: "First checkpoint",
      active_form: "Creating first checkpoint",
      status: "completed",
    });
  });

  test("projects persisted Instant Read boot notes into one bounded safe display variant", () => {
    const projected = serializeTaskConversationRow(
      row(
        "boot_note",
        {
          kind: "instant_read",
          text: "Got it — I’m reading the request now.",
          turn_id: randomUUID(),
          provider_payload: "private provider context",
        },
        { role: "system" },
      ),
    );

    expect(projected).toEqual({
      id: expect.any(String),
      epoch_index: 2,
      seq: 7,
      created_at: "2026-07-20T10:01:00.000Z",
      type: "instant_read",
      source_session_id: sessionId,
      text: "Got it — I’m reading the request now.",
    });
    expect(JSON.stringify(projected)).not.toContain("private provider context");

    expect(
      serializeTaskConversationRow(
        row("boot_note", { kind: "other", text: "Wrong kind", turn_id: randomUUID() }, { role: "system" }),
      ),
    ).toBeNull();
    expect(
      serializeTaskConversationRow(
        row(
          "boot_note",
          { kind: "instant_read", text: "x".repeat(INSTANT_READ_MAX_CHARS + 1), turn_id: randomUUID() },
          { role: "system" },
        ),
      ),
    ).toBeNull();
  });

  test("omits hidden variants and malformed display payloads", () => {
    for (const [type, content] of [
      ["thinking", { type: "thinking", text: "chain of thought" }],
      ["tool_result", { type: "tool_result", output: { jwt: "secret" }, isError: false }],
      ["tool_summary", { type: "tool_summary", summary: "credential-shaped summary" }],
      ["sub_agent", { type: "sub_agent", kind: "completed", agentName: "private", subagentId: "private" }],
      ["agent_question", { type: "agent_question", questionId: "q", options: [{ label: 3 }] }],
      ["message", { type: "message", role: "system", text: "hidden system text" }],
    ] as const) {
      expect(serializeTaskConversationRow(row(type, content))).toBeNull();
    }
  });

  test("maps raw errors to fixed safe copy", () => {
    expect(sanitizeTaskConversationError("429 rate limit from https://provider.test?token=secret")).toBe(
      "The provider rate limit was reached. Please retry.",
    );
    expect(sanitizeTaskConversationError("Authorization: Bearer ey.secret JWT broker sbx_secret")).toBe(
      "The agent turn failed. Please retry.",
    );
  });

  test("projects the extracted provider message verbatim with trusted execution provenance", () => {
    const projected = serializeTaskConversationRow(
      row("error", {
        type: "error",
        message: "Selected model is at capacity. Please try a different model.",
        recoverable: true,
        provider: "codex",
      }),
    );

    expect(projected).toMatchObject({
      type: "error",
      message: "Selected model is at capacity. Please try a different model.",
      recoverable: true,
    });
    expect(projected).toHaveProperty("provider", "codex");
  });

  test("every failure cause suppresses provider attribution at the REST boundary", () => {
    for (const causeCode of AGENT_TURN_FAILURE_CAUSES) {
      const projected = serializeTaskConversationRow(
        row("error", {
          type: "error",
          message: "raw internal message",
          recoverable: true,
          cause_code: causeCode,
          provider: "codex",
        }),
      );

      expect(projected).toMatchObject({
        type: "error",
        message: sanitizeTaskConversationError("raw internal message", causeCode),
        cause_code: causeCode,
      });
      expect(projected).not.toHaveProperty("provider");
    }
  });

  /**
   * REST reload is the other half of the public boundary: SSE carries the
   * message live, this projection carries it on every page refresh. Sanitizing
   * here without the cause code would make the restore diagnosis vanish the
   * moment the designer reloads the chat — exactly when they go looking for it.
   */
  test("the bounded workspace-restore diagnosis survives the REST projection", () => {
    const message = `${WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX}: your project file "brand-kit.fig" is 83.8 MB, above the 10 MB per-file limit. Remove or shrink it. Send a new message once that is fixed.`;

    const projected = serializeTaskConversationRow(
      row("error", { type: "error", message, recoverable: false, cause_code: "workspace_restore_failed" }),
    );

    expect(projected).toMatchObject({
      type: "error",
      message,
      recoverable: false,
      cause_code: "workspace_restore_failed",
    });
  });

  test("an unrecognized cause_code is dropped and the message stays sanitized", () => {
    const projected = serializeTaskConversationRow(
      row("error", { type: "error", message: "raw internal detail", recoverable: true, cause_code: "not_a_cause" }),
    );

    expect(projected).toMatchObject({
      type: "error",
      message: "The agent turn failed. Please retry.",
      cause_code: null,
    });
  });
});

/**
 * The REST half of the settlement-notice contract. `serializeTaskConversationRow`
 * is the same function that applies `sanitizeTaskConversationError`, so these
 * pin that the notice reaches the wire with its real values rather than being
 * rewritten, dropped, or attached to the wrong message.
 */
describe("task conversation display — settlement notice", () => {
  const settlementRow = {
    state: "settlement_failed",
    resume_attempts: 1,
    support_id: "0123456789abcdef",
    phase: "host_context_apply",
    reason: "host_apply_failed",
    secondary_action: "provider_replay_refused",
    secondary_count: 2,
  };

  test("attaches the notice to the assistant reply it is bound to", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        { type: "message", role: "assistant", text: "Here is the layout." },
        { settlement: settlementRow },
      ),
    );

    expect(projected).toMatchObject({
      type: "message",
      role: "assistant",
      text: "Here is the layout.",
      settlement: {
        state: "settlement_failed",
        support_id: "0123456789abcdef",
        primary: { phase: "host_context_apply", reason: "host_apply_failed" },
        secondary: { action: "provider_replay_refused", count: 2 },
      },
    });
  });

  test("the reply text stays exactly what it was", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        { type: "message", role: "assistant", text: "Here is the layout." },
        { settlement: settlementRow },
      ),
    );
    expect(projected).toMatchObject({ text: "Here is the layout." });
  });

  test("an ordinary assistant reply carries no settlement key at all", () => {
    const projected = serializeTaskConversationRow(
      row(
        "message",
        { type: "message", role: "assistant", text: "Done." },
        { settlement: { state: "settled", resume_attempts: 0 } },
      ),
    );
    expect(projected).not.toHaveProperty("settlement");
  });

  test("a user message never carries a settlement", () => {
    const projected = serializeTaskConversationRow(
      row("message", { type: "message", role: "user", text: "Test" }, { role: "user", settlement: settlementRow }),
    );
    expect(projected).not.toHaveProperty("settlement");
  });

  /**
   * The trap this design exists to avoid: had the notice been sent as error
   * prose, this boundary would have replaced every variant with one generic
   * sentence — on REST and on SSE — exactly as it did to #1720's five variants.
   */
  test("the same explanation sent as error prose would be flattened here", () => {
    for (const attempted of [
      "The reply is ready, but we could not confirm your files finished saving.",
      "We finished saving this reply after an interruption.",
      "This reply is still being saved.",
    ]) {
      expect(sanitizeTaskConversationError(attempted)).toBe("The agent turn failed. Please retry.");
    }
  });

  test("the notice's own values are never routed through that sanitizer", () => {
    const projected = serializeTaskConversationRow(
      row("message", { type: "message", role: "assistant", text: "Done." }, { settlement: settlementRow }),
    );
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("Please retry.");
    expect(serialized).toContain("host_apply_failed");
  });
});

describe("a free trial's stop notice", () => {
  test("survives the projection with its refill time, and nothing else does", () => {
    const projected = serializeTaskConversationRow(
      row("lifecycle", {
        type: "lifecycle",
        status: "idle",
        trial_stop: { reason: "trial_daily_used", refills_at: "2026-10-29T14:30:00.000Z", extra: "private" },
      }),
    );
    expect(projected).toMatchObject({
      type: "lifecycle",
      status: "idle",
      trial_stop: { reason: "trial_daily_used", refills_at: "2026-10-29T14:30:00.000Z" },
    });
    expect(JSON.stringify(projected)).not.toContain("private");
  });
});

// Live defect 2026-11-30: a refused turn's lifecycle reached the browser without
// its error code, so the chat drew only "Failed" and never the provider-auth card.
describe("a failed turn's provider-auth card fields", () => {
  const parentId = randomUUID();
  const refused = (content: Record<string, unknown> = {}, override: Partial<TaskConversationRow> = {}) =>
    row(
      "lifecycle",
      {
        type: "lifecycle",
        status: "error",
        error_code: "risk_ack_required",
        provider: "claude",
        failure_streak: "continued",
        timing: { queue_wait_ms: 11 },
        ...content,
      },
      { role: "system", parentId, ...override },
    );

  test("keep the code, provider, funding source, session and root message on opt-in, and nothing else", () => {
    const projected = serializeTaskConversationRow(refused({ auth_source: "user_subscription" }), {
      includeProviderAuthFailure: true,
    });
    expect(projected).toEqual({
      id: expect.any(String),
      epoch_index: 2,
      seq: 7,
      created_at: "2026-07-20T10:01:00.000Z",
      type: "lifecycle",
      status: "error",
      provider_auth_failure: {
        error_code: "risk_ack_required",
        provider: "claude",
        auth_source: "user_subscription",
        session_id: sessionId,
        parent_id: parentId,
      },
    });
    // The refusal carries no funding source: the turn ran on nothing.
    expect(serializeTaskConversationRow(refused(), { includeProviderAuthFailure: true })).toMatchObject({
      provider_auth_failure: { error_code: "risk_ack_required", provider: "claude", parent_id: parentId },
    });
    expect(
      (
        serializeTaskConversationRow(refused(), { includeProviderAuthFailure: true }) as unknown as Record<
          string,
          unknown
        >
      ).provider_auth_failure,
    ).not.toHaveProperty("auth_source");
  });

  // 2026-11-30: the card did not say which account needed the terms, so its owner
  // accepted them on the wrong one. The id rides behind its own opt-in: a reader
  // on the first opt-in parses the failure object strictly.
  test("a terms refusal's account id reaches only a reader that asks for it, and only as an id", () => {
    const accountId = randomUUID();
    const withAccount = refused({ account_id: accountId });
    const failureOf = (options: Parameters<typeof serializeTaskConversationRow>[1], target = withAccount) =>
      (serializeTaskConversationRow(target, options) as unknown as Record<string, Record<string, unknown>>)
        .provider_auth_failure;
    expect(failureOf({ includeProviderAuthFailure: true })).toEqual({
      error_code: "risk_ack_required",
      provider: "claude",
      session_id: sessionId,
      parent_id: parentId,
    });
    expect(failureOf({ includeProviderAuthFailure: true, includeProviderAuthAccount: true })).toEqual({
      error_code: "risk_ack_required",
      provider: "claude",
      account_id: accountId,
      session_id: sessionId,
      parent_id: parentId,
    });
    // The second opt-in alone sends nothing; another code or a malformed id sends no id.
    expect(serializeTaskConversationRow(withAccount, { includeProviderAuthAccount: true })).not.toHaveProperty(
      "provider_auth_failure",
    );
    const both = { includeProviderAuthFailure: true, includeProviderAuthAccount: true };
    expect(failureOf(both, refused({ account_id: accountId, error_code: "auth_expired" }))).not.toHaveProperty(
      "account_id",
    );
    expect(failureOf(both, refused({ account_id: "Work proxy" }))).not.toHaveProperty("account_id");
  });

  test("an older reader, a non-error row, an unknown code or a missing root message get today's row", () => {
    const today = { type: "lifecycle", status: "error" };
    expect(serializeTaskConversationRow(refused())).toMatchObject(today);
    expect(serializeTaskConversationRow(refused())).not.toHaveProperty("provider_auth_failure");
    for (const [content, override] of [
      [{ status: "idle" }, {}],
      [{ error_code: "cleanup_failed" }, {}],
      [{ error_code: "made_up" }, {}],
      [{ provider: "cursor" }, {}],
      [{}, { parentId: null }],
    ] as const) {
      expect(
        serializeTaskConversationRow(refused(content, override), { includeProviderAuthFailure: true }),
      ).not.toHaveProperty("provider_auth_failure");
    }
    const runningRow = row("lifecycle", { type: "lifecycle", status: "running", runtime_backend: "vercel" });
    expect(serializeTaskConversationRow(runningRow, { includeProviderAuthFailure: true })).toEqual(
      serializeTaskConversationRow(runningRow),
    );
  });
});
