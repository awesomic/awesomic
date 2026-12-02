import { afterAll, afterEach, describe, expect, it, mock } from "bun:test";
import * as sonnerModule from "sonner";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import {
  fetchTaskConversation,
  TASK_CONVERSATION_COMPACT_TRIGGERS,
  TASK_CONVERSATION_DEFAULT_LIMIT,
  TASK_CONVERSATION_INCLUDE_AUTHOR_QUERY_PARAM,
  TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_ACCOUNT_QUERY_PARAM,
  TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_FAILURE_QUERY_PARAM,
  TASK_CONVERSATION_INCLUDE_RESULT_QUERY_PARAM,
  TASK_CONVERSATION_INCLUDE_TOOL_CALLS_QUERY_PARAM,
  TASK_CONVERSATION_INSTANT_READ_MAX_CHARS,
  TASK_CONVERSATION_PATH,
  TASK_CONVERSATION_TOOL_GROUP_MAX_TOOL_CALL_ENTRIES,
  TASK_CONVERSATION_TOOL_GROUP_MAX_TOOL_NAMES,
  TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT,
  TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT,
} from "../task-conversation";

installStoragePolyfills();
// Module mocks outlive this file in Bun's one-process run: put the real toast back after it.
const realSonnerModule = { ...sonnerModule };
mock.module("sonner", () => ({ toast: { info: () => undefined } }));
afterAll(() => {
  mock.module("sonner", () => realSonnerModule);
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("fetchTaskConversation", () => {
  it("loads a bounded page and validates every safe display variant", async () => {
    const captures: string[] = [];
    globalThis.fetch = mock((url: string) => {
      captures.push(url);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            items: [
              base({
                type: "message",
                source_session_id: "session-1",
                role: "user",
                text: "Hello",
                model: null,
                author: {
                  id: "author-1",
                  name: "Serge",
                  avatar_url: "/api/users/author-1/avatar?v=1",
                },
                author_via: { client_label: "Desktop helper" },
              }),
              base({ type: "lifecycle", status: "idle" }, 2),
              base(
                {
                  type: "question",
                  source_session_id: "session-1",
                  question_id: "question-1",
                  header: "Choice",
                  question: "Pick one",
                  options: [{ id: "a", label: "A", description: "First", preview: null }],
                  multi_select: false,
                  allow_free_text: true,
                  status: "pending",
                  selected_option_ids: [],
                  free_text: null,
                },
                3,
              ),
              base(
                {
                  type: "answer",
                  question_id: "question-1",
                  selected_option_ids: ["a"],
                  selected_options: [{ id: "a", label: "A", description: "First", preview: null }],
                  free_text: null,
                  text: "A",
                },
                4,
              ),
              base(
                {
                  type: "file",
                  source_session_id: "session-1",
                  path: "index.html",
                  size: 10,
                  mime_type: "text/html",
                  deleted_at: null,
                },
                5,
              ),
              base({ type: "compact_marker", compacted_through_seq: 4, trigger: "deferred" }, 6),
              base(
                {
                  type: "model_fallback",
                  trigger: "runtime",
                  direction: "retry",
                  original_model: "cursor/gpt",
                  fallback_model: "gpt",
                  category: null,
                  explanation: null,
                },
                7,
              ),
              base(
                { type: "error", message: "The agent turn failed. Please retry.", recoverable: true, cause_code: null },
                8,
              ),
              base(
                {
                  type: "plan_card",
                  action: "create",
                  plan_item_id: "plan-1",
                  subject: "Implement",
                  active_form: "Implementing",
                  status: "in_progress",
                },
                9,
              ),
              base(
                {
                  type: "instant_read",
                  source_session_id: "session-2",
                  text: "Got it — I’m reading the request now.",
                },
                10,
              ),
            ],
            next_cursor: "older-page",
            has_more: true,
          }),
      } as Response);
    }) as unknown as typeof fetch;

    const page = await fetchTaskConversation("task/with spaces", { cursor: "cursor+value" });

    expect(page.items).toHaveLength(10);
    expect(page.items[0]).toMatchObject({
      epochIndex: 1,
      sourceSessionId: "session-1",
      author: {
        id: "author-1",
        name: "Serge",
        avatarUrl: "/api/users/author-1/avatar?v=1",
      },
      authorVia: { clientLabel: "Desktop helper" },
    });
    expect(page.items[4]).toMatchObject({ mimeType: "text/html", deletedAt: null });
    expect(page.items[5]).toMatchObject({ type: "compact_marker", trigger: "deferred" });
    expect(page.items[9]).toMatchObject({
      type: "instant_read",
      sourceSessionId: "session-2",
      text: "Got it — I’m reading the request now.",
    });
    expect(page.nextCursor).toBe("older-page");
    expect(page.hasMore).toBe(true);
    expect(captures[0]).toBe(
      `/api/agent/tasks/task%2Fwith%20spaces/conversation?limit=${TASK_CONVERSATION_DEFAULT_LIMIT}&cursor=cursor%2Bvalue&${TASK_CONVERSATION_INCLUDE_AUTHOR_QUERY_PARAM}=true&${TASK_CONVERSATION_INCLUDE_TOOL_CALLS_QUERY_PARAM}=true&${TASK_CONVERSATION_INCLUDE_RESULT_QUERY_PARAM}=true&${TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_FAILURE_QUERY_PARAM}=true&${TASK_CONVERSATION_INCLUDE_PROVIDER_AUTH_ACCOUNT_QUERY_PARAM}=true`,
    );
    expect(captures[0]).not.toContain("access_token");
  });

  it("accepts missing and null message authors from old workers", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            items: [
              base({
                type: "message",
                source_session_id: "session-1",
                role: "user",
                text: "Missing author",
                model: null,
              }),
              base(
                {
                  type: "message",
                  source_session_id: "session-1",
                  role: "user",
                  text: "Null author",
                  model: null,
                  author: null,
                },
                2,
              ),
            ],
            next_cursor: null,
            has_more: false,
          }),
      } as Response),
    ) as unknown as typeof fetch;

    const page = await fetchTaskConversation("task-1");

    expect(page.items[0]).not.toHaveProperty("author");
    expect(page.items[1]).toMatchObject({ author: null });
  });

  it("names each Studio continuation, and reads one this page has no name for as unnamed, not as a broken page", async () => {
    const continued = (continuation: string, seq: number) =>
      base(
        {
          type: "message",
          source_session_id: "session-1",
          role: "user",
          text: "Carry on",
          model: null,
          continuation,
        },
        seq,
      );
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            items: [
              continued("worker_restart", 1),
              continued("project_vm_session_limit", 2),
              continued("a_future_cut", 3),
            ],
            next_cursor: null,
            has_more: false,
          }),
      } as Response),
    ) as unknown as typeof fetch;

    const page = await fetchTaskConversation("task-1");

    expect(page.items.map((item) => (item.type === "message" ? item.continuation : null))).toEqual([
      "worker_restart",
      "project_vm_session_limit",
      "unknown",
    ]);
  });

  it("reads a user message's chips from the snake_case wire, with a null comment page shown empty", async () => {
    installConversationItem(
      base({
        type: "message",
        source_session_id: "session-1",
        role: "user",
        text: "Use the brief",
        model: null,
        skills: [{ id: "skill-1", slug: "brand", name: "Brand", insert_at: 0 }],
        apps: [{ installation_id: "install-1", slug: "linear", display_name: "Linear" }],
        attachments: [{ type: "file", file_id: "file-1", name: "brief.pdf", mime_type: null }],
        comments: [{ id: "comment-1", text: "Bigger logo", x: null, y: null, page: null, viewport: null }],
      }),
    );

    const page = await fetchTaskConversation("task-1");

    expect(page.items[0]).toMatchObject({
      skills: [{ id: "skill-1", slug: "brand", name: "Brand", insertAt: 0 }],
      apps: [{ installationId: "install-1", slug: "linear", displayName: "Linear" }],
      attachments: [{ type: "file", fileId: "file-1", name: "brief.pdf", mimeType: null }],
      comments: [{ id: "comment-1", text: "Bigger logo", page: "" }],
    });
  });

  it("projects a snake-case settlement receipt once and validates its nested contract", async () => {
    installConversationItem(
      base({
        type: "message",
        source_session_id: "session-1",
        role: "assistant",
        text: "Saved what I could.",
        model: "gpt-5.5",
        settlement: settlementFixture(),
      }),
    );

    const page = await fetchTaskConversation("task-1");
    expect(page.items[0]).toMatchObject({
      settlement: {
        supportId: null,
        receipt: {
          publicationFailures: [{ path: "site/preview.html", reason: "publication_failed" }],
          synced: { count: 1, paths: ["site/index.html"] },
          skipped: [
            {
              source: "pull",
              reason: "save_incomplete",
              count: 2,
              countCertainty: "lower_bound",
              paths: ["known.txt"],
            },
          ],
          loss: { certainty: "unknown", knownCount: 1, knownPaths: ["known.txt"] },
        },
      },
    });
    expect(page.items[0]).not.toHaveProperty("settlement.support_id");
  });

  it("rejects unsafe or internally inconsistent settlement receipt fields at the REST boundary", async () => {
    const malformedReceipts = [
      (() => {
        const receipt = settlementFixture();
        const publication = receipt.receipt.published[0];
        if (!publication) throw new Error("settlement fixture publication missing");
        publication.url = "http://example.test/site";
        return receipt;
      })(),
      (() => {
        const receipt = settlementFixture();
        const skip = receipt.receipt.skipped[0];
        if (!skip) throw new Error("settlement fixture skip missing");
        skip.reason = "provider_internal";
        return receipt;
      })(),
      (() => {
        const receipt = settlementFixture();
        receipt.receipt.synced.count = 0;
        return receipt;
      })(),
      (() => {
        const receipt = settlementFixture();
        const skip = receipt.receipt.skipped[0];
        if (!skip) throw new Error("settlement fixture skip missing");
        skip.count = 0;
        return receipt;
      })(),
      (() => {
        const receipt = settlementFixture();
        receipt.receipt.loss.known_count = 0;
        return receipt;
      })(),
      (() => {
        const receipt = settlementFixture();
        receipt.receipt.synced.count = Number.MAX_SAFE_INTEGER + 1;
        receipt.receipt.synced.paths_omitted_count = Number.MAX_SAFE_INTEGER;
        return receipt;
      })(),
    ];

    for (const settlement of malformedReceipts) {
      installConversationItem(
        base({
          type: "message",
          source_session_id: "session-1",
          role: "assistant",
          text: "Malformed receipt",
          model: "gpt-5.5",
          settlement,
        }),
      );
      await expect(fetchTaskConversation("task-1")).rejects.toThrow(/API schema mismatch/);
    }
  });

  it("rejects every display-control path on every settlement receipt surface and accepts ordinary Unicode", async () => {
    const unsafePaths = [
      "",
      "/absolute.txt",
      "../traversal.txt",
      "nested//empty.txt",
      "controls/c0-\u0001.txt",
      "controls/c0-boundary-\u001f.txt",
      "controls/del-\u007f.txt",
      "controls/c1-\u0080.txt",
      "controls/c1-boundary-\u009f.txt",
      "controls/alm-\u061c.txt",
      "controls/lrm-\u200e.txt",
      "controls/rlm-\u200f.txt",
      "controls/line-\u2028.txt",
      "controls/paragraph-\u2029.txt",
      "controls/lre-\u202a.txt",
      "controls/rle-\u202b.txt",
      "controls/pdf-\u202c.txt",
      "controls/lro-\u202d.txt",
      "controls/rlo-\u202e.txt",
      "controls/lri-\u2066.txt",
      "controls/rli-\u2067.txt",
      "controls/fsi-\u2068.txt",
      "controls/pdi-\u2069.txt",
      "controls/inhibit-symmetric-swapping-\u206a.txt",
      "controls/nominal-digit-shapes-\u206f.txt",
    ];
    const surfaceMutators = [
      (receipt: ReturnType<typeof settlementFixture>, path: string) => {
        const publication = receipt.receipt.published[0];
        if (!publication) throw new Error("settlement fixture publication missing");
        publication.path = path;
      },
      (receipt: ReturnType<typeof settlementFixture>, path: string) => {
        const failure = receipt.receipt.publication_failures[0];
        if (!failure) throw new Error("settlement fixture publication failure missing");
        failure.path = path;
      },
      (receipt: ReturnType<typeof settlementFixture>, path: string) => {
        receipt.receipt.synced.paths[0] = path;
      },
      (receipt: ReturnType<typeof settlementFixture>, path: string) => {
        const skip = receipt.receipt.skipped[0];
        if (!skip) throw new Error("settlement fixture skip missing");
        skip.paths[0] = path;
      },
      (receipt: ReturnType<typeof settlementFixture>, path: string) => {
        receipt.receipt.loss.known_paths[0] = path;
      },
    ];

    for (const mutateSurface of surfaceMutators) {
      for (const unsafePath of unsafePaths) {
        const settlement = settlementFixture();
        mutateSurface(settlement, unsafePath);
        installConversationItem(
          base({
            type: "message",
            source_session_id: "session-1",
            role: "assistant",
            text: "Unsafe receipt",
            model: "gpt-5.5",
            settlement,
          }),
        );
        await expect(fetchTaskConversation("task-1")).rejects.toThrow(/API schema mismatch/);
      }
    }

    for (const mutateSurface of surfaceMutators) {
      for (const safePath of [
        "unicode/superscript-zero-\u2070.txt",
        "unicode/rocket-🚀.txt",
        "unicode/cafe\u0301.txt",
      ]) {
        const settlement = settlementFixture();
        mutateSurface(settlement, safePath);
        installConversationItem(
          base({
            type: "message",
            source_session_id: "session-1",
            role: "assistant",
            text: "Unicode receipt",
            model: "gpt-5.5",
            settlement,
          }),
        );
        await expect(fetchTaskConversation("task-1")).resolves.toBeDefined();
      }
    }
  });

  it("requires publication count fields as pairs and enforces loss certainty semantics", async () => {
    const malformedReceipts = [
      (() => {
        const settlement = settlementFixture();
        delete (settlement.receipt as { published_count?: number }).published_count;
        return settlement;
      })(),
      (() => {
        const settlement = settlementFixture();
        delete (settlement.receipt as { published_omitted_count?: number }).published_omitted_count;
        return settlement;
      })(),
      (() => {
        const settlement = settlementFixture();
        delete (settlement.receipt as { publication_failures_count?: number }).publication_failures_count;
        return settlement;
      })(),
      (() => {
        const settlement = settlementFixture();
        delete (settlement.receipt as { publication_failures_omitted_count?: number })
          .publication_failures_omitted_count;
        return settlement;
      })(),
      (() => {
        const settlement = settlementFixture();
        settlement.receipt.loss = {
          certainty: "none",
          known_count: 1,
          known_paths: ["impossible.txt"],
          known_paths_omitted_count: 0,
        };
        return settlement;
      })(),
      (() => {
        const settlement = settlementFixture();
        settlement.receipt.loss = {
          certainty: "known",
          known_count: 0,
          known_paths: [],
          known_paths_omitted_count: 0,
        };
        return settlement;
      })(),
      (() => {
        const settlement = settlementFixture();
        settlement.receipt.publication_failures.push({
          path: "site/preview.html",
          reason: "publication_failed",
        });
        settlement.receipt.publication_failures_count = 2;
        return settlement;
      })(),
    ];

    for (const settlement of malformedReceipts) {
      installConversationItem(
        base({
          type: "message",
          source_session_id: "session-1",
          role: "assistant",
          text: "Impossible receipt",
          model: "gpt-5.5",
          settlement,
        }),
      );
      await expect(fetchTaskConversation("task-1")).rejects.toThrow(/API schema mismatch/);
    }

    const oldWorkerSettlement = settlementFixture();
    delete (oldWorkerSettlement.receipt as { published_count?: number }).published_count;
    delete (oldWorkerSettlement.receipt as { published_omitted_count?: number }).published_omitted_count;
    delete (oldWorkerSettlement.receipt as { publication_failures_count?: number }).publication_failures_count;
    delete (oldWorkerSettlement.receipt as { publication_failures_omitted_count?: number })
      .publication_failures_omitted_count;
    installConversationItem(
      base({
        type: "message",
        source_session_id: "session-1",
        role: "assistant",
        text: "Old worker receipt",
        model: "gpt-5.5",
        settlement: oldWorkerSettlement,
      }),
    );
    await expect(fetchTaskConversation("task-1")).resolves.toBeDefined();
  });

  it("accepts the public path sample limit and rejects a count-consistent sample one over it", async () => {
    const paths = Array.from(
      { length: TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT },
      (_, index) => `generated/file-${index}.txt`,
    );
    const settlement = settlementFixture();
    settlement.receipt.synced = { count: 75, paths, paths_omitted_count: 55 };
    settlement.receipt.skipped = [
      {
        source: "pull",
        reason: "save_incomplete",
        count: 75,
        count_certainty: "exact",
        paths,
        paths_omitted_count: 55,
      },
    ];
    settlement.receipt.loss = {
      certainty: "known",
      known_count: 75,
      known_paths: paths,
      known_paths_omitted_count: 55,
    };
    installConversationItem(
      base({
        type: "message",
        source_session_id: "session-1",
        role: "assistant",
        text: "Bounded receipt",
        model: "gpt-5.5",
        settlement,
      }),
    );
    await expect(fetchTaskConversation("task-1")).resolves.toBeDefined();

    settlement.receipt.synced = {
      count: paths.length + 1,
      paths: [...paths, "generated/one-over.txt"],
      paths_omitted_count: 0,
    };
    installConversationItem(
      base({
        type: "message",
        source_session_id: "session-1",
        role: "assistant",
        text: "Malformed bounded receipt",
        model: "gpt-5.5",
        settlement,
      }),
    );
    await expect(fetchTaskConversation("task-1")).rejects.toThrow(/API schema mismatch/);
  });

  it("accepts the public skip-group limit and rejects one group over it", async () => {
    const settlement = settlementFixture();
    settlement.receipt.skipped = Array.from({ length: TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT }, (_, index) => ({
      source: index % 2 === 0 ? "pull" : "project_files",
      reason: "save_incomplete",
      count: 1,
      count_certainty: "exact",
      paths: [`skipped-${index}.txt`],
      paths_omitted_count: 0,
    }));
    installConversationItem(
      base({
        type: "message",
        source_session_id: "session-1",
        role: "assistant",
        text: "Bounded skip groups",
        model: "gpt-5.5",
        settlement,
      }),
    );
    await expect(fetchTaskConversation("task-1")).resolves.toBeDefined();

    settlement.receipt.skipped.push({
      source: "pull",
      reason: "save_incomplete",
      count: 1,
      count_certainty: "exact",
      paths: ["one-over.txt"],
      paths_omitted_count: 0,
    });
    installConversationItem(
      base({
        type: "message",
        source_session_id: "session-1",
        role: "assistant",
        text: "One skip group over",
        model: "gpt-5.5",
        settlement,
      }),
    );
    await expect(fetchTaskConversation("task-1")).rejects.toThrow(/API schema mismatch/);
  });

  it("rejects secret or unknown fields nested inside a message author", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            items: [
              base({
                type: "message",
                source_session_id: "session-1",
                role: "user",
                text: "Unsafe author",
                model: null,
                author: {
                  id: "author-1",
                  name: "Serge",
                  avatar_url: null,
                  email: "must-not-cross@example.test",
                },
              }),
            ],
            next_cursor: null,
            has_more: false,
          }),
      } as Response),
    ) as unknown as typeof fetch;

    await expect(fetchTaskConversation("task-1")).rejects.toThrow(/API schema mismatch/);
  });

  it("rejects malformed nested question options", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            items: [
              base({
                type: "question",
                source_session_id: "session-1",
                question_id: "question-1",
                header: "Choice",
                question: "Pick one",
                options: [{ id: "a", label: "A" }],
                multi_select: false,
                allow_free_text: true,
                status: "pending",
                selected_option_ids: [],
                free_text: null,
              }),
            ],
            next_cursor: null,
            has_more: false,
          }),
      } as Response),
    ) as unknown as typeof fetch;

    await expect(fetchTaskConversation("task-1")).rejects.toThrow(/API schema mismatch/);
  });

  it("accepts the worker Instant Read cap across Cursor and Terra epochs", async () => {
    const workerInstantReadAtCap = "🪁".repeat(280);
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            items: [
              {
                ...base(
                  {
                    type: "instant_read",
                    source_session_id: "cursor-session",
                    text: workerInstantReadAtCap,
                  },
                  1,
                ),
                id: "cursor-instant-read",
                epoch_index: 1,
              },
              {
                ...base(
                  {
                    type: "message",
                    source_session_id: "cursor-session",
                    role: "assistant",
                    text: "Cursor's completed turn",
                    model: "gemini-2.5-pro",
                  },
                  2,
                ),
                id: "cursor-turn",
                epoch_index: 1,
              },
              {
                ...base(
                  {
                    type: "message",
                    source_session_id: "terra-session",
                    role: "assistant",
                    text: "Terra's current turn",
                    model: "gpt-5.6-terra",
                  },
                  1,
                ),
                id: "terra-turn",
                epoch_index: 2,
              },
            ],
            next_cursor: null,
            has_more: false,
          }),
      } as Response),
    ) as unknown as typeof fetch;

    const page = await fetchTaskConversation("task-1");

    expect(TASK_CONVERSATION_INSTANT_READ_MAX_CHARS).toBe(280);
    expect(page.items.map((item) => [item.id, item.epochIndex, item.seq])).toEqual([
      ["cursor-instant-read", 1, 1],
      ["cursor-turn", 1, 2],
      ["terra-turn", 2, 1],
    ]);
    expect(page.items[0]).toMatchObject({
      type: "instant_read",
      sourceSessionId: "cursor-session",
      text: workerInstantReadAtCap,
    });
    expect(Array.from(workerInstantReadAtCap)).toHaveLength(280);
  });

  it("rejects a code-point oversized historical Instant Read note at the API boundary", async () => {
    const oversizedWorkerInstantRead = "🪁".repeat(281);
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            items: [
              base({
                type: "instant_read",
                source_session_id: "session-1",
                text: oversizedWorkerInstantRead,
              }),
            ],
            next_cursor: null,
            has_more: false,
          }),
      } as Response),
    ) as unknown as typeof fetch;

    expect(Array.from(oversizedWorkerInstantRead)).toHaveLength(281);
    await expect(fetchTaskConversation("task-1")).rejects.toThrow(/API schema mismatch/);
  });

  it("rejects unknown secret/native fields instead of stripping them", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            items: [
              {
                ...base({
                  type: "message",
                  source_session_id: "session-1",
                  role: "assistant",
                  text: "Safe text",
                  model: "gpt-5.5",
                }),
                provider_thread_id: "must-not-cross",
              },
            ],
            next_cursor: null,
            has_more: false,
            usage: { cost_usd: 99 },
          }),
      } as Response),
    ) as unknown as typeof fetch;

    await expect(fetchTaskConversation("task-1")).rejects.toThrow(/API schema mismatch/);
  });

  it("parses a collapsed tool group and rejects one with untruncated content", async () => {
    const wireGroup = base({
      type: "tool_group",
      session_id: "session-1",
      from_seq: 2,
      to_seq: 40,
      tool_names: ["Read", "Bash"],
      call_count: 12,
      thinking_count: 3,
      subagent_count: 1,
      previews: ["Reading the router"],
      content_truncated: true,
    });
    installConversationItem(wireGroup);
    const page = await fetchTaskConversation("task-1");
    expect(page.items[0]).toMatchObject({
      type: "tool_group",
      sessionId: "session-1",
      fromSeq: 2,
      toSeq: 40,
      toolNames: ["Read", "Bash"],
      callCount: 12,
      contentTruncated: true,
    });

    installConversationItem({ ...wireGroup, content_truncated: false });
    await expect(fetchTaskConversation("task-1")).rejects.toThrow(/API schema mismatch/);
  });

  it("accepts the tool group name limit and rejects one name over it", async () => {
    const toolNames = (count: number) => Array.from({ length: count }, (_, index) => `tool-${index}`);
    const wireGroup = (tool_names: string[]) =>
      base({
        type: "tool_group",
        session_id: "session-1",
        from_seq: 2,
        to_seq: 40,
        tool_names,
        call_count: tool_names.length,
        thinking_count: 0,
        subagent_count: 0,
        previews: [],
        content_truncated: true,
      });

    installConversationItem(wireGroup(toolNames(TASK_CONVERSATION_TOOL_GROUP_MAX_TOOL_NAMES)));
    const page = await fetchTaskConversation("task-1");
    expect(page.items[0]?.type === "tool_group" ? page.items[0].toolNames : []).toHaveLength(
      TASK_CONVERSATION_TOOL_GROUP_MAX_TOOL_NAMES,
    );

    installConversationItem(wireGroup(toolNames(TASK_CONVERSATION_TOOL_GROUP_MAX_TOOL_NAMES + 1)));
    await expect(fetchTaskConversation("task-1")).rejects.toThrow(/API schema mismatch/);
  });

  it("reads per-tool call counts, accepts a server without them, and rejects too many entries", async () => {
    const wireGroup = (extra: Record<string, unknown>) =>
      base({
        type: "tool_group",
        session_id: "session-1",
        from_seq: 2,
        to_seq: 40,
        tool_names: ["Read"],
        call_count: 3,
        thinking_count: 0,
        subagent_count: 0,
        previews: [],
        content_truncated: true,
        ...extra,
      });
    const calls = (count: number) => Array.from({ length: count }, (_, index) => ({ name: `tool-${index}`, count: 1 }));

    installConversationItem(wireGroup({ tool_calls: [{ name: "Read", count: 3 }] }));
    const page = await fetchTaskConversation("task-1");
    expect(page.items[0]?.type === "tool_group" ? page.items[0].toolCalls : null).toEqual([{ name: "Read", count: 3 }]);

    installConversationItem(wireGroup({}));
    const older = await fetchTaskConversation("task-1");
    expect(older.items[0]?.type === "tool_group" ? older.items[0].toolCalls : "missing").toBeUndefined();

    installConversationItem(wireGroup({ tool_calls: calls(TASK_CONVERSATION_TOOL_GROUP_MAX_TOOL_CALL_ENTRIES) }));
    await fetchTaskConversation("task-1");
    installConversationItem(wireGroup({ tool_calls: calls(TASK_CONVERSATION_TOOL_GROUP_MAX_TOOL_CALL_ENTRIES + 1) }));
    await expect(fetchTaskConversation("task-1")).rejects.toThrow(/API schema mismatch/);
  });

  it("rejects an out-of-contract client page size before fetching", async () => {
    let called = false;
    globalThis.fetch = mock(() => {
      called = true;
      return Promise.reject(new Error("should not fetch"));
    }) as unknown as typeof fetch;

    await expect(fetchTaskConversation("task-1", { limit: 501 })).rejects.toThrow(/between 1 and 500/);
    expect(called).toBe(false);
  });

  it("pins the named task conversation route", () => {
    expect(TASK_CONVERSATION_PATH("task-1")).toBe("/agent/tasks/task-1/conversation");
    expect(TASK_CONVERSATION_INCLUDE_AUTHOR_QUERY_PARAM).toBe("include_author");
    expect(TASK_CONVERSATION_COMPACT_TRIGGERS).toEqual(["manual", "auto", "deferred"]);
  });
});

