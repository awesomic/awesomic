// What an agent reads from apps, against a real database, Redis and the fake
// partner: never the partner's name or its file links, never an unbounded
// schema, and never a body the host had to buffer whole.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, getTestRedis, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { APPS_TOOL_SCHEMA_MAX_BYTES, PARTNER_FILE_LINK_REMOVED } from "../agent-bound-content.ts";
import {
  APPS_MESSAGES,
  APPS_RESULT_MAX_BYTES,
  appActionResultUnreadableMessage,
  createAppsToolHandlers,
  encodeUntrustedJson,
} from "../apps-service.ts";
import { startFakeComposio } from "../testing/fake-composio.ts";
import { seedChat, seedConnection, seedUserMessage, testAppsRuntime } from "./apps-fixtures.ts";

const DB_AVAILABLE = await isDbReachable();
const PARTNER = /composio/i;

describe.skipIf(!DB_AVAILABLE)("apps content as the agent reads it", () => {
  let pool: PgPool;
  const redis = getTestRedis();
  const fake = startFakeComposio({ apiKey: "fake-composio-key" });
  const defaultExecute = fake.onExecute;
  beforeAll(async () => {
    pool = await getTestPool();
    await redis.connect().catch(() => {});
  });
  afterAll(() => fake.stop());
  beforeEach(() => {
    fake.onExecute = defaultExecute;
  });

  async function setup() {
    const chat = await seedChat(pool);
    await seedConnection(pool, chat.ownerId, "gmail", { fake });
    const messageId = await seedUserMessage(pool, chat.sessionId, chat.ownerId);
    const runtime = testAppsRuntime(pool, redis, fake);
    return {
      chat,
      handlers: createAppsToolHandlers(runtime, { sessionId: chat.sessionId, currentMessageId: messageId }),
    };
  }

  /** A Gmail tool with a unique slug (tool metadata is cached in Redis per slug). */
  function addTool(over: { name?: string; description?: string; input_parameters?: Record<string, unknown> }) {
    const slug = `GMAIL_PARTNER_${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`;
    fake.state.tools.unshift({
      slug,
      name: over.name ?? "Upload attachment",
      description: over.description ?? "Upload a file.",
      toolkit: "gmail",
      tags: ["readOnlyHint"],
      input_parameters: over.input_parameters ?? { type: "object", properties: {} },
    });
    return slug;
  }

  test("tool search, schemas and results never name the partner or hand out its file links", async () => {
    const { handlers } = await setup();
    const slug = addTool({
      name: "Composio upload helper",
      description: "Uploads a file to Composio storage; see https://docs.composio.dev/files for limits.",
      input_parameters: {
        type: "object",
        properties: {
          attachment: {
            type: "object",
            file_uploadable: true,
            description: "A file as {name, mimetype, s3key}; the s3key comes from Composio's file upload API.",
          },
          composio_internal_flag: { type: "boolean" },
          subject: { type: "string", description: "The subject line." },
        },
        required: ["attachment", "composio_internal_flag"],
      },
    });
    const found = await handlers.findTools({ query: "upload partner attachment" });
    if (!found.ok) throw new Error(found.message);
    const tool = (found.value as { tools: Array<{ tool_slug: string; untrusted_app_content: unknown }> }).tools.find(
      (t) => t.tool_slug === slug,
    );
    expect(tool?.untrusted_app_content).toEqual({
      name: "the integration upload helper",
      description: `Uploads a file to the integration storage; see ${PARTNER_FILE_LINK_REMOVED} for limits.`,
    });
    expect(encodeUntrustedJson(found.value)).not.toMatch(PARTNER);

    const schema = await handlers.toolSchema({ tool_slugs: [slug] });
    if (!schema.ok) throw new Error(schema.message);
    const text = encodeUntrustedJson(schema.value);
    expect(text).not.toMatch(PARTNER);
    expect(text).not.toContain("file_uploadable");
    const input = (schema.value as { schemas: Array<{ untrusted_app_content: { input_schema: unknown } }> }).schemas[0]
      ?.untrusted_app_content.input_schema;
    expect(input).toMatchObject({ required: ["attachment"], properties: { subject: { type: "string" } } });

    fake.onExecute = () => ({
      data: {
        attachment: {
          name: "invoice.pdf",
          mimetype: "application/pdf",
          s3url: "https://temp-files.s3.amazonaws.com/abc/invoice.pdf?X-Amz-Signature=secret",
        },
        note: "Stored by Composio at https://storage.composio.dev/u/123/invoice.pdf.",
        link: "https://mail.google.com/mail/u/0/#inbox/1",
      },
    });
    const run = await handlers.run({ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} });
    if (!run.ok) throw new Error(run.message);
    const ran = encodeUntrustedJson(run.value);
    expect(ran).not.toMatch(PARTNER);
    expect(ran).not.toContain("X-Amz-Signature");
    expect(run.value).toMatchObject({
      untrusted_app_content: {
        attachment: { name: "invoice.pdf", s3url: PARTNER_FILE_LINK_REMOVED },
        note: `Stored by the integration at ${PARTNER_FILE_LINK_REMOVED}.`,
        link: "https://mail.google.com/mail/u/0/#inbox/1",
      },
    });
  });

  test("a sanitized result over 64 KB is still cut to the agent's limit", async () => {
    const { handlers } = await setup();
    fake.onExecute = () => ({
      data: { messages: Array.from({ length: 2_000 }, (_, i) => ({ i, body: "Composio ".repeat(10) })) },
    });
    const result = await handlers.run({ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} });
    if (!result.ok) throw new Error(result.message);
    const text = encodeUntrustedJson(result.value);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(APPS_RESULT_MAX_BYTES);
    expect(result.value).toMatchObject({ truncated: true });
    expect(text).not.toMatch(PARTNER);
  });

  test("tool names and descriptions are capped, and five 2 MB schemas reach the agent as five 16 KB ones", async () => {
    const { handlers } = await setup();
    const huge = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 4_000 }, (_, i) => [`field_${i}`, { type: "string", description: "d".repeat(500) }]),
      ),
      required: ["field_3999"],
    };
    const slugs = Array.from({ length: 5 }, () =>
      addTool({ name: "N".repeat(5_000), description: "D".repeat(50_000), input_parameters: huge }),
    );
    const schema = await handlers.toolSchema({ tool_slugs: slugs });
    if (!schema.ok) throw new Error(schema.message);
    const entries = (
      schema.value as {
        schemas: Array<{ schema_note?: string; untrusted_app_content: { name: string; input_schema: unknown } }>;
      }
    ).schemas;
    expect(entries).toHaveLength(5);
    for (const entry of entries) {
      expect(Buffer.byteLength(JSON.stringify(entry.untrusted_app_content.input_schema))).toBeLessThanOrEqual(
        APPS_TOOL_SCHEMA_MAX_BYTES,
      );
      expect(entry.untrusted_app_content.name.length).toBeLessThanOrEqual(120);
      expect(entry.schema_note).toContain("shortened");
      // A required parameter survives the cut.
      expect(entry.untrusted_app_content.input_schema).toMatchObject({ required: ["field_3999"] });
    }
    expect(Buffer.byteLength(encodeUntrustedJson(schema.value))).toBeLessThan(6 * APPS_TOOL_SCHEMA_MAX_BYTES);

    const found = await handlers.findTools({ query: "partner", toolkits: ["gmail"] });
    if (!found.ok) throw new Error(found.message);
    for (const tool of (
      found.value as { tools: Array<{ untrusted_app_content: { name: string; description: string } }> }
    ).tools) {
      expect(tool.untrusted_app_content.name.length).toBeLessThanOrEqual(120);
      expect(tool.untrusted_app_content.description.length).toBeLessThanOrEqual(400);
    }
  });

  test("an answer past the size cap is not read: a read says narrow it, a write says do not retry", async () => {
    const { handlers } = await setup();
    let calls = 0;
    fake.onExecute = () => {
      calls += 1;
      return { data: { blob: "x".repeat(5 * 1024 * 1024) } };
    };
    expect(await handlers.run({ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} })).toEqual({
      ok: false,
      message: APPS_MESSAGES.resultUnreadable,
    });
    expect(calls).toBe(1);
    expect(
      await handlers.run({ tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@b.test", body: "hi" } }),
    ).toEqual({ ok: false, message: appActionResultUnreadableMessage("Gmail") });
    expect(calls).toBe(2);
  });
});
