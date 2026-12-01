import { describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  clearDeletedTaskPreview,
  MAX_TASK_PREVIEW_BACKFILL_PER_LIST_RESPONSE,
  MAX_TASK_PREVIEW_DISCOVERY_DEPTH,
  MAX_TASK_PREVIEW_DISCOVERY_FILES,
  markTaskPreviewChecked,
  maybeBackfillTaskPreview,
  type PreviewTask,
  persistTaskPreview,
  persistTaskPreviewResolutionFailure,
  resolveTaskPreviewSource,
  scheduleTaskPreviewBackfills,
  TASK_PREVIEW_MIN_STABILITY_MS,
  TASK_PREVIEW_RETRY_COOLDOWN_MS,
  type TaskPreviewBackfillDeps,
  taskPreviewMayNeedBackfill,
  withTaskPreviewLease,
} from "../task-preview-backfill";

const NOW = new Date("2026-07-31T12:00:00.000Z");

function task(overrides: Partial<PreviewTask> = {}): PreviewTask {
  return {
    id: "00000000-0000-4000-8000-000000000123",
    agent_session: { id: "00000000-0000-4000-8000-000000000124" },
    preview_captured_at: null,
    preview_status: null,
    preview_source: null,
    preview_source_content_hash: null,
    preview_checked_at: null,
    last_activity_at: NOW,
    ...overrides,
  };
}

function deps(overrides: Partial<TaskPreviewBackfillDeps> = {}) {
  const calls = {
    resolve: 0,
    capture: 0,
    persist: 0,
    persistResolutionFailure: 0,
    markChecked: 0,
    warnings: 0,
    /** Every warn payload, so a test can assert the failure is diagnosable. */
    warnFields: [] as Array<{ taskId: string; stage?: string; error?: string }>,
  };
  const value: TaskPreviewBackfillDeps = {
    now: () => NOW,
    withLease: async (_taskId, work) => work({ query: async () => ({ rows: [], rowCount: 0 }) } as never),
    refreshState: async (candidate) => candidate,
    resolveSource: async () => {
      calls.resolve += 1;
      return {
        sessionId: "00000000-0000-4000-8000-000000000124",
        cwdPath: "/workspace/project",
        preferredPath: "index.html",
        sourcePath: "index.html",
        sourceHash: "new-hash",
        captureSource: "screenshot",
        artifacts: [{ path: "index.html", mimeType: "text/html" }],
      };
    },
    capture: async () => {
      calls.capture += 1;
      return { status: "ready", jpeg: Buffer.from("jpeg"), source: "screenshot", sourcePath: "index.html" };
    },
    persist: async () => {
      calls.persist += 1;
    },
    persistResolutionFailure: async () => {
      calls.persistResolutionFailure += 1;
    },
    clearDeleted: async () => {},
    markChecked: async () => {
      calls.markChecked += 1;
    },
    warn: (_event, fields) => {
      calls.warnings += 1;
      calls.warnFields.push(fields);
    },
    ...overrides,
  };
  return { calls, value };
}

