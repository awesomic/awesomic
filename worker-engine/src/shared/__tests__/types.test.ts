/**
 * Sanity tests for shared types and contracts.
 * Verifies that all exports are accessible and correctly typed.
 */

import { describe, expect, test } from "bun:test";
import type { AgentConfig, EventEnvelope, EventType, RoleSlug, Run, RunStatus } from "../index.ts";
import {
  DatabaseError,
  ExternalServiceError,
  IdempotencyConflictError,
  loadConfigSafe,
  MaxRetriesExceededError,
  NotFoundError,
  RedisError,
  RUN_STATUS,
  StepTimeoutError,
  UnknownRoleError,
  ValidationError,
  WorkerError,
} from "../index.ts";

describe("Shared Types", () => {
  test("RunStatus values are valid", () => {
    const statuses: RunStatus[] = [
      RUN_STATUS.ACCEPTED,
      RUN_STATUS.QUEUED,
      RUN_STATUS.RUNNING,
      RUN_STATUS.COMPACTING,
      RUN_STATUS.WAITING_REVIEW,
      RUN_STATUS.COMPLETED,
      RUN_STATUS.FAILED,
    ];
    expect(statuses).toHaveLength(7);
  });

  test("EventType values are valid", () => {
    const types: EventType[] = ["lifecycle", "step", "tool", "artifact", "error", "image"];
    expect(types).toHaveLength(6);
  });

  test("RoleSlug values are valid", () => {
    const roles: RoleSlug[] = [
      "agentic",
      "auto",
      "researcher",
      "ux_designer",
      "ui_designer",
      "content_strategy",
      "marketer",
      "graphic_designer",
      "motion_designer",
    ];
    expect(roles).toHaveLength(9);
  });

  test("Run interface shape is correct", () => {
    const run: Run = {
      id: "test-id",
      task_id: "task-id",
      status: RUN_STATUS.ACCEPTED,
      current_step_id: null,
      idempotency_key: "key-1",
      session_id: "session-1",
      role: "researcher",
      started_at: new Date(),
      ended_at: null,
      error: null,
      parent_run_id: null,
      revision_feedback: null,
    };
    expect(run.id).toBe("test-id");
    expect(run.status).toBe(RUN_STATUS.ACCEPTED);
    expect(run.ended_at).toBeNull();
  });

  test("EventEnvelope interface shape is correct", () => {
    const event: EventEnvelope = {
      id: "evt-1",
      run_id: "run-1",
      seq: 1,
      type: "lifecycle",
      payload: { status: "running" },
      created_at: new Date(),
    };
    expect(event.seq).toBe(1);
    expect(event.type).toBe("lifecycle");
  });

  test("AgentConfig interface shape is correct", () => {
    const config: AgentConfig = {
      role: "ui_designer",
      prompt: "You are a UI designer",
      allowedTools: ["Read", "Edit"],
      mcpServers: {
        templates: { command: "bun", args: ["run", "mcp-templates.ts"] },
      },
      permissionMode: "bypassPermissions",
    };
    expect(config.role).toBe("ui_designer");
    expect(config.permissionMode).toBe("bypassPermissions");
  });
});

