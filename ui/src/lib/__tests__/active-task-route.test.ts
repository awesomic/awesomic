/**
 * A malformed task id in the URL must not reach the sidebar.
 *
 * Production, 2026-08-07: `/tasks/not-a-uuid` rendered "Chat not found" correctly, but
 * the raw segment was still passed to `sidebar-navigation?active_task_id=…` (400) and
 * `conversation` (404), so the sidebar collapsed to "Couldn't load your sidebar" and
 * Projects stopped loading. Navigating to a valid task restored it, which is what
 * identified the malformed id as the trigger.
 */

import { describe, expect, test } from "bun:test";
import { resolveActiveTaskIdFromPath } from "../active-task-route";

const VALID = "b28265f5-8644-4991-a485-c23c387caaf3";

describe("resolveActiveTaskIdFromPath", () => {
  test("returns the id for a real task route", () => {
    for (const prefix of ["/tasks", "/agent-v2", "/inbox"]) {
      expect(resolveActiveTaskIdFromPath(`${prefix}/${VALID}`)).toBe(VALID);
    }
  });

  test("keeps the id when the route has trailing segments or a query", () => {
    expect(resolveActiveTaskIdFromPath(`/tasks/${VALID}/settings`)).toBe(VALID);
    expect(resolveActiveTaskIdFromPath(`/tasks/${VALID.toUpperCase()}`)).toBe(VALID.toUpperCase());
  });

  test("a malformed segment yields null instead of being forwarded", () => {
    // The exact production case, plus the shapes most likely to be typed or linked.
    for (const bad of ["not-a-uuid", "undefined", "null", "123", "%20", "b28265f5-8644"]) {
      expect(resolveActiveTaskIdFromPath(`/tasks/${bad}`), bad).toBeNull();
    }
  });

  test("routes that do not name a task yield null", () => {
    for (const path of ["/recents", "/projects", `/projects/${VALID}`, "/", "/tasks"]) {
      expect(resolveActiveTaskIdFromPath(path), path).toBeNull();
    }
  });
});
