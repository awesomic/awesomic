/**
 * When Studio cannot record that a turn's provider is starting, it does not
 * launch it. The operator has to see why: the failure keeps its real cause
 * (class, code, message without paths, hosts or user names) through the
 * personal-provider sanitizer and is classified as setup, not flattened to
 * "Personal provider turn failed.".
 */

import { describe, expect, test } from "bun:test";
import pg from "pg";
import { sanitizePersonalProviderError } from "@/agent/provider-auth/failure-classifier.ts";
import { ProviderRunRecordError } from "@/agent/provider-run-record-error.ts";
import { classifyAgentTurnFailureError } from "@/queue/agent-turn-failure-cause.ts";

/** The exact shape node-postgres throws: its name is the literal "error". */
function pgError(message: string, code: string): Error {
  const error = new pg.DatabaseError(message, message.length, "error");
  error.code = code;
  return error;
}

describe("ProviderRunRecordError", () => {
  test("names the underlying class, code and message", () => {
    const error = new ProviderRunRecordError(pgError("terminating connection due to administrator command", "57P01"));

    expect(error.message).toBe(
      "Studio could not record that this turn's provider started, so it did not launch it (DatabaseError 57P01: terminating connection due to administrator command)",
    );
    expect(error.name).toBe("ProviderRunRecordError");
  });

  test("keeps no absolute path, database address or user name, and stays bounded", () => {
    const enoent = Object.assign(new Error("ENOENT: no such file, open '/home/someone/.config/somic/secret.json'"), {
      code: "ENOENT",
    });
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:5432"), { code: "ECONNREFUSED" });
    const unresolved = Object.assign(new Error("getaddrinfo ENOTFOUND db.internal.example"), { code: "ENOTFOUND" });
    const auth = pgError('password authentication failed for user "somic_worker"', "28P01");
    const long = new Error(`x${" y".repeat(500)}`);

    expect(new ProviderRunRecordError(enoent).message).toContain("Error ENOENT: ENOENT: no such file, open '<path>'");
    expect(new ProviderRunRecordError(enoent).message).not.toContain("/home/");
    expect(new ProviderRunRecordError(refused).message).toContain("(Error ECONNREFUSED: connect ECONNREFUSED <host>)");
    expect(new ProviderRunRecordError(unresolved).message).toContain("getaddrinfo ENOTFOUND <host>");
    expect(new ProviderRunRecordError(auth).message).toContain(
      '(DatabaseError 28P01: password authentication failed for user "<user>")',
    );
    expect(new ProviderRunRecordError(long).message.length).toBeLessThan(400);
  });

  test("passes the personal-provider sanitizer and is classified as setup", () => {
    const error = new ProviderRunRecordError(new Error("a recovery generation owns this turn's row"));

    expect(sanitizePersonalProviderError(error, "codex")).toBe(error);
    expect(classifyAgentTurnFailureError(error)).toBe("provider_setup_failed");
  });
});
