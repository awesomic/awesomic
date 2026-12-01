/**
 * Typed error classes for the worker engine.
 * All errors extend WorkerError for consistent handling.
 */

export class WorkerError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code: string, statusCode: number = 500) {
    super(message);
    this.name = "WorkerError";
    this.code = code;
    this.statusCode = statusCode;
  }

  toJSON(): Record<string, unknown> {
    return {
      error: this.name,
      code: this.code,
      message: this.message,
      statusCode: this.statusCode,
    };
  }
}

/** A project tree is too large to copy into an agent workspace safely. */
export class ProjectWorkspaceFolderLimitExceededError extends WorkerError {
  constructor(maxFolders: number) {
    super(
      `This project has more than ${maxFolders.toLocaleString("en-US")} folders. Add the folders you don't need to \`ignore\` in \`somic.runtime.json\`.`,
      "PROJECT_WORKSPACE_FOLDER_LIMIT_EXCEEDED",
      400,
    );
    this.name = "ProjectWorkspaceFolderLimitExceededError";
  }
}

/** A chat's tree nests folders deeper than a descriptor-bound walk will open. */
export class WorkspaceTreeTooDeepError extends WorkerError {
  constructor(maxDepth: number) {
    super(
      `These files are nested more than ${maxDepth} folders deep, too deep to copy or download.`,
      "WORKSPACE_TREE_TOO_DEEP",
      413,
    );
    this.name = "WorkspaceTreeTooDeepError";
  }
}

/** Agent-turn admission has not opened yet because worker startup is incomplete. */
export class AgentTurnAdmissionStartingError extends WorkerError {
  // "Agent turn admission" is our vocabulary, not the user's, and the client
  // does not retry a 503 — so this sentence is the whole experience of sending
  // a message during a restart. Say what happened and what to do.
  constructor(message: string = "Studio is still starting up. Send this message again in a moment.") {
    super(message, "AGENT_TURN_ADMISSION_STARTING", 503);
    this.name = "AgentTurnAdmissionStartingError";
  }
}

/** Run with given idempotency key already exists. */
export class IdempotencyConflictError extends WorkerError {
  public readonly existingRunId: string;

  constructor(idempotencyKey: string, existingRunId: string) {
    super(`Run with idempotency key "${idempotencyKey}" already exists: ${existingRunId}`, "IDEMPOTENCY_CONFLICT", 409);
    this.name = "IdempotencyConflictError";
    this.existingRunId = existingRunId;
  }
}

/** Request conflicts with the current state of the resource (HTTP 409). */
export class ConflictError extends WorkerError {
  constructor(message: string) {
    super(message, "CONFLICT", 409);
    this.name = "ConflictError";
  }
}

/** Requested resource was not found. */
export class NotFoundError extends WorkerError {
  constructor(resource: string, id: string) {
    super(`${resource} not found: ${id}`, "NOT_FOUND", 404);
    this.name = "NotFoundError";
  }
}

/** Request validation failed. */
export class ValidationError extends WorkerError {
  public readonly fields: Record<string, string>;

  constructor(message: string, fields: Record<string, string> = {}) {
    super(message, "VALIDATION_ERROR", 400);
    this.name = "ValidationError";
    this.fields = fields;
  }
}

/** One reference that stops a share-link page from being frozen into a showcase (snake_case on the wire). */
export interface FreezeRejectionWire {
  code: string;
  ref: string;
  referenced_from: string;
  scheme?: string;
}

/**
 * A Trends submission whose page can never be frozen. `WorkerError.toJSON()`
 * drops `fields`, so the structured reasons ride in `rejections` — the only way
 * the submit form can tell the creator which reference to fix.
 */
export class GalleryFreezeRejectedError extends ValidationError {
  public readonly rejections: FreezeRejectionWire[];

  constructor(fields: Record<string, string>, rejections: FreezeRejectionWire[]) {
    super("This page can't be frozen into a showcase yet", fields);
    // Keep the established discriminator: clients branch on `error: "ValidationError"`.
    this.name = "ValidationError";
    this.rejections = rejections;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), rejections: this.rejections };
  }
}

/** Agent role is unknown or unsupported. */
export class UnknownRoleError extends WorkerError {
  constructor(role: string) {
    super(`Unknown agent role: ${role}`, "UNKNOWN_ROLE", 400);
    this.name = "UnknownRoleError";
  }
}

/** Step execution timed out. */
export class StepTimeoutError extends WorkerError {
  public readonly stepId: string;
  public readonly timeoutMs: number;

  constructor(stepId: string, timeoutMs: number) {
    super(`Step ${stepId} timed out after ${timeoutMs}ms`, "STEP_TIMEOUT", 504);
    this.name = "StepTimeoutError";
    this.stepId = stepId;
    this.timeoutMs = timeoutMs;
  }
}

