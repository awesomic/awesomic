/**
 * Proof that `captureWorkerIssue` files a real Issue — not a Logs entry — that
 * groups every occurrence under its message, so a Sentry alert can count it.
 *
 * Same harness as `sentry-user-identity.test.ts`: the transport is stubbed so
 * nothing reaches the network, `initSentry()` is not used (its latch has no
 * reset), and the client is detached afterwards because `bun test` shares one
 * process.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ErrorEvent } from "@sentry/bun";
import * as Sentry from "@sentry/bun";
import { captureWorkerIssue } from "../sentry.ts";

let captured: ErrorEvent[] = [];

beforeAll(() => {
  Sentry.init({
    dsn: "https://key@example.ingest.sentry.io/1",
    beforeSend: (event) => {
      captured.push(event);
      return null;
    },
    transport: () => ({ send: async () => ({}), flush: async () => true }),
  });
});

afterAll(async () => {
  await Sentry.flush(1000);
  Sentry.getGlobalScope().setClient(undefined);
  Sentry.getCurrentScope().setClient(undefined);
  Sentry.getIsolationScope().setClient(undefined);
});

beforeEach(() => {
  captured = [];
});

describe("captureWorkerIssue", () => {
  test("files one error-level Issue grouped by its message, with searchable tags and the detail", async () => {
    captureWorkerIssue(
      "project VM vanished under a turn",
      { studio_project_id: "p-1", past_deadline: false, deadline_in_ms: 660_000, vercel_session_id: null },
      { error: "Status code 404 is not ok" },
    );
    await Sentry.flush(1000);

    expect(captured).toHaveLength(1);
    const event = captured[0];
    expect(event?.level).toBe("error");
    expect(event?.message).toBe("project VM vanished under a turn");
    expect(event?.fingerprint).toEqual(["project VM vanished under a turn"]);
    expect(event?.tags).toMatchObject({ studio_project_id: "p-1", past_deadline: "false", deadline_in_ms: "660000" });
    // An unknown fact is left off rather than filed as the string "null".
    expect(event?.tags).not.toHaveProperty("vercel_session_id");
    expect(event?.contexts?.detail).toEqual({ error: "Status code 404 is not ok" });
  });

  test("files an expected refusal at warning level, so it is searchable without paging anyone", async () => {
    captureWorkerIssue("Upload refused: upload_init payload_too_large", { stage: "upload_init" }, {}, "warning");
    await Sentry.flush(1000);

    expect(captured).toHaveLength(1);
    expect(captured[0]?.level).toBe("warning");
  });

  test("two occurrences for different projects share one fingerprint", async () => {
    captureWorkerIssue("project VM vanished under a turn", { studio_project_id: "p-1" });
    captureWorkerIssue("project VM vanished under a turn", { studio_project_id: "p-2" });
    await Sentry.flush(1000);

    expect(captured.map((event) => event.fingerprint)).toEqual([
      ["project VM vanished under a turn"],
      ["project VM vanished under a turn"],
    ]);
  });
});
