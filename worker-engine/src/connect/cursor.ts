import { createHmac, timingSafeEqual } from "node:crypto";
import type { z } from "zod/v4";
import { CONNECT_CURSOR_MAX_CHARS } from "./contracts.ts";
import { connectInvalidCursor } from "./errors.ts";
import type { ExternalPrincipal } from "./principal.ts";

export const CONNECT_CURSOR_TTL_MS = 15 * 60 * 1000;
const CURSOR_KEYS = "expires_at,filters,position,principal_id,resource,signature,tool,v";

export class ConnectCursor {
  constructor(
    private readonly secret: Uint8Array,
    private readonly now: () => number = Date.now,
  ) {
    if (secret.byteLength < 32) throw new Error("Connect cursor secret must be at least 32 bytes");
  }

  encode(input: {
    principal: ExternalPrincipal;
    tool: string;
    resource?: string | null;
    filters?: unknown;
    position: unknown;
  }): string {
    const unsigned = {
      v: 1 as const,
      principal_id: input.principal.grantId,
      tool: input.tool,
      resource: input.resource ?? null,
      filters: stableJson(input.filters ?? null),
      position: input.position,
      expires_at: this.now() + CONNECT_CURSOR_TTL_MS,
    };
    return Buffer.from(JSON.stringify({ ...unsigned, signature: this.sign(stableJson(unsigned)) }), "utf8").toString(
      "base64url",
    );
  }

  decode<T>(
    raw: string,
    expected: {
      principal: ExternalPrincipal;
      tool: string;
      resource?: string | null;
      filters?: unknown;
    },
    positionSchema: z.ZodType<T>,
  ): T {
    if (!raw || raw.length > CONNECT_CURSOR_MAX_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) {
      throw connectInvalidCursor();
    }
    let value: unknown;
    try {
      const bytes = Buffer.from(raw, "base64url");
      if (bytes.toString("base64url") !== raw) throw new Error("non-canonical cursor");
      value = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw connectInvalidCursor();
    }
    if (!isRecord(value) || Object.keys(value).sort().join(",") !== CURSOR_KEYS) throw connectInvalidCursor();
    const unsigned = {
      v: value.v,
      principal_id: value.principal_id,
      tool: value.tool,
      resource: value.resource,
      filters: value.filters,
      position: value.position,
      expires_at: value.expires_at,
    };
    if (
      value.v !== 1 ||
      value.principal_id !== expected.principal.grantId ||
      value.tool !== expected.tool ||
      value.resource !== (expected.resource ?? null) ||
      value.filters !== stableJson(expected.filters ?? null) ||
      typeof value.expires_at !== "number" ||
      !Number.isSafeInteger(value.expires_at) ||
      value.expires_at <= this.now() ||
      typeof value.signature !== "string" ||
      !this.verify(stableJson(unsigned), value.signature)
    ) {
      throw connectInvalidCursor();
    }
    const position = positionSchema.safeParse(value.position);
    if (!position.success) throw connectInvalidCursor();
    return position.data;
  }

  private sign(value: string): string {
    return createHmac("sha256", this.secret).update(value).digest("base64url");
  }

  private verify(value: string, signature: string): boolean {
    const actual = Buffer.from(this.sign(value), "utf8");
    const supplied = Buffer.from(signature, "utf8");
    return actual.byteLength === supplied.byteLength && timingSafeEqual(actual, supplied);
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