/** Step exceeded max retry attempts. */
export class MaxRetriesExceededError extends WorkerError {
  public readonly stepId: string;
  public readonly attempts: number;

  constructor(stepId: string, attempts: number) {
    super(`Step ${stepId} failed after ${attempts} attempts`, "MAX_RETRIES_EXCEEDED", 500);
    this.name = "MaxRetriesExceededError";
    this.stepId = stepId;
    this.attempts = attempts;
  }
}

/** External service (OpenRouter, etc.) returned an error. */
export class ExternalServiceError extends WorkerError {
  public readonly service: string;
  public readonly originalError: unknown;

  constructor(service: string, message: string, originalError?: unknown) {
    super(`External service error [${service}]: ${message}`, "EXTERNAL_SERVICE_ERROR", 502);
    this.name = "ExternalServiceError";
    this.service = service;
    this.originalError = originalError;
  }
}

/**
 * The wire code of `ExternalServiceTimeoutError`. The UI client skips its retries on a 504 carrying
 * it, through a mirror in `ui/src/api/client.ts` pinned to this value by a parity test.
 */
export const EXTERNAL_SERVICE_TIMEOUT_CODE = "EXTERNAL_SERVICE_TIMEOUT";

/**
 * An external service did not answer within the time we give it. A 504, so the
 * caller can tell "they were slow" from "they answered wrongly" (502), and the
 * error handler logs it as the other service's outage instead of filing it as a
 * Studio Issue. The original `TimeoutError` travels as `originalError`.
 */
export class ExternalServiceTimeoutError extends ExternalServiceError {
  override readonly code = EXTERNAL_SERVICE_TIMEOUT_CODE;
  override readonly statusCode = 504;

  constructor(service: string, originalError: unknown) {
    super(service, "did not respond in time", originalError);
    this.name = "ExternalServiceTimeoutError";
  }
}

/**
 * The external service behind `error` did not answer in time, even when a caller re-wrapped the
 * timeout in its own `ExternalServiceError` for plain copy (billing's upstream error
 * keeps it as `originalError`). The chain cannot loop: each `originalError` is fixed when its
 * error is built, so it always points at an older error.
 */
export function isExternalServiceTimeout(error: unknown): error is ExternalServiceError {
  for (let current = error; current instanceof ExternalServiceError; current = current.originalError) {
    if (current instanceof ExternalServiceTimeoutError) return true;
  }
  return false;
}

/**
 * An external service refused, reset or never resolved the connection: the request never got an
 * answer. Same 502 and wire code as any `ExternalServiceError`, so the UI and every caller that
 * reads them are unchanged; only the error handler tells it apart, to log it as that service's
 * outage instead of filing a Studio Issue. The failed fetch's error travels as `originalError`.
 */
export class ExternalServiceUnreachableError extends ExternalServiceError {
  constructor(service: string, originalError: unknown) {
    super(service, "could not be reached", originalError);
    this.name = "ExternalServiceUnreachableError";
  }
}

/**
 * The external service behind `error` was down for this call: it timed out or could not be
 * reached, even when a caller re-wrapped that in its own `ExternalServiceError`. A bad status or a
 * malformed answer is not an outage. `isExternalServiceTimeout` stays the narrower question the
 * UI retry skip and billing ask.
 */
export function isExternalServiceOutage(error: unknown): error is ExternalServiceError {
  for (let current = error; current instanceof ExternalServiceError; current = current.originalError) {
    if (current instanceof ExternalServiceTimeoutError || current instanceof ExternalServiceUnreachableError) {
      return true;
    }
  }
  return false;
}

/** Database connection or query error. */
export class DatabaseError extends WorkerError {
  constructor(message: string, originalError?: unknown) {
    super(`Database error: ${message}`, "DATABASE_ERROR", 500);
    this.name = "DatabaseError";
    if (originalError instanceof Error) {
      this.cause = originalError;
    }
  }
}

/** Redis connection or operation error. */
export class RedisError extends WorkerError {
  constructor(message: string, originalError?: unknown) {
    super(`Redis error: ${message}`, "REDIS_ERROR", 500);
    this.name = "RedisError";
    if (originalError instanceof Error) {
      this.cause = originalError;
    }
  }
}

/** Authentication required or invalid credentials. */
export class UnauthorizedError extends WorkerError {
  constructor(message: string = "Authentication required") {
    super(message, "UNAUTHORIZED", 401);
    this.name = "UnauthorizedError";
  }
}

/** The caller is being throttled; try again later. */
export class TooManyRequestsError extends WorkerError {
  constructor(message: string = "Too many requests") {
    super(message, "TOO_MANY_REQUESTS", 429);
    this.name = "TooManyRequestsError";
  }
}

/** Authenticated but insufficient permissions. */
export class ForbiddenError extends WorkerError {
  constructor(message: string = "Forbidden") {
    super(message, "FORBIDDEN", 403);
    this.name = "ForbiddenError";
  }
}