function base(content: Record<string, unknown>, seq = 1): Record<string, unknown> {
  return {
    id: `message-${seq}`,
    epoch_index: 1,
    seq,
    created_at: `2026-07-27T00:00:0${seq}.000Z`,
    ...content,
  };
}

function installConversationItem(item: Record<string, unknown>): void {
  globalThis.fetch = mock(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ items: [item], next_cursor: null, has_more: false }),
    } as Response),
  ) as unknown as typeof fetch;
}

function settlementFixture() {
  return {
    state: "settlement_failed",
    support_id: null,
    primary: null,
    secondary: null,
    receipt: {
      published: [{ path: "site/index.html", url: "https://example.test/site" }],
      published_count: 1,
      published_omitted_count: 0,
      publication_failures: [{ path: "site/preview.html", reason: "publication_failed" }],
      publication_failures_count: 1,
      publication_failures_omitted_count: 0,
      synced: { count: 1, paths: ["site/index.html"], paths_omitted_count: 0 },
      skipped: [
        {
          source: "pull",
          reason: "save_incomplete",
          count: 2,
          count_certainty: "lower_bound",
          paths: ["known.txt"],
          paths_omitted_count: 0,
        },
      ],
      loss: { certainty: "unknown", known_count: 1, known_paths: ["known.txt"], known_paths_omitted_count: 0 },
    },
  };
}