describe("maybeBackfillTaskPreview", () => {
  test("fresh ready row with the same hash never enqueues", async () => {
    const harness = deps();
    const result = await maybeBackfillTaskPreview(
      task({ preview_status: "ready", preview_captured_at: NOW, preview_source_content_hash: "new-hash" }),
      harness.value,
    );
    expect(result).toBe("same_hash");
    expect(harness.calls.capture).toBe(0);
  });

  test("re-reads preview state after the DB lease so a stale list row cannot duplicate capture", async () => {
    const harness = deps({
      refreshState: async (candidate) => ({
        ...candidate,
        preview_status: "ready",
        preview_captured_at: NOW,
        preview_source_content_hash: "new-hash",
      }),
    });
    expect(await maybeBackfillTaskPreview(task(), harness.value)).toBe("same_hash");
    expect(harness.calls.capture).toBe(0);
  });

  test("old failed or blank rows retry after their durable cooldown even when bytes are unchanged", async () => {
    const harness = deps();
    for (const preview_status of ["failed", "blank"] as const) {
      expect(
        await maybeBackfillTaskPreview(
          task({
            preview_status,
            preview_captured_at: new Date(NOW.getTime() - TASK_PREVIEW_RETRY_COOLDOWN_MS * 2),
            preview_source_content_hash: "new-hash",
          }),
          harness.value,
        ),
      ).toBe("enqueued");
    }
    expect(harness.calls.capture).toBe(2);
  });

  test("changed hash inside the stability floor keeps stale image and does not enqueue", async () => {
    const harness = deps();
    const result = await maybeBackfillTaskPreview(
      task({
        preview_status: "ready",
        preview_captured_at: new Date(NOW.getTime() - TASK_PREVIEW_MIN_STABILITY_MS + 1),
        preview_source_content_hash: "old-hash",
      }),
      harness.value,
    );
    expect(result).toBe("stability");
    expect(harness.calls.capture).toBe(0);
  });

  test("changed hash after the stability floor captures and persists", async () => {
    const harness = deps();
    const result = await maybeBackfillTaskPreview(
      task({
        preview_status: "ready",
        preview_captured_at: new Date(NOW.getTime() - TASK_PREVIEW_MIN_STABILITY_MS - 1),
        preview_source_content_hash: "old-hash",
      }),
      harness.value,
    );
    expect(result).toBe("enqueued");
    expect(harness.calls.capture).toBe(1);
    expect(harness.calls.persist).toBe(1);
  });

  test("recent failed or blank rows remain cooled down across fresh dependency/module state", async () => {
    for (const preview_status of ["failed", "blank"] as const) {
      const one = deps();
      const two = deps();
      const candidate = task({
        preview_status,
        preview_captured_at: new Date(NOW.getTime() - TASK_PREVIEW_RETRY_COOLDOWN_MS + 1),
        preview_source_content_hash: "old-hash",
      });
      expect(await maybeBackfillTaskPreview(candidate, one.value)).toBe("cooldown");
      expect(await maybeBackfillTaskPreview(candidate, two.value)).toBe("cooldown");
      expect(one.calls.capture + two.calls.capture).toBe(0);
      expect(one.calls.resolve + two.calls.resolve).toBe(0);
    }
  });

  test("source discovery failures persist a durable cooldown before returning fail-open", async () => {
    const harness = deps({
      resolveSource: async () => {
        harness.calls.resolve += 1;
        throw new Error("workspace scan failed");
      },
    });

    expect(await maybeBackfillTaskPreview(task(), harness.value)).toBe("enqueued");
    expect(harness.calls.resolve).toBe(1);
    expect(harness.calls.persistResolutionFailure).toBe(1);
    expect(harness.calls.capture).toBe(0);
    expect(harness.calls.warnings).toBe(1);
  });

  /**
   * Production, 2026-08-06: `task_preview_backfill_failed` was the only failure
   * signature in the live worker log — 4 warnings in 25 minutes across 2 tasks,
   * each retrying and failing again — and it carried nothing but a task id. The
   * catch swallowed the reason and the durable cooldown then hid the symptom,
   * so the warning proved which tasks broke and nothing about why.
   *
   * These pin the warning as diagnosable: which stage failed, and what failed.
   */
  describe("a swallowed preview failure is diagnosable from the log alone", () => {
    test("source-discovery failure names its stage and error", async () => {
      const harness = deps({
        resolveSource: async () => {
          throw new TypeError("workspace scan failed");
        },
      });

      await maybeBackfillTaskPreview(task(), harness.value);

      expect(harness.calls.warnFields).toEqual([
        { taskId: task().id, stage: "resolve_source", error: "type_error (21 chars)" },
      ]);
    });

    test("capture failure is attributed to capture, not to source discovery", async () => {
      const harness = deps({
        capture: async () => {
          throw new Error("screenshot timed out");
        },
      });

      await maybeBackfillTaskPreview(task(), harness.value);

      // The two stages were indistinguishable before: both logged the same
      // bare line, so an operator could not tell resolution from capture.
      expect(harness.calls.warnFields).toEqual([{ taskId: task().id, stage: "capture", error: "other (20 chars)" }]);
    });

    test("a non-Error throw still yields a reason instead of an empty field", async () => {
      const harness = deps({
        capture: async () => {
          throw "boom";
        },
      });

      await maybeBackfillTaskPreview(task(), harness.value);

      expect(harness.calls.warnFields[0]?.error).toBe("non_error_throw (4 chars)");
    });

    /**
     * This test previously asserted only `not.toContain(secret)` against a
     * 484-character secret while the reason truncated the message at 120. That
     * made it pass while 96 characters of the secret were being logged —
     * a guard that could not fail. Assert on SUBSTRINGS, and on the message
     * text itself, so truncation can never satisfy it again.
     */
    test("the reason never carries any part of the message into operational logs", async () => {
      const secret = `tok_${"S3CRET".repeat(80)}`;
      const message = `upload rejected: ${secret}`;
      const harness = deps({
        capture: async () => {
          throw new Error(message);
        },
      });

      await maybeBackfillTaskPreview(task(), harness.value);

      const reason = harness.calls.warnFields[0]?.error;
      // Present first: an absent field would satisfy every check below vacuously.
      expect(reason).toBeString();
      expect(reason).toBe(`other (${message.length} chars)`);
      // The leak this test exists to catch: any fragment of the secret, and any
      // fragment of the surrounding message, at any offset.
      expect(reason).not.toContain("S3CRET");
      expect(reason).not.toContain("tok_");
      expect(reason).not.toContain("upload rejected");
      // Length is a number, so the reason cannot grow with the payload.
      expect((reason ?? "").length).toBeLessThan(40);
    });

    /**
     * The review that produced this: reporting only the error CLASS made both
     * production paths emit a bare `Error`, so an operator still could not tell
     * a missing artifact from a screenshot timeout. The category must come from
     * a code-controlled constant (Node `errno` or an Error subclass) looked up
     * in a closed table — never from message text.
     */
    test("two generic Errors with different causes classify differently", async () => {
      const missing = Object.assign(new Error("no such file or directory, open 'x'"), { code: "ENOENT" });
      const timedOut = Object.assign(new Error("operation timed out"), { code: "ETIMEDOUT" });

      const a = deps({
        capture: async () => {
          throw missing;
        },
      });
      await maybeBackfillTaskPreview(task(), a.value);
      const b = deps({
        capture: async () => {
          throw timedOut;
        },
      });
      await maybeBackfillTaskPreview(task(), b.value);

      // Both are plain `Error`; only the closed classification separates them.
      expect(a.calls.warnFields[0]?.error).toStartWith("missing_file");
      expect(b.calls.warnFields[0]?.error).toStartWith("timeout");
      expect(a.calls.warnFields[0]?.error).not.toBe(b.calls.warnFields[0]?.error);
    });

    test("an attacker-chosen code or name cannot pass through the classifier", async () => {
      const spoofed = Object.assign(new Error("boom"), { code: "sk-live-LEAKED-VIA-CODE" });
      spoofed.name = "tok_LEAKED_VIA_NAME";
      const harness = deps({
        capture: async () => {
          throw spoofed;
        },
      });

      await maybeBackfillTaskPreview(task(), harness.value);

      const reason = harness.calls.warnFields[0]?.error;
      // Unrecognised values collapse to the literal `other`, never echo.
      expect(reason).toBe("other (4 chars)");
      expect(reason).not.toContain("sk-live");
      expect(reason).not.toContain("tok_");
    });

    /**
     * A thrown value need not be stringifiable. `Object.create(null)` has no
     * `Symbol.toPrimitive` and throws `No default value`; an object with a
     * throwing `toString` throws whatever it likes; a Proxy can throw from a
     * property getter. Coercing any of these inside the catch made the
     * formatter throw, which escaped `maybeBackfillTaskPreview` and defeated
     * the fail-open contract the warning exists to serve — no warning at all.
     */
    test("an unstringifiable throw still fails open and still warns", async () => {
      const hostile: Array<[string, unknown]> = [
        ["null-prototype object", Object.create(null)],
        [
          "throwing toString",
          {
            toString() {
              throw new Error("nope");
            },
          },
        ],
        [
          // `instanceof` invokes [[GetPrototypeOf]], which a Proxy can trap.
          "throwing getPrototypeOf trap",
          new Proxy(
            {},
            {
              getPrototypeOf() {
                throw new Error("trap fired");
              },
            },
          ),
        ],
        [
          "throwing property getter",
          new Proxy(new Error("boom"), {
            get(target, prop) {
              if (prop === "code" || prop === "name") throw new Error("nope");
              return Reflect.get(target, prop);
            },
          }),
        ],
      ];

      for (const [label, thrown] of hostile) {
        const harness = deps({
          capture: async () => {
            throw thrown;
          },
        });

        // Must not reject: this is the fail-open contract.
        expect(await maybeBackfillTaskPreview(task(), harness.value)).toBe("enqueued");
        expect(harness.calls.warnings, label).toBe(1);
        expect(harness.calls.warnFields[0]?.stage, label).toBe("capture");
        expect(harness.calls.warnFields[0]?.error, label).toBeString();
      }
    });

    test("a non-Error throw reports its type and size, never its value", async () => {
      const harness = deps({
        capture: async () => {
          throw "sk-live-DO-NOT-LOG";
        },
      });

      await maybeBackfillTaskPreview(task(), harness.value);

      const reason = harness.calls.warnFields[0]?.error;
      expect(reason).toBe("non_error_throw (18 chars)");
      expect(reason).not.toContain("sk-live");
    });
  });

  test("resolution failure cooldown preserves the last good preview metadata", async () => {
    const queries: string[] = [];
    await persistTaskPreviewResolutionFailure(
      {
        query: async (sql: string) => {
          queries.push(sql);
          return { rows: [], rowCount: 1 };
        },
      } as never,
      task(),
      NOW,
    );

    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("ON CONFLICT (task_id) DO UPDATE SET");
    expect(queries[0]).toContain("status = 'failed'");
    expect(queries[0]).not.toContain("last_good_thumbnail_url = EXCLUDED");
    expect(queries[0]).not.toContain("source_path = EXCLUDED");
    expect(queries[0]).not.toContain("source_content_hash = EXCLUDED");
  });

  test("never captures when no preferred artifact exists", async () => {
    const harness = deps({ resolveSource: async () => null });
    expect(await maybeBackfillTaskPreview(task(), harness.value)).toBe("no_preferred_path");
    expect(harness.calls.capture).toBe(0);
  });

  test("stores content kinds for an unrenderable task without launching Chromium", async () => {
    let persistedKinds: string[] = [];
    const harness = deps({
      resolveSource: async () => ({
        unrenderable: true,
        sessionId: "00000000-0000-4000-8000-000000000124",
        sourcePath: "__task_preview_unrenderable__",
        sourceHash: "markdown-catalog",
        artifacts: [{ path: "notes.md", mimeType: "text/markdown" }],
      }),
      persist: async (input) => {
        persistedKinds = input.contentKinds;
      },
    });
    expect(await maybeBackfillTaskPreview(task(), harness.value)).toBe("no_preferred_path");
    expect(harness.calls.capture).toBe(0);
    expect(persistedKinds).toEqual(["markdown"]);
  });

  test("clears the last good image only after the selected artifact is gone", async () => {
    let cleared = 0;
    const harness = deps({
      resolveSource: async () => ({ deleted: true }),
      clearDeleted: async () => {
        cleared += 1;
      },
    });
    expect(await maybeBackfillTaskPreview(task(), harness.value)).toBe("deleted");
    expect(cleared).toBe(1);
    expect(harness.calls.capture).toBe(0);
  });

  test("generated covers are an auto-recapture opt-out", async () => {
    const harness = deps();
    expect(await maybeBackfillTaskPreview(task({ preview_source: "generated" }), harness.value)).toBe("generated");
    expect(harness.calls.resolve).toBe(0);
    expect(harness.calls.capture).toBe(0);
  });

  test("caps one response at twelve jobs and runs at most two source scans concurrently", async () => {
    let releaseScans: (() => void) | undefined;
    const scansBlocked = new Promise<void>((resolve) => {
      releaseScans = resolve;
    });
    let started = 0;
    let active = 0;
    let peak = 0;
    const harness = deps({
      resolveSource: async () => {
        started += 1;
        active += 1;
        peak = Math.max(peak, active);
        await scansBlocked;
        active -= 1;
        return null;
      },
    });
    const scheduled = scheduleTaskPreviewBackfills(
      Array.from({ length: 30 }, (_, index) =>
        task({ id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}` }),
      ),
      harness.value,
    );
    expect(scheduled).toBe(MAX_TASK_PREVIEW_BACKFILL_PER_LIST_RESPONSE);
    await Bun.sleep(0);
    expect(started).toBe(2);
    expect(peak).toBe(2);
    releaseScans?.();
    for (let attempt = 0; attempt < 20 && started < scheduled; attempt += 1) await Bun.sleep(0);
    expect(started).toBe(scheduled);
    expect(peak).toBe(2);
    await Bun.sleep(0);
  });

  test("a full page of cold rows cannot starve a changed ready preview", async () => {
    const readyTaskId = "00000000-0000-4000-8000-999999999999";
    const resolvedTaskIds: string[] = [];
    const harness = deps({
      resolveSource: async (candidate) => {
        resolvedTaskIds.push(candidate.id);
        return {
          sessionId: candidate.agent_session?.id ?? "00000000-0000-4000-8000-000000000124",
          cwdPath: "/workspace/project",
          preferredPath: "index.html",
          sourcePath: "index.html",
          sourceHash: "new-hash",
          captureSource: "screenshot",
          artifacts: [{ path: "index.html", mimeType: "text/html" }],
        };
      },
    });
    const coldTasks = Array.from({ length: 20 }, (_, index) =>
      task({ id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}` }),
    );
    const changedReadyTask = task({
      id: readyTaskId,
      preview_status: "ready",
      preview_captured_at: new Date(NOW.getTime() - TASK_PREVIEW_MIN_STABILITY_MS - 1),
      preview_source_content_hash: "old-hash",
    });

    const scheduled = scheduleTaskPreviewBackfills([...coldTasks, changedReadyTask], harness.value);

    expect(scheduled).toBe(MAX_TASK_PREVIEW_BACKFILL_PER_LIST_RESPONSE);
    for (let attempt = 0; attempt < 40 && resolvedTaskIds.length < scheduled; attempt += 1) await Bun.sleep(0);
    expect(resolvedTaskIds).toContain(readyTaskId);
    expect(resolvedTaskIds).toHaveLength(scheduled);
  });

  test("a reload does not duplicate a capture already in flight", async () => {
    let releaseCapture: (() => void) | undefined;
    const captureBlocked = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    const harness = deps({
      capture: async () => {
        harness.calls.capture += 1;
        await captureBlocked;
        return { status: "ready", jpeg: Buffer.from("jpeg"), source: "screenshot", sourcePath: "index.html" };
      },
    });
    expect(scheduleTaskPreviewBackfills([task()], harness.value)).toBe(1);
    expect(scheduleTaskPreviewBackfills([task()], harness.value)).toBe(0);
    await Bun.sleep(0);
    expect(harness.calls.capture).toBe(1);
    releaseCapture?.();
    await Bun.sleep(0);
  });

  test("outer backfill failures retain a bounded stage and reason", async () => {
    const harness = deps({
      withLease: async () => {
        throw new TypeError("lease acquisition failed");
      },
    });

    expect(scheduleTaskPreviewBackfills([task()], harness.value)).toBe(1);
    for (let attempt = 0; attempt < 20 && harness.calls.warnFields.length === 0; attempt += 1) {
      await Bun.sleep(0);
    }

    expect(harness.calls.warnFields).toEqual([
      { taskId: task().id, stage: "backfill", error: "type_error (24 chars)" },
    ]);
  });

  test("blank re-capture persistence retains last_good_thumbnail_url", async () => {
    const queries: string[] = [];
    const artifactsDir = join(tmpdir(), `somic-preview-persist-${crypto.randomUUID()}`);
    await mkdir(artifactsDir, { recursive: true });
    try {
      await persistTaskPreview(
        {
          query: async (sql: string) => {
            queries.push(sql);
            return { rows: [], rowCount: 1 };
          },
        } as never,
        artifactsDir,
        {
          taskId: "00000000-0000-4000-8000-000000000123",
          sessionId: "00000000-0000-4000-8000-000000000124",
          sourcePath: "index.html",
          sourceHash: "hash",
          contentKinds: ["html"],
          capturedAt: NOW,
          result: { status: "blank", source: "screenshot", sourcePath: "index.html" },
        },
      );
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain("ON CONFLICT (task_id) DO UPDATE SET");
      expect(queries[0]).not.toContain("last_good_thumbnail_url =");
      expect(queries[0]).not.toContain("thumbnail_url = EXCLUDED.thumbnail_url");
    } finally {
      await rm(artifactsDir, { recursive: true, force: true });
    }
  });

  test("a failed DB write restores the prior JPEG instead of exposing uncommitted bytes", async () => {
    const artifactsDir = join(tmpdir(), `somic-preview-rollback-${crypto.randomUUID()}`);
    const taskId = "00000000-0000-4000-8000-000000000123";
    const previewPath = join(artifactsDir, "task-previews", `${taskId}.jpg`);
    await mkdir(join(artifactsDir, "task-previews"), { recursive: true });
    await Bun.write(previewPath, "old-jpeg");
    try {
      await expect(
        persistTaskPreview(
          {
            query: async () => {
              throw new Error("db unavailable");
            },
          } as never,
          artifactsDir,
          {
            taskId,
            sessionId: "00000000-0000-4000-8000-000000000124",
            sourcePath: "index.html",
            sourceHash: "hash",
            contentKinds: ["html"],
            capturedAt: NOW,
            result: {
              status: "ready",
              jpeg: Buffer.from("new-jpeg"),
              source: "screenshot",
              sourcePath: "index.html",
            },
          },
        ),
      ).rejects.toThrow("db unavailable");
      expect(await Bun.file(previewPath).text()).toBe("old-jpeg");
    } finally {
      await rm(artifactsDir, { recursive: true, force: true });
    }
  });

  test("durable-only HTML remains a capture source after the cwd is torn down", async () => {
    const bytes = Buffer.from("<main>durable preview</main>");
    const storage = storageWith({ "projects/p/index.html": bytes });
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM agent_sessions")) {
          return {
            rows: [
              {
                id: "00000000-0000-4000-8000-000000000124",
                cwd_path: `/missing/${crypto.randomUUID()}`,
                project_id: "project-1",
                previous_source_path: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("FROM project_files")) {
          return {
            rows: [
              {
                source_path: "index.html",
                storage_path: "projects/p/index.html",
                mime_type: "text/html",
                size_bytes: bytes.byteLength,
                metadata: { workspace_read_provenance: "descriptor_bound_single_link" },
                deleted_at: null,
              },
            ],
            rowCount: 1,
          };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    };

    const source = await resolveTaskPreviewSource(pool as never, storage, task());
    if (!source || "deleted" in source || "unrenderable" in source) throw new Error("expected durable source");
    expect(source.preferredPath).toBe("index.html");
    expect((await source.readDurableFile?.("index.html"))?.bytes).toEqual(bytes);
  });

  test("a torn-down cwd without a durable tombstone does not erase the last good preview", async () => {
    const pool = previewSourcePool({
      cwdPath: `/missing/${crypto.randomUUID()}`,
      previousSourcePath: "index.html",
      durableRows: [],
    });
    expect(await resolveTaskPreviewSource(pool as never, storageWith({}), task())).toBeNull();
  });

  test("a durable deletion tombstone proves the selected artifact is gone", async () => {
    const pool = previewSourcePool({
      cwdPath: `/missing/${crypto.randomUUID()}`,
      previousSourcePath: "index.html",
      durableRows: [{ ...durableRow("index.html", null, "text/html", 0), deleted_at: NOW }],
    });
    expect(await resolveTaskPreviewSource(pool as never, storageWith({}), task())).toEqual({ deleted: true });
  });

  /**
   * A project above the cap used to throw, and because the failure was stored as
   * a retryable status the 15-minute cooldown re-admitted it forever. Production
   * 2026-08-07: two tasks in an 11,941-row project looping for over a day.
   *
   * Discovery must now degrade to the newest candidates instead. The assertions
   * that matter are that it does NOT throw and that it still finds a usable
   * source — a test that only checked the row count would pass even if the
   * function returned nothing useful.
   */
  test("durable discovery degrades to the newest candidates instead of failing forever", async () => {
    let durableQueryParams: unknown[] | undefined;
    let durableSql = "";
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("FROM agent_sessions")) {
          return {
            rows: [
              {
                id: "00000000-0000-4000-8000-000000000124",
                cwd_path: `/missing/${crypto.randomUUID()}`,
                project_id: "project-1",
                previous_source_path: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("FROM project_files")) {
          durableQueryParams = params;
          durableSql = sql;
          // The database applies ORDER BY + LIMIT, so a caller can never receive
          // more than the cap. Newest-first: index 0 is the most recent.
          const rows = [
            durableRow("index.html", "durable/index.html", "text/html", 19),
            ...Array.from({ length: MAX_TASK_PREVIEW_DISCOVERY_FILES - 1 }, (_, index) =>
              durableRow(`older-${index}.md`, null, "text/markdown", 1),
            ),
          ];
          return { rows, rowCount: rows.length };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    };

    const source = await resolveTaskPreviewSource(
      pool as never,
      storageWith({ "durable/index.html": Buffer.from("<html>newest</html>") }),
      task(),
    );

    // Ordering is the contract: recency, not the old alphabetical order.
    expect(durableSql).toContain("ORDER BY pf.updated_at DESC");
    // The cap is now a plain LIMIT — no sentinel row, so no throw path remains.
    expect(durableQueryParams).toEqual([
      "project-1",
      "workspace_read_provenance",
      ["descriptor_bound_single_link", "validated_request_body", "project_drive_mirror"],
      MAX_TASK_PREVIEW_DISCOVERY_FILES,
    ]);
    expect(source).not.toBeNull();
  });

  /**
   * Workspace sync repoints an existing row's current_version_id, and
   * trg_project_files_updated_at (migration 056) bumps `updated_at` while
   * `created_at` stays at first upload. Ordering by creation would rank a
   * long-lived, actively edited index.html behind every newer file. Measured on
   * the project that triggered this fix: 162 rows are newer than its index.html
   * by created_at, but only 4 by updated_at.
   */
  /**
   * A soft delete bumps `updated_at` through `trg_project_files_updated_at`, so a
   * bulk deletion produces cap-many RECENTLY UPDATED tombstones. If the cap were
   * applied before the active filter, those tombstones would fill the result and
   * a live artifact just below the cap would never be considered — reinstating
   * the permanent-failure this PR removes.
   */
  test("recent tombstones cannot crowd a live artifact out of the cap", async () => {
    let durableSql = "";
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM agent_sessions")) {
          return {
            rows: [
              {
                id: "00000000-0000-4000-8000-000000000124",
                cwd_path: `/missing/${crypto.randomUUID()}`,
                project_id: "project-1",
                previous_source_path: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("FROM project_files")) {
          durableSql = sql;
          // The DB applies the filter; a correct query never returns tombstones,
          // so the live artifact survives regardless of how many were deleted.
          return { rows: [durableRow("index.html", "durable/index.html", "text/html", 19)], rowCount: 1 };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    };

    const source = await resolveTaskPreviewSource(
      pool as never,
      storageWith({ "durable/index.html": Buffer.from("<html>edited</html>") }),
      task(),
    );

    // The cap must measure USABLE candidates: both filters have to precede LIMIT.
    expect(durableSql).toContain("pf.deleted_at IS NULL");
    expect(durableSql).toContain("pfv.storage_path IS NOT NULL");
    const deletedAt = durableSql.indexOf("pf.deleted_at IS NULL");
    const limitAt = durableSql.indexOf("LIMIT");
    expect(deletedAt).toBeLessThan(limitAt);
    expect(source).not.toBeNull();
  });

  test("untrusted durable rows cannot crowd a trusted artifact out of the cap", async () => {
    let durableSql = "";
    let durableQueryParams: unknown[] | undefined;
    const trustedHtml = Buffer.from("<html>trusted</html>");
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("FROM agent_sessions")) {
          return {
            rows: [
              {
                id: "00000000-0000-4000-8000-000000000124",
                cwd_path: `/missing/${crypto.randomUUID()}`,
                project_id: "project-1",
                previous_source_path: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("FROM project_files")) {
          durableSql = sql;
          durableQueryParams = params;
          // The DB applies the trusted-provenance predicate before the cap, so
          // newer user uploads without workspace_read_provenance never consume
          // the candidate budget ahead of this older workspace artifact.
          return {
            rows: [durableRow("index.html", "durable/index.html", "text/html", trustedHtml.byteLength)],
            rowCount: 1,
          };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    };

    const source = await resolveTaskPreviewSource(
      pool as never,
      storageWith({ "durable/index.html": trustedHtml }),
      task(),
    );

    expect(durableSql).toContain("pf.metadata ->> $2 = ANY($3::text[])");
    const provenanceAt = durableSql.indexOf("pf.metadata ->> $2 = ANY($3::text[])");
    const limitAt = durableSql.indexOf("LIMIT");
    expect(provenanceAt).toBeGreaterThanOrEqual(0);
    expect(provenanceAt).toBeLessThan(limitAt);
    expect(durableQueryParams).toEqual([
      "project-1",
      "workspace_read_provenance",
      ["descriptor_bound_single_link", "validated_request_body", "project_drive_mirror"],
      MAX_TASK_PREVIEW_DISCOVERY_FILES,
    ]);
    expect(source).not.toBeNull();
  });

  /**
   * #1677 stopped the durable query throwing above its cap. The disk scan has the
   * same shape and threw in its place: production 2026-08-10 showed three tasks
   * still looping, with the error moving from `other (50 chars)` (durable) to
   * `other (35 chars)` (WorkspaceScanLimitError). Because a preview failure is
   * recorded as a RETRYABLE status, the 15-minute cooldown re-admits the task
   * forever.
   *
   * A workspace too large to scan must therefore degrade to durable-only
   * discovery, not take the whole resolution down.
   */
  test("an unscannable workspace still resolves from durable rows", async () => {
    // A REAL scan-limit condition, not a missing directory: nest deeper than
    // MAX_TASK_PREVIEW_DISCOVERY_DEPTH so the scan raises WorkspaceScanLimitError,
    // which is the error production actually reported as `other (35 chars)`.
    // A nonexistent path does NOT reproduce this — it fails elsewhere and is
    // already handled, so a test using one passes with the guards removed.
    const root = join(tmpdir(), `preview-depth-${crypto.randomUUID()}`);
    const deep = join(root, ...Array.from({ length: MAX_TASK_PREVIEW_DISCOVERY_DEPTH + 6 }, (_, i) => `d${i}`));
    await mkdir(deep, { recursive: true });
    await Bun.write(join(deep, "buried.html"), "<html>buried</html>");

    try {
      const pool = {
        query: async (sql: string) => {
          if (sql.includes("FROM agent_sessions")) {
            return {
              rows: [
                {
                  id: "00000000-0000-4000-8000-000000000124",
                  cwd_path: root,
                  project_id: "project-1",
                  previous_source_path: null,
                },
              ],
              rowCount: 1,
            };
          }
          if (sql.includes("FROM project_files")) {
            return { rows: [durableRow("index.html", "durable/index.html", "text/html", 19)], rowCount: 1 };
          }
          throw new Error(`unexpected query: ${sql}`);
        },
      };

      const source = await resolveTaskPreviewSource(
        pool as never,
        storageWith({ "durable/index.html": Buffer.from("<html>edited</html>") }),
        task(),
      );

      // Not merely "did not throw": the durable artifact must still be selected,
      // or the task records another failure and keeps looping.
      expect(source).not.toBeNull();
      expect((source as { sourcePath?: string }).sourcePath).toBe("index.html");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  test("an old but recently edited file still ranks as a current candidate", async () => {
    let durableSql = "";
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM agent_sessions")) {
          return {
            rows: [
              {
                id: "00000000-0000-4000-8000-000000000124",
                cwd_path: `/missing/${crypto.randomUUID()}`,
                project_id: "project-1",
                previous_source_path: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("FROM project_files")) {
          durableSql = sql;
          // The DB applies the ordering, so what a created_at sort would have
          // pushed past the cap arrives first under updated_at.
          return {
            rows: [durableRow("index.html", "durable/index.html", "text/html", 19)],
            rowCount: 1,
          };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    };

    const source = await resolveTaskPreviewSource(
      pool as never,
      storageWith({ "durable/index.html": Buffer.from("<html>edited</html>") }),
      task(),
    );

    // Creation time would be the wrong axis; assert the modification one.
    expect(durableSql).toContain("ORDER BY pf.updated_at DESC");
    expect(durableSql).not.toContain("pf.created_at");
    expect(source).not.toBeNull();
  });

  test("image-only tasks select their own images for the collage tier", async () => {
    const imageA = Buffer.from("image-a");
    const imageB = Buffer.from("image-b");
    const storage = storageWith({ "projects/p/a.png": imageA, "projects/p/b.png": imageB });
    const pool = {
      query: async (sql: string) => {
        if (sql.includes("FROM agent_sessions")) {
          return {
            rows: [
              {
                id: "00000000-0000-4000-8000-000000000124",
                cwd_path: `/missing/${crypto.randomUUID()}`,
                project_id: "project-1",
                previous_source_path: null,
              },
            ],
            rowCount: 1,
          };
        }
        return {
          rows: [
            durableRow("a.png", "projects/p/a.png", "image/png", imageA.byteLength),
            durableRow("b.png", "projects/p/b.png", "image/png", imageB.byteLength),
          ],
          rowCount: 2,
        };
      },
    };
    const source = await resolveTaskPreviewSource(pool as never, storage, task());
    if (!source || "deleted" in source || "unrenderable" in source) throw new Error("expected collage source");
    expect(source.preferredPath).toBeNull();
    expect(source.sourcePath).toBe("a.png|b.png");
  });

  test("composite preview source tombstones clear a deleted collage", async () => {
    const deletionQueries: unknown[][] = [];
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("FROM agent_sessions")) {
          return {
            rows: [
              {
                id: "00000000-0000-4000-8000-000000000124",
                cwd_path: `/missing/${crypto.randomUUID()}`,
                project_id: "project-1",
                previous_source_path: "a.png|b.png",
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes("FROM project_files")) {
          if (sql.includes("= ANY($2::text[])")) {
            deletionQueries.push(params ?? []);
            const rows = [
              { ...durableRow("a.png", null, "image/png", 0), deleted_at: NOW },
              { ...durableRow("b.png", null, "image/png", 0), deleted_at: NOW },
            ];
            return { rows, rowCount: rows.length };
          }
          return { rows: [], rowCount: 0 };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    };

    await expect(resolveTaskPreviewSource(pool as never, storageWith({}), task())).resolves.toEqual({ deleted: true });
    expect(deletionQueries).toEqual([["project-1", ["a.png", "b.png"]]]);
  });

  test("deleted preview persistence clears the URL and removes only that task JPEG", async () => {
    const artifactsDir = join(tmpdir(), `somic-preview-delete-${crypto.randomUUID()}`);
    const previewDir = join(artifactsDir, "task-previews");
    const taskId = "00000000-0000-4000-8000-000000000123";
    await mkdir(previewDir, { recursive: true });
    await Bun.write(join(previewDir, `${taskId}.jpg`), "jpeg");
    let query = "";
    try {
      await clearDeletedTaskPreview(
        {
          query: async (sql: string) => {
            query = sql;
            return { rows: [], rowCount: 1 };
          },
        } as never,
        artifactsDir,
        taskId,
      );
      expect(query).toContain("last_good_thumbnail_url = NULL");
      expect(await Bun.file(join(previewDir, `${taskId}.jpg`)).exists()).toBe(false);
    } finally {
      await rm(artifactsDir, { recursive: true, force: true });
    }
  });

  test("a process that loses the DB advisory lease never enters capture work", async () => {
    let workCalls = 0;
    let releases = 0;
    const client = {
      query: async (sql: string) => ({ rows: sql.includes("pg_try_advisory_lock") ? [{ acquired: false }] : [] }),
      release: () => {
        releases += 1;
      },
    };
    const result = await withTaskPreviewLease(
      { connect: async () => client } as never,
      "00000000-0000-4000-8000-000000000123",
      async () => {
        workCalls += 1;
        return "captured";
      },
    );
    expect(result).toBeNull();
    expect(workCalls).toBe(0);
    expect(releases).toBe(1);
  });
});

function durableRow(path: string, storagePath: string | null, mimeType: string, size: number) {
  return {
    source_path: path,
    storage_path: storagePath,
    mime_type: mimeType,
    size_bytes: size,
    metadata: { workspace_read_provenance: "descriptor_bound_single_link" },
    deleted_at: null,
  };
}

function previewSourcePool(options: { cwdPath: string; previousSourcePath: string | null; durableRows: unknown[] }) {
  return {
    query: async (sql: string) => {
      if (sql.includes("FROM agent_sessions")) {
        return {
          rows: [
            {
              id: "00000000-0000-4000-8000-000000000124",
              cwd_path: options.cwdPath,
              project_id: "project-1",
              previous_source_path: options.previousSourcePath,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM project_files"))
        return { rows: options.durableRows, rowCount: options.durableRows.length };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
}

function storageWith(files: Record<string, Buffer>): StorageDriver {
  return {
    kind: "local",
    head: async (key) => {
      const bytes = files[key];
      return bytes ? { size: bytes.byteLength, etag: "test", contentType: "application/octet-stream" } : null;
    },
    getStream: async (key) => {
      const bytes = files[key];
      if (!bytes) throw new Error("missing storage fixture");
      return new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes));
          controller.close();
        },
      });
    },
    put: async () => ({ etag: "test" }),
    delete: async () => {},
    copy: async () => {},
  };
}

/**
 * Every chat on a list page used to be scheduled, and the UI refetches the
 * whole list after any response that reports scheduled work — so a boot with
 * nothing to capture still downloaded the list twice.
 */
describe("only previews that can still owe a capture are scheduled", () => {
  const LONG_AGO = new Date(NOW.getTime() - TASK_PREVIEW_MIN_STABILITY_MS - TASK_PREVIEW_RETRY_COOLDOWN_MS);
  const BEFORE_LONG_AGO = new Date(LONG_AGO.getTime() - 1000);
  const AFTER_LONG_AGO = new Date(LONG_AGO.getTime() + 1000);

  function current(id: string, overrides: Partial<PreviewTask> = {}) {
    return task({
      id,
      preview_status: "ready",
      preview_captured_at: LONG_AGO,
      preview_checked_at: LONG_AGO,
      preview_source_content_hash: "hash",
      last_activity_at: BEFORE_LONG_AGO,
      ...overrides,
    });
  }

  test("a page of ready previews whose chats have not moved schedules nothing", () => {
    const harness = deps();
    const page = Array.from({ length: 24 }, (_, index) =>
      current(`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`),
    );

    expect(scheduleTaskPreviewBackfills(page, harness.value)).toBe(0);
    expect(harness.calls.resolve).toBe(0);
  });

  test("missing previews are scheduled", () => {
    expect(taskPreviewMayNeedBackfill(task(), NOW)).toBeTrue();
    expect(taskPreviewMayNeedBackfill(task({ preview_status: "ready", preview_captured_at: null }), NOW)).toBeTrue();
  });

  test("a ready preview is stale once its chat moved after the last look, outside the stability window", () => {
    expect(taskPreviewMayNeedBackfill(current("a", { last_activity_at: AFTER_LONG_AGO }), NOW)).toBeTrue();
    // A check after that activity already found the bytes unchanged.
    expect(
      taskPreviewMayNeedBackfill(
        current("a", { last_activity_at: AFTER_LONG_AGO, preview_checked_at: new Date(AFTER_LONG_AGO.getTime() + 1) }),
        NOW,
      ),
    ).toBeFalse();
    // Inside the stability window a capture would be refused anyway.
    expect(
      taskPreviewMayNeedBackfill(
        current("a", { preview_captured_at: new Date(NOW.getTime() - 1000), last_activity_at: NOW }),
        NOW,
      ),
    ).toBeFalse();
  });

  test("failed previews retry on their cooldown; blank ones only once the chat moved", () => {
    const cooled = new Date(NOW.getTime() - TASK_PREVIEW_RETRY_COOLDOWN_MS);
    const cooling = new Date(NOW.getTime() - TASK_PREVIEW_RETRY_COOLDOWN_MS + 1);
    const failed = { preview_status: "failed" as const, last_activity_at: BEFORE_LONG_AGO };
    expect(taskPreviewMayNeedBackfill(task({ ...failed, preview_captured_at: cooled }), NOW)).toBeTrue();
    expect(taskPreviewMayNeedBackfill(task({ ...failed, preview_captured_at: cooling }), NOW)).toBeFalse();

    const blank = { preview_status: "blank" as const, preview_captured_at: cooled };
    expect(taskPreviewMayNeedBackfill(task({ ...blank, last_activity_at: BEFORE_LONG_AGO }), NOW)).toBeFalse();
    expect(taskPreviewMayNeedBackfill(task({ ...blank, last_activity_at: NOW }), NOW)).toBeTrue();
  });

  test("generated previews and chats without a session are never scheduled", () => {
    expect(taskPreviewMayNeedBackfill(task({ preview_source: "generated" }), NOW)).toBeFalse();
    expect(taskPreviewMayNeedBackfill(task({ agent_session: null }), NOW)).toBeFalse();
  });

  test("a check that finds unchanged bytes is recorded, so the next list does not reschedule it", async () => {
    const harness = deps();
    const result = await maybeBackfillTaskPreview(
      current("00000000-0000-4000-8000-000000000123", { preview_source_content_hash: "new-hash" }),
      harness.value,
    );
    expect(result).toBe("same_hash");
    expect(harness.calls.markChecked).toBe(1);
    expect(harness.calls.capture).toBe(0);
  });

  test("a check that finds no source is recorded too", async () => {
    const harness = deps({ resolveSource: async () => null });
    expect(await maybeBackfillTaskPreview(current("00000000-0000-4000-8000-000000000123"), harness.value)).toBe(
      "no_preferred_path",
    );
    expect(harness.calls.markChecked).toBe(1);
  });

  test("recording a check moves only the row's check time", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    await markTaskPreviewChecked(
      {
        query: async (sql: string, params: unknown[]) => {
          queries.push({ sql, params });
          return { rows: [], rowCount: 1 };
        },
      } as never,
      "00000000-0000-4000-8000-000000000123",
      NOW,
    );
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toBe("UPDATE task_preview_screenshots SET updated_at = $2 WHERE task_id = $1");
    expect(queries[0]?.params).toEqual(["00000000-0000-4000-8000-000000000123", NOW]);
  });
});
