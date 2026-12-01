import { describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import { readAppVersion } from "@/shared/app-version.ts";
import { createHealthHandler } from "../health.ts";

const redis = { ping: async () => "PONG" } as unknown as Redis;

describe("GET /health version", () => {
  test("reports the build's VERSION under the wire name `version`", async () => {
    const response = await createHealthHandler(redis)();
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["status", "services", "timestamp", "version"]);
    expect(body.version).toBe(readAppVersion());
  });

  test("reports the version even while a dependency is down", async () => {
    const down = { ping: async () => Promise.reject(new Error("down")) } as unknown as Redis;
    const response = await createHealthHandler(down)();
    expect(response.status).toBe(503);
    expect(((await response.json()) as { version: string }).version).toBe(readAppVersion());
  });
});
