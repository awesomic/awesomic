import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_VERSION_UNKNOWN, readAppVersion } from "../app-version.ts";
import { type LogEventFields, type LogEventName, logEvent, workerStartedEvent } from "../log-events.ts";

/**
 * The wire contract: operators' `jq` filters, the self-host docs and the updater read these
 * names and fields. Changing one is a contract change, not a refactor.
 */
const SAMPLES: { [E in LogEventName]: { fields: Required<LogEventFields[E]>; keys: string[] } } = {
  "worker.started": { fields: { version: "1.2.3" }, keys: ["version"] },
  "turn.finished": {
    fields: {
      task_id: "t",
      session_id: "s",
      user_id: "u",
      team_id: "tm",
      provider: "claude",
      model: "m",
      status: "idle",
      error_category: "other",
      duration_ms: 1,
      cost_usd: 0.1,
    },
    keys: [
      "task_id",
      "session_id",
      "user_id",
      "team_id",
      "provider",
      "model",
      "status",
      "error_category",
      "duration_ms",
      "cost_usd",
    ],
  },
  "auth.login": { fields: { user_id: "u", request_id: "r" }, keys: ["user_id", "request_id"] },
  "auth.logout": { fields: { user_id: "u", request_id: "r" }, keys: ["user_id", "request_id"] },
  "auth.login_failed": { fields: { user_id: "u", request_id: "r" }, keys: ["user_id", "request_id"] },
  "user.registered": { fields: { user_id: "u", team_id: null }, keys: ["user_id", "team_id"] },
  "http.error": {
    fields: { route_id: "GET /x", method: "GET", status: 500, request_id: "r", error: "boom" },
    keys: ["route_id", "method", "status", "request_id", "error"],
  },
  "schedule.fired": { fields: { schedule_id: "sc", task_id: "t" }, keys: ["schedule_id", "task_id"] },
};

describe("named log events", () => {
  test("every event has exactly its field list plus `event`", () => {
    for (const name of Object.keys(SAMPLES) as LogEventName[]) {
      const sample = SAMPLES[name];
      const entry = logEvent(name, sample.fields as never) as Record<string, unknown>;
      expect(entry.event).toBe(name);
      expect(Object.keys(entry).sort()).toEqual(["event", ...sample.keys].sort());
    }
  });

  test("the event names are the documented wire names", () => {
    expect(Object.keys(SAMPLES).sort()).toEqual([
      "auth.login",
      "auth.login_failed",
      "auth.logout",
      "http.error",
      "schedule.fired",
      "turn.finished",
      "user.registered",
      "worker.started",
    ]);
  });

  test("worker.started reports the root VERSION file", () => {
    const repoVersion = readFileSync(join(import.meta.dir, "../../../../VERSION"), "utf8").trim();
    expect(workerStartedEvent()).toEqual({ event: "worker.started", version: repoVersion });
  });
});

describe("readAppVersion", () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  test("reads the first line, trimmed", () => {
    dir = mkdtempSync(join(tmpdir(), "app-version-"));
    writeFileSync(join(dir, "VERSION"), "  2026.10.15-1 \nignored\n");
    expect(readAppVersion(join(dir, "VERSION"))).toBe("2026.10.15-1");
  });

  test("a missing or empty file reports unknown", () => {
    dir = mkdtempSync(join(tmpdir(), "app-version-"));
    expect(readAppVersion(join(dir, "VERSION"))).toBe(APP_VERSION_UNKNOWN);
    writeFileSync(join(dir, "VERSION"), "\n");
    expect(readAppVersion(join(dir, "VERSION"))).toBe(APP_VERSION_UNKNOWN);
  });
});
