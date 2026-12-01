import { describe, expect, it } from "bun:test";

import { SESSION_LIFETIME_MS, SESSION_REFRESH_AFTER_MS, SESSION_REFRESH_THRESHOLD_MS } from "../session-refresh.ts";

describe("session refresh threshold", () => {
  it("keeps the PostgreSQL eligibility window at the exact 23-day threshold", () => {
    expect(SESSION_REFRESH_THRESHOLD_MS).toBe(23 * 24 * 60 * 60 * 1000);
    expect(SESSION_REFRESH_THRESHOLD_MS).toBe(SESSION_LIFETIME_MS - SESSION_REFRESH_AFTER_MS);
  });
});
