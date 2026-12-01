import { afterEach, describe, expect, mock, test } from "bun:test";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

const api = await import("../human-task");
const originalFetch = globalThis.fetch;

function author(role: "client" | "talent" | "bot" = "talent") {
  return { id: `${role}_1`, name: "Anna K.", avatar_url: null, role };
}

function base(kind: string) {
  return {
    id: `item_${kind}`,
    kind,
    author: author(),
    content_html: "Hello",
    reply_to_id: null,
    files: [{ id: "file_1", name: "logo.png", mime: "image/png", size: 42 }],
    read_at: null,
    created_at: "2026-09-08T10:00:00.000Z",
  };
}

function response(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("human task API", () => {
  test("Approve, Retry and the first message wait longer than a slow send to the Marketplace and never re-send on a timeout", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((handler: TimerHandler, ms?: number, ...rest: unknown[]) => {
      delays.push(ms ?? 0);
      return realSetTimeout(handler, ms, ...rest);
    }) as typeof setTimeout;
    let calls = 0;
    globalThis.fetch = mock(async () => {
      calls += 1;
      return response({ state: "matching", current_revision: 1, matching_first: true });
    }) as unknown as typeof fetch;
    try {
      await api.retryHumanTaskSend("task_1").catch(() => undefined);
      await api.approveHumanBrief("task_1", { revision: 1, attachmentIds: [] }).catch(() => undefined);
      await api.sendHumanBriefMessage("task_1", "Hello", [], "key-1").catch(() => undefined);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(calls).toBe(3);
    expect(delays.filter((ms) => ms >= 90_000)).toHaveLength(3);
    expect(delays).not.toContain(30_000);
  });

  test("a Talent brief create sends task_type_id, preferred_talent_id and planner_description only when set", async () => {
    const bodies: unknown[] = [];
    globalThis.fetch = mock(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return response({ task_id: "task_1", session_id: "session_1", state: "needs_input" }, 201);
    }) as unknown as typeof fetch;

    await api.createHumanBrief("project_1", "key-1", "12866", null);
    await api.createHumanBrief("project_1", "key-2", null, "66157");
    await api.createHumanBrief("project_1", "key-3", null, null);
    await api.createHumanBrief("project_1", "key-4", "12866", null, undefined, "Logo.\n\n- Deadline: ");

    expect(bodies).toEqual([
      { project_id: "project_1", task_type_id: "12866", supports_matching_first: true },
      { project_id: "project_1", preferred_talent_id: "66157", supports_matching_first: true },
      { project_id: "project_1", supports_matching_first: true },
      // Planner mode (#5162): the confirmed description rides on the create.
      {
        project_id: "project_1",
        task_type_id: "12866",
        planner_description: "Logo.\n\n- Deadline: ",
        supports_matching_first: true,
      },
    ]);
  });

  test("reused Talent create preserves its actual state and reuse marker", async () => {
    globalThis.fetch = mock(async () =>
      response({ task_id: "task_1", session_id: "session_1", state: "matching", reused: true }, 201),
    ) as unknown as typeof fetch;
    expect(await api.createHumanBrief("project_1", "retry", null, null, "saved")).toEqual({
      taskId: "task_1",
      sessionId: "session_1",
      state: "matching",
      reused: true,
    });
  });

  test("maps the exact detail wire shape to camelCase", async () => {
    globalThis.fetch = mock(async () =>
      response({
        task: {
          id: "human_1",
          hash: "logo",
          title: "Logo refinement",
          type_title: "Logo & Identity",
          status: { id: 2, title: "In progress" },
          project_id: "project_1",
          project_name: "Brand refresh",
          archive: false,
          description_html: "<p>Refresh the packaging identity.</p>",
          talent: { id: "talent_1", name: "Anna K.", avatar_url: null, role_title: "Illustrator" },
          unread_count: 2,
          last_activity_at: "2026-09-08T10:00:00.000Z",
          updated_at: "2026-09-08T10:00:00.000Z",
        },
        talent_panel: {
          timezone: "Europe/Lisbon",
          working_hours: { start: "09:00", end: "18:00" },
          vacations: [{ from: "2026-09-10", to: "2026-09-12" }],
          cover: null,
          state: "matched",
          links: { task: "https://example.invalid/task" },
        },
        participants: [{ kind: "talent", id: "talent_1", name: "Anna K.", avatar_url: null, state: "active" }],
      }),
    ) as typeof fetch;

    const detail = await api.getHumanTask("human_1");
    expect(detail.task.typeTitle).toBe("Logo & Identity");
    expect(detail.task.archive).toBeFalse();
    expect(detail.task.descriptionHtml).toContain("packaging identity");
    expect(detail.talentPanel?.workingHours?.start).toBe("09:00");
    expect(detail.participants[0]?.avatarUrl).toBeNull();
  });

  test("validates every timeline item kind and nested fields", async () => {
    globalThis.fetch = mock(async () =>
      response({
        items: [
          base("message"),
          { ...base("update"), summary: "Approved update", is_extra: false, feedback_url: null },
          {
            ...base("status_change"),
            summary: "Anna marked this task Done",
            status: { id: 3, title: "Done" },
            previous_status: { id: 2, title: "In progress" },
            reason: null,
          },
          { ...base("event"), summary: "Away", event_type: "talent_vacation", action_url: null },
          { ...base("deleted"), summary: "Deleted" },
          { ...base("unsupported"), summary: "This message can't be shown here." },
        ],
        next_cursor: "cursor_2",
        viewer_read_at: "2026-09-08T11:00:00.000Z",
      }),
    ) as typeof fetch;

    const page = await api.getHumanTimeline("human_1", "cursor 1");
    // Today's payload carries none of the new chat fields, and the boundary leaves them absent
    // rather than inventing a value — the same shape the worker sends for an upstream null.
    const [message, , , event] = page.items;
    if (message?.kind !== "message" || event?.kind !== "event") throw new Error("unexpected timeline kinds");
    expect([message.replyTo, message.reactions, message.media, event.text, event.icon, event.actor]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(page.items.map((item) => item.kind)).toEqual([
      "message",
      "update",
      "status_change",
      "event",
      "deleted",
      "unsupported",
    ]);
    expect(page.nextCursor).toBe("cursor_2");
  });

  test("accepts files whose size the Marketplace does not know", async () => {
    const replies = [
      {
        items: [{ ...base("message"), files: [{ id: "file_1", name: "logo.png", mime: "image/png", size: null }] }],
        next_cursor: null,
        viewer_read_at: null,
      },
      {
        items: [
          {
            id: "file_1",
            name: "logo.png",
            mime: "image/png",
            size: null,
            created_at: "2026-09-08T10:00:00.000Z",
            message_id: "item_1",
            author: author(),
          },
        ],
        next_cursor: null,
      },
    ];
    globalThis.fetch = mock(async () => response(replies.shift())) as typeof fetch;

    const page = await api.getHumanTimeline("human_1");
    expect(page.items[0]?.files[0]?.size).toBeNull();
    expect((await api.getHumanFiles("human_1")).items[0]?.size).toBeNull();
  });

  test("the worker's new chat fields survive the UI boundary under their camelCase names", async () => {
    // Same literals the worker asserts it forwards (worker-engine/src/marketplace/client.test.ts).
    const replies = [
      {
        items: [
          {
            ...base("message"),
            // The quote this viewer may not read: the Marketplace sends the branch, not nothing,
            // and both of its nulls have to survive the boundary for the UI to render the state.
            reply_to: { message_id: "comment:0", author_name: null, excerpt: null, unavailable: true },
            reactions: [
              { emoji_shortcode: ":fire:", count: 2, reacted_by: [{ id: "7", name: "Anna" }], reacted_by_me: true },
            ],
            media: [
              { id: "m1", type: "screen", playback_url: "https://loom.test/m1", expires_at: null },
              // The other half of the shipped contract: a recording the Marketplace does not host.
              { id: "m2", type: null, playback_url: null, expires_at: null },
            ],
          },
          {
            ...base("event"),
            summary: "Anna is away",
            event_type: "talent_vacation",
            action_url: null,
            text: "Anna is away until Friday",
            actor: { id: "7", name: "Anna", avatar_url: null },
            icon: "calendar",
          },
        ],
        next_cursor: null,
        viewer_read_at: null,
      },
      {
        task: {
          id: "human_1",
          hash: "logo",
          title: "Logo refinement",
          type_title: "Logo & Identity",
          status: { id: 2, title: "In progress" },
          project_id: "project_1",
          project_name: "Brand refresh",
          archive: false,
          talent: null,
          unread_count: 0,
          last_activity_at: "2026-09-08T10:00:00.000Z",
          updated_at: "2026-09-08T10:00:00.000Z",
        },
        talent_panel: null,
        participants: [],
        pinned: [
          {
            message_id: "comment:1",
            excerpt: "Brand colours",
            author_name: "Anna",
            pinned_by: { id: "5", name: "Kanban Demo" },
            pinned_at: null,
          },
        ],
      },
      { viewer_read_at: "2026-09-08T11:00:00.000Z", changed: true, marked_count: 3 },
    ];
    globalThis.fetch = mock(async () => response(replies.shift())) as typeof fetch;

    const [message, event] = (await api.getHumanTimeline("human_1")).items;
    if (message?.kind !== "message" || event?.kind !== "event") throw new Error("unexpected timeline kinds");
    expect(message.replyTo?.messageId).toBe("comment:0");
    expect(message.replyTo?.unavailable).toBeTrue();
    expect([message.replyTo?.authorName, message.replyTo?.excerpt]).toEqual([null, null]);
    expect(message.reactions?.[0]?.reactedByMe).toBeTrue();
    expect(message.reactions?.[0]?.emojiShortcode).toBe(":fire:");
    expect(message.reactions?.[0]?.reactedBy[0]?.name).toBe("Anna");
    expect(message.media?.[0]).toEqual({
      id: "m1",
      type: "screen",
      playbackUrl: "https://loom.test/m1",
      expiresAt: null,
    });
    expect(message.media?.[1]).toEqual({ id: "m2", type: null, playbackUrl: null, expiresAt: null });
    expect(event.eventType).toBe("talent_vacation");
    expect(event.actor?.avatarUrl).toBeNull();
    expect(event.icon).toBe("calendar");

    const pinned = (await api.getHumanTask("human_1")).pinned?.[0];
    // A pin the Marketplace cannot date still reaches the bar.
    expect(pinned?.pinnedAt).toBeNull();
    // `pinned_by` is a person object on the contract, and its own keys camelCase like any other.
    expect(pinned?.pinnedBy).toEqual({ id: "5", name: "Kanban Demo" });

    const read = await api.markHumanTaskRead("human_1");
    expect(read.markedCount).toBe(3);
    expect(read.changed).toBeTrue();
  });

  test("rejects a malformed nested author at the API boundary", async () => {
    globalThis.fetch = mock(async () =>
      response({ items: [{ ...base("message"), author: { id: "broken" } }], next_cursor: null, viewer_read_at: null }),
    ) as typeof fetch;

    await expect(api.getHumanTimeline("human_1")).rejects.toMatchObject({ kind: "schema_mismatch" });
  });

  test("sends camelCase reply data as snake_case with a stable idempotency key", async () => {
    let captured: RequestInit | undefined;
    globalThis.fetch = mock(async (_url: string, init?: RequestInit) => {
      captured = init;
      return response(base("message"), 201);
    }) as typeof fetch;

    await api.sendHumanMessage("human_1", { text: "Hello", replyToId: "item_1" }, "logical-send-1");
    expect(JSON.parse(String(captured?.body))).toEqual({ text: "Hello", reply_to_id: "item_1" });
    expect((captured?.headers as Record<string, string>)["Idempotency-Key"]).toBe("logical-send-1");
  });

  test("sends files as one multipart request, with no JSON type and no quick retry", async () => {
    const calls: RequestInit[] = [];
    globalThis.fetch = mock(async (_url: string, init?: RequestInit) => {
      calls.push(init ?? {});
      return response({ error: "busy" }, 503);
    }) as typeof fetch;

    const brief = new File(["%PDF-1.6"], "brief.pdf", { type: "application/pdf" });
    const logo = new File(["fig"], "logo.fig");
    await api
      .sendHumanMessage("human_1", { text: "", replyToId: "item_1", files: [brief, logo] }, "logical-send-2")
      .catch(() => null);

    // One attempt: the send queue resends with the same key, so this layer must not upload twice.
    expect(calls).toHaveLength(1);
    const headers = calls[0]?.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBeUndefined();
    expect(headers["Idempotency-Key"]).toBe("logical-send-2");
    const form = calls[0]?.body;
    if (!(form instanceof FormData)) throw new Error("the body is not multipart");
    expect(JSON.parse(String(form.get("payload")))).toEqual({ text: "", reply_to_id: "item_1" });
    expect(form.getAll("files").map((part) => (part as File).name)).toEqual(["brief.pdf", "logo.fig"]);
  });

  test("a message with files reports its upload and reads the answer like any other request", async () => {
    const originalXhr = globalThis.XMLHttpRequest;
    const sent: Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }> = [];
    let answer = { status: 201, body: base("message") as unknown };
    class FakeXhr {
      upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
        onprogress: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      withCredentials = false;
      status = 0;
      statusText = "";
      responseText = "";
      private request = { method: "", url: "", headers: {} as Record<string, string>, body: null as unknown };
      open(method: string, url: string) {
        this.request.method = method;
        this.request.url = url;
      }
      setRequestHeader(name: string, value: string) {
        this.request.headers[name] = value;
      }
      getAllResponseHeaders() {
        return "content-type: application/json\r\n";
      }
      send(body: unknown) {
        sent.push({ ...this.request, body });
        queueMicrotask(() => {
          this.upload.onprogress?.({ lengthComputable: true, loaded: 4, total: 11 });
          this.upload.onprogress?.({ lengthComputable: true, loaded: 11, total: 11 });
          this.status = answer.status;
          this.responseText = JSON.stringify(answer.body);
          this.onload?.();
        });
      }
      abort() {
        this.onabort?.();
      }
    }
    globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
    globalThis.fetch = mock(async () => {
      throw new Error("a message with files goes over XMLHttpRequest");
    }) as unknown as typeof fetch;
    try {
      const progress: Array<[number, number]> = [];
      const brief = new File(["%PDF-1.6"], "brief.pdf", { type: "application/pdf" });
      const item = await api.sendHumanMessage(
        "human_1",
        { text: "", replyToId: null, files: [brief] },
        "logical-send-3",
        (loaded, total) => progress.push([loaded, total]),
      );
      expect(progress).toEqual([
        [4, 11],
        [11, 11],
      ]);
      expect(item).toMatchObject({ id: "item_message", files: [{ name: "logo.png" }] });
      expect(sent[0]?.method).toBe("POST");
      expect(sent[0]?.url).toBe("/api/tasks/human_1/human-message");
      expect(sent[0]?.headers["Idempotency-Key"]).toBe("logical-send-3");
      expect(sent[0]?.headers["Content-Type"]).toBeUndefined();
      expect(sent[0]?.body).toBeInstanceOf(FormData);

      // A refusal reads the same as over fetch: the status and the body, never a generic failure.
      answer = {
        status: 422,
        body: { reason_code: null, reason: "Messaging is unavailable while this task is on hold." },
      };
      const refused = await api
        .sendHumanMessage("human_1", { text: "", replyToId: null, files: [brief] }, "logical-send-4", () => {})
        .catch((caught) => caught);
      expect(api.humanSendErrorReason(refused)).toBe("Messaging is unavailable while this task is on hold.");
    } finally {
      if (originalXhr) globalThis.XMLHttpRequest = originalXhr;
      else delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
    }
  });

  test("a failed send says why: impersonation, the edge's size limit, the connection, or the service's sentence", async () => {
    const { ApiError } = await import("../client");
    const copy = api.HUMAN_SEND_ERROR_COPY;
    const impersonated = new ApiError({
      status: 403,
      body: { error: "ForbiddenError", code: "FORBIDDEN", message: api.HUMAN_IMPERSONATION_REFUSAL },
    });
    expect(api.humanSendErrorReason(impersonated)).toBe(copy.impersonating);
    expect(api.humanSendErrorReason(new ApiError({ status: 403, body: { message: "Forbidden" } }))).toBe(copy.noAccess);
    expect(api.humanSendErrorReason(new ApiError({ status: 413, body: null }))).toBe(copy.tooLarge);
    expect(api.humanSendErrorReason(new ApiError({ status: 404, body: null }))).toBe(copy.gone);
    expect(api.humanSendErrorReason(new TypeError("Failed to fetch"))).toBe(copy.connection);
    expect(api.humanSendErrorReason(new ApiError({ status: 502, body: null }))).toBe(
      api.HUMAN_ACTION_ERROR_COPY.unreachable,
    );
    expect(
      api.humanSendErrorReason(
        new ApiError({ status: 422, body: { reason_code: "file_too_large", reason: "Each file can be up to 25 MB." } }),
      ),
    ).toBe("Each file can be up to 25 MB.");
    // An answer nothing explains keeps the plain "Not sent yet."
    expect(api.humanSendErrorReason(new ApiError({ status: 400, body: null }))).toBeNull();
    for (const line of Object.values(copy)) expect(line).not.toMatch(/marketplace/i);
  });

  test("exposes a marketplace 422 reason without changing its words", async () => {
    globalThis.fetch = mock(async () => response({ reason: "Your plan has no free slots." }, 422)) as typeof fetch;
    const error = await api.updateHumanStatus("human_1", 1).catch((caught) => caught);
    expect(api.humanStatusErrorReason(error)).toBe("Your plan has no free slots.");
    // The status route now sends the code beside the sentence, and the wired reader — the one the
    // status strip calls — is unchanged by it. Reading the code is the board's job and arrives
    // with the board, per AGENTS.md: an exported contract lands with its consumer.
    globalThis.fetch = mock(async () =>
      response({ reason_code: "no_slot", reason: "Your plan has no free slots." }, 422),
    ) as typeof fetch;
    const coded = await api.updateHumanStatus("human_1", 1).catch((caught) => caught);
    expect(api.humanStatusErrorReason(coded)).toBe("Your plan has no free slots.");
  });

  test("asks for the whole board's move options in one request and keeps each refusal whole", async () => {
    const sent: RequestInit[] = [];
    globalThis.fetch = mock(async (_url: string, init?: RequestInit) => {
      sent.push(init ?? {});
      return response({
        task_1: {
          on_hold: { allowed: true, reason_code: null },
          active: { allowed: true, reason_code: "already_there" },
          done: {
            allowed: false,
            reason_code: "finish_flow_required",
            reason: "Finish the task by rating the talent.",
          },
        },
        task_gone: "not_found",
      });
    }) as typeof fetch;

    const options = await api.getHumanMoveOptions(["task_1", "task_gone"]);

    expect(sent).toHaveLength(1);
    expect(JSON.parse(String(sent[0]?.body))).toEqual({ task_ids: ["task_1", "task_gone"] });
    expect(options.task_1?.active).toEqual({ allowed: true, reasonCode: "already_there" });
    expect(options.task_1?.done).toEqual({
      allowed: false,
      reasonCode: "finish_flow_required",
      reason: "Finish the task by rating the talent.",
    });
    expect(options.task_gone).toBeNull();
  });

  test("reads the finish form as the Marketplace wrote it and posts rating rows under its own keys", async () => {
    const sent: { url: string; init: RequestInit | undefined }[] = [];
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), init });
      if (init?.method !== "POST") {
        return response({
          can_finish: true,
          reason_code: null,
          reason: null,
          title: "Rate your experience",
          description: "By rating your experience you help to improve future matching",
          talents: [{ id: "4821", name: "Ada Lovelace", avatar_url: null, role_title: "Talent" }],
          form: [
            {
              key: "tip",
              type: "tip",
              label: "How much would you like to tip {talent_name}?",
              required: false,
              nullable: true,
              min: 0,
              max: null,
              placeholder: null,
              options: null,
              inverted: false,
              available: false,
              unavailable_reason: "Tipping is not available yet — finish the task without a tip.",
            },
            // A field the dialog cannot read is dropped on its own; the rest of the form still loads.
            { key: "mood", type: "emoji", label: "Mood" },
          ],
          next_tasks: [
            {
              hash: "a1b2c3d4",
              title: "Landing page refresh",
              active: { allowed: false, reason_code: "no_slot", reason: "No task slot is available for this plan." },
            },
          ],
        });
      }
      return response({
        id: "human_1",
        hash: "logo",
        title: "Logo",
        type_title: "Logo & Identity",
        status: { id: 3, title: "Done" },
        project_id: "project_1",
        project_name: "Brand refresh",
        archive: false,
        description_html: "",
        talent: null,
        unread_count: 0,
        last_activity_at: "2026-09-08T10:00:00.000Z",
        updated_at: "2026-09-08T10:00:00.000Z",
      });
    }) as typeof fetch;

    const form = await api.getHumanFinishForm("human_1");
    expect(form.talents).toEqual([{ id: "4821", name: "Ada Lovelace", avatarUrl: null }]);
    expect(form.fields.map((field) => field.key)).toEqual(["tip"]);
    expect(form.fields[0]).toMatchObject({
      key: "tip",
      available: false,
      unavailableReason: "Tipping is not available yet — finish the task without a tip.",
    });
    expect(form.nextTasks[0]?.active).toEqual({
      allowed: false,
      reasonCode: "no_slot",
      reason: "No task slot is available for this plan.",
    });

    const items = [{ designer_id: "4821", communication_stars: 4, is_only_to_manager: false }];
    await expect(api.finishHumanTask("human_1", items)).resolves.toMatchObject({ status: { id: 3 } });
    expect(sent[1]?.url).toContain("/tasks/human_1/human-finish");
    expect(JSON.parse(String(sent[1]?.init?.body))).toEqual({ items });
  });

  test("reads a refused move's code and sentence exactly as the Marketplace sent them", async () => {
    globalThis.fetch = mock(async () =>
      response({ reason_code: "no_slot", reason: "No task slot is available for this plan." }, 422),
    ) as typeof fetch;
    const refused = await api.moveHumanTask("task_1", "active").catch((caught) => caught);
    expect(api.humanMoveRefusal(refused)).toEqual({
      reasonCode: "no_slot",
      reason: "No task slot is available for this plan.",
    });
    // A Marketplace that is not answering is not a refusal: it has no sentence of its own.
    globalThis.fetch = mock(async () => response({ error: "ExternalServiceError" }, 502)) as typeof fetch;
    const down = await api.moveHumanTask("task_1", "active").catch((caught) => caught);
    expect(api.humanMoveRefusal(down)).toBeNull();
  });

  test("attributes a 429 to the Marketplace only when its error code says so", async () => {
    globalThis.fetch = mock(async () => response({ code: "MARKETPLACE_BUSY" }, 429)) as typeof fetch;
    const marketplaceError = await api.updateHumanStatus("human_1", 1).catch((caught) => caught);
    expect(api.humanStatusErrorReason(marketplaceError)).toBe(
      "We're a little busy right now. Try again in a few seconds.",
    );

    globalThis.fetch = mock(async () => response({ code: "RATE_LIMITED" }, 429)) as typeof fetch;
    const studioError = await api.updateHumanStatus("human_1", 1).catch((caught) => caught);
    expect(api.humanStatusErrorReason(studioError)).toBe("Too many requests. Try again in a few seconds.");
  });

  test("loads files, fresh URLs, and the viewer read receipt", async () => {
    const replies = [
      {
        items: [
          {
            ...base("message").files[0],
            created_at: "2026-09-08T10:00:00.000Z",
            message_id: "item_1",
            author: author(),
          },
        ],
        next_cursor: null,
      },
      { url: "https://files.example/file", expires_at: "2026-09-08T11:00:00.000Z" },
      { viewer_read_at: "2026-09-08T10:30:00.000Z" },
      // The worker answers null until the viewer has a read record, which is every task's
      // first open. A non-nullable schema here threw on that first open, every time.
      { viewer_read_at: null, changed: false, marked_count: 0 },
    ];
    globalThis.fetch = mock(async () => response(replies.shift())) as typeof fetch;

    expect((await api.getHumanFiles("human_1")).items[0]?.messageId).toBe("item_1");
    expect((await api.getHumanFileUrl("human_1", "file_1")).expiresAt).toContain("11:00");
    expect((await api.markHumanTaskRead("human_1")).viewerReadAt).toContain("10:30");
    await expect(api.markHumanTaskRead("human_1")).resolves.toEqual({
      viewerReadAt: null,
      changed: false,
      markedCount: 0,
    });
  });

  // #4583: Download all asks the worker for one archive link of the task's files.
  test("asks for a task's archive link at its route and reads its expiry", async () => {
    const urls: string[] = [];
    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return response({ url: "https://files.example/task.zip", expires_at: "2026-11-11T12:00:00.000Z" });
    }) as typeof fetch;

    await expect(api.getHumanFilesArchiveUrl("human 1")).resolves.toEqual({
      url: "https://files.example/task.zip",
      expiresAt: "2026-11-11T12:00:00.000Z",
    });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toEndWith("/tasks/human%201/files/archive-url");
  });
});

describe("isUnsentDraftBrief", () => {
  test("a studio: hash with no Marketplace task is an unsent draft", () => {
    expect(api.isUnsentDraftBrief("studio:task-1", null)).toBe(true);
    expect(api.isUnsentDraftBrief("studio:task-1", undefined)).toBe(true);
  });

  test("approval's remote task id ends the draft before the task reloads", () => {
    expect(api.isUnsentDraftBrief("studio:task-1", "remote-9")).toBe(false);
  });

  test("a Marketplace hash is never a draft", () => {
    expect(api.isUnsentDraftBrief("abc123", null)).toBe(false);
  });
});
