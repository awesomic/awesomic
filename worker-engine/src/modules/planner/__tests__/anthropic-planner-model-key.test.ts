import { afterEach, describe, expect, test } from "bun:test";
import { replaceStoredServerProviderKeys } from "@/shared/server-provider-keys.ts";
import { createAnthropicPlannerModel } from "../infra/anthropic-planner-model.ts";
import { buildPlannerPrompt } from "../infra/planner-prompt.ts";

const realFetch = globalThis.fetch;
const envKey = process.env.ANTHROPIC_API_KEY;

afterEach(() => {
  globalThis.fetch = realFetch;
  replaceStoredServerProviderKeys({});
  if (envKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = envKey;
});

const prompt = buildPlannerPrompt({
  catalog: {
    topics: [],
    taskTypes: [{ id: "landing_page", label: "Landing page", hints: ["goal"] }],
    remix: { id: "remix", label: "Remix", hints: [] },
    remixOnlyTopics: [],
    noWebsiteTopics: [],
  },
  words: "A landing page for my bakery",
  roundNumber: 1,
  taskType: null,
  hintTopics: [],
  remix: false,
  templateTitle: null,
  answers: [],
  brandBlock: null,
  noWebsite: false,
});

/** Captures the key each planner call sends; the provider then refuses it, so nothing runs. */
function captureKeys(): string[] {
  const keys: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    keys.push(new Headers(init?.headers).get("x-api-key") ?? "");
    return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "x" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return keys;
}

describe("planner model key", () => {
  test("uses a key saved in Settings when the env has none, and follows a change of key", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const keys = captureKeys();
    const model = createAnthropicPlannerModel();

    replaceStoredServerProviderKeys({ anthropic: "sk-ant-api03-stored-only-one" });
    expect((await model.ask(prompt)).ok).toBe(false);
    replaceStoredServerProviderKeys({ anthropic: "sk-ant-api03-stored-only-two" });
    expect((await model.ask(prompt)).ok).toBe(false);

    expect(keys).toEqual(["sk-ant-api03-stored-only-one", "sk-ant-api03-stored-only-two"]);
  });
});
