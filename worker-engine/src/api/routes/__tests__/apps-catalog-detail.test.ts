import { describe, expect, test } from "bun:test";
import { errorToResponse } from "@/api/middleware/error-handler.ts";
import { type ComposioClient, ComposioError } from "@/apps/composio-client.ts";
import { createComposioDetailCache } from "@/apps/composio-detail-cache.ts";
import type { PgPool } from "@/db/pool.ts";
import { ExternalServiceError } from "@/shared/errors.ts";
import { createAppsCatalogDetailHandler } from "../apps-catalog-detail.ts";

const auth = { userId: "", teamId: null } as never;
const request = () =>
  new Request("http://test/apps/catalog/googlecalendar/detail", { headers: { "x-real-ip": "127.0.0.8" } });

describe("apps catalog detail route", () => {
  test("fetches once, then serves the 24-hour cache", async () => {
    let calls = 0;
    const client = {
      listImportantTools: async () => {
        calls += 1;
        return [{ name: "List events", description: "Lists events" }];
      },
      listTriggerTypes: async () => {
        calls += 1;
        return [{ name: "Event created", description: "A new event" }];
      },
    } as unknown as ComposioClient;
    const pool = { query: async () => ({ rows: [{}], rowCount: 1 }) } as unknown as PgPool;
    const handler = createAppsCatalogDetailHandler({ pool, client, cache: createComposioDetailCache() });

    expect((await handler(request(), auth)).status).toBe(200);
    expect((await handler(request(), auth)).status).toBe(200);
    expect(calls).toBe(2);
  });

  test("returns an anonymous limiter response without touching storage", async () => {
    let queries = 0;
    const pool = {
      query: async () => {
        queries += 1;
        return { rows: [], rowCount: 0 };
      },
    } as unknown as PgPool;
    const handler = createAppsCatalogDetailHandler({
      pool,
      client: null,
      cache: createComposioDetailCache(),
      anonymousRateLimiter: { check: async () => new Response("limited", { status: 429 }) },
    });
    expect((await handler(request(), auth)).status).toBe(429);
    expect(queries).toBe(0);
  });

  test("does not hide provider failures", async () => {
    const failure = new Error("provider failed");
    const pool = { query: async () => ({ rows: [{}], rowCount: 1 }) } as unknown as PgPool;
    const handler = createAppsCatalogDetailHandler({
      pool,
      client: {
        listImportantTools: async () => {
          throw failure;
        },
        listTriggerTypes: async () => [],
      } as unknown as ComposioClient,
      cache: createComposioDetailCache(),
    });
    await expect(handler(request(), auth)).rejects.toBe(failure);
  });

  test("a Composio timeout answers as the app provider's outage (502), not a Studio crash (500)", async () => {
    // Production (Sentry 7805395985): `ComposioError: Composio request failed: TimeoutError` became a generic 500.
    const pool = { query: async () => ({ rows: [{}], rowCount: 1 }) } as unknown as PgPool;
    const handler = createAppsCatalogDetailHandler({
      pool,
      client: {
        listImportantTools: async () => {
          throw new ComposioError("Composio request failed: TimeoutError", 0, "request_failed");
        },
        listTriggerTypes: async () => [],
      } as unknown as ComposioClient,
      cache: createComposioDetailCache(),
    });

    const thrown = await handler(request(), auth).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ExternalServiceError);
    const response = errorToResponse(thrown);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      code: "EXTERNAL_SERVICE_ERROR",
      message: "External service error [composio]: the app provider did not answer; try again shortly",
    });
  });

  test("a definite Composio refusal is a 502 that does not invite a retry", async () => {
    const pool = { query: async () => ({ rows: [{}], rowCount: 1 }) } as unknown as PgPool;
    const answerWith = (status: number) =>
      createAppsCatalogDetailHandler({
        pool,
        client: {
          listImportantTools: async () => {
            throw new ComposioError(`Composio request failed: ${status}`, status, "provider_error");
          },
          listTriggerTypes: async () => [],
        } as unknown as ComposioClient,
        cache: createComposioDetailCache(),
      });

    const refused = errorToResponse(await answerWith(400)(request(), auth).catch((error: unknown) => error));
    expect(refused.status).toBe(502);
    expect(await refused.json()).toMatchObject({
      message: "External service error [composio]: the app provider refused the request",
    });
    for (const status of [429, 503]) {
      const transient = errorToResponse(await answerWith(status)(request(), auth).catch((error: unknown) => error));
      expect(await transient.json()).toMatchObject({
        message: "External service error [composio]: the app provider did not answer; try again shortly",
      });
    }
  });
});