describe("Config", () => {
  test("defaults worker concurrency to the production-safe baseline", () => {
    const originalWorkerConcurrency = process.env.WORKER_CONCURRENCY;
    delete process.env.WORKER_CONCURRENCY;

    try {
      expect(loadConfigSafe().workerConcurrency).toBe(20);
    } finally {
      if (originalWorkerConcurrency === undefined) delete process.env.WORKER_CONCURRENCY;
      else process.env.WORKER_CONCURRENCY = originalWorkerConcurrency;
    }
  });

  test("loadConfigSafe returns partial config with defaults", () => {
    // This test asserts DEFAULTS, but self-hosted CI runners have leaked
    // zeroed overrides for these variables into the job environment
    // on one runner. Snapshot-delete-restore every variable the
    // assertions depend on so runner env cannot poison the default path.
    const pinned = [
      "WORKER_CONCURRENCY",
      "AGENT_TURN_IDLE_TIMEOUT_MS",
      "STEP_TIMEOUT_MS",
      "HEARTBEAT_INTERVAL_MS",
      "IMAGE_GEN_MODEL",
    ] as const;
    const saved = new Map<string, string | undefined>();
    for (const key of pinned) {
      saved.set(key, process.env[key]);
      // Older Bun (seen on 1.3.9, CI's pin until 1.3.11) can silently ignore `delete process.env.X`
      // for real environment variables, so force the default path with an
      // empty string: parseIntEnv treats "" as unset. IMAGE_GEN_MODEL uses
      // `??`, where "" would leak through — pin it to the compiled default.
      if (key === "IMAGE_GEN_MODEL") {
        delete process.env[key];
        if (process.env[key] !== undefined) process.env[key] = "google/gemini-3.1-flash-image";
      } else {
        process.env[key] = "";
      }
    }
    try {
      const config = loadConfigSafe();
      expect(config.workerConcurrency).toBeGreaterThanOrEqual(1);
      // Native execution default (bd0241bfb9): the idle timeout defaults to 0
      // (disabled) — the admin-merged change skipped CI and left this
      // expectation stale, breaking the Tests lane for every PR.
      expect(config.agentTurnIdleTimeoutMs).toBe(0);
      expect(config.stepTimeoutMs).toBe(1_800_000);
      expect(config.heartbeatIntervalMs).toBe(30_000);
      expect(typeof config.imageGenModel).toBe("string");
      expect(config.imageGenModel?.length).toBeGreaterThan(0);
    } finally {
      for (const key of pinned) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("default CORS origins include localhost and 127.0.0.1 dev hosts", () => {
    const originalCorsOrigins = process.env.CORS_ORIGINS;
    delete process.env.CORS_ORIGINS;

    try {
      const config = loadConfigSafe();
      expect(config.corsOrigins).toContain("http://localhost:5173");
      expect(config.corsOrigins).toContain("http://127.0.0.1:5173");
    } finally {
      if (originalCorsOrigins === undefined) {
        delete process.env.CORS_ORIGINS;
      } else {
        process.env.CORS_ORIGINS = originalCorsOrigins;
      }
    }
  });

  test("auth is required by default and can only be disabled explicitly", () => {
    const originalRequireAuth = process.env.REQUIRE_AUTH;
    delete process.env.REQUIRE_AUTH;

    try {
      expect(loadConfigSafe().requireAuth).toBe(true);
      process.env.REQUIRE_AUTH = "false";
      expect(loadConfigSafe().requireAuth).toBe(false);
      process.env.REQUIRE_AUTH = "true";
      expect(loadConfigSafe().requireAuth).toBe(true);
    } finally {
      if (originalRequireAuth === undefined) {
        delete process.env.REQUIRE_AUTH;
      } else {
        process.env.REQUIRE_AUTH = originalRequireAuth;
      }
    }
  });
});

describe("Error Classes", () => {
  test("WorkerError has correct properties", () => {
    const err = new WorkerError("test", "TEST_CODE", 500);
    expect(err.message).toBe("test");
    expect(err.code).toBe("TEST_CODE");
    expect(err.statusCode).toBe(500);
    expect(err.name).toBe("WorkerError");
  });

  test("WorkerError toJSON serializes correctly", () => {
    const err = new WorkerError("test error", "TEST", 400);
    const json = err.toJSON();
    expect(json.error).toBe("WorkerError");
    expect(json.code).toBe("TEST");
    expect(json.message).toBe("test error");
    expect(json.statusCode).toBe(400);
  });

  test("IdempotencyConflictError", () => {
    const err = new IdempotencyConflictError("key-1", "run-123");
    expect(err.statusCode).toBe(409);
    expect(err.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(err.existingRunId).toBe("run-123");
    expect(err instanceof WorkerError).toBe(true);
  });

  test("NotFoundError", () => {
    const err = new NotFoundError("Run", "abc");
    expect(err.statusCode).toBe(404);
    expect(err.code).toBe("NOT_FOUND");
  });

  test("ValidationError", () => {
    const err = new ValidationError("bad input", { field: "required" });
    expect(err.statusCode).toBe(400);
    expect(err.fields.field).toBe("required");
  });

  test("UnknownRoleError", () => {
    const err = new UnknownRoleError("wizard");
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe("UNKNOWN_ROLE");
  });

  test("StepTimeoutError", () => {
    const err = new StepTimeoutError("step-1", 30_000);
    expect(err.stepId).toBe("step-1");
    expect(err.timeoutMs).toBe(30_000);
    expect(err.statusCode).toBe(504);
  });

  test("MaxRetriesExceededError", () => {
    const err = new MaxRetriesExceededError("step-1", 3);
    expect(err.stepId).toBe("step-1");
    expect(err.attempts).toBe(3);
  });

  test("ExternalServiceError", () => {
    const err = new ExternalServiceError("OpenRouter", "rate limited");
    expect(err.service).toBe("OpenRouter");
    expect(err.statusCode).toBe(502);
  });

  test("DatabaseError", () => {
    const err = new DatabaseError("connection refused");
    expect(err.code).toBe("DATABASE_ERROR");
  });

  test("RedisError", () => {
    const err = new RedisError("timeout");
    expect(err.code).toBe("REDIS_ERROR");
  });
});
