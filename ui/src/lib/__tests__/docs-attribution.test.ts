import { describe, expect, test } from "bun:test";
import {
  buildDocsAttributionLoginPath,
  buildDocsAttributionNewTaskPath,
  captureDocsAttribution,
  parseDocsAttribution,
  readDocsAttribution,
  recordDocsCtaOpened,
  recordFirstGenerationFromDocsAttribution,
} from "../docs-attribution";

const ATTRIBUTION_ID = "33333333-3333-4333-8333-333333333333";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
}

describe("docs conversion attribution", () => {
  test("accepts only the exact docs ref and a known topic", () => {
    expect(parseDocsAttribution(new URLSearchParams("ref=docs&topic=first-generation"))).toEqual({
      topic: "first-generation",
    });
    expect(parseDocsAttribution(new URLSearchParams("ref=ads&topic=first-generation"))).toBeNull();
    expect(parseDocsAttribution(new URLSearchParams("ref=docs&topic=unknown"))).toBeNull();
  });

  test("preserves only bounded docs attribution through login and back to /new", () => {
    const params = new URLSearchParams("ref=docs&topic=first-generation&prompt=private");
    expect(buildDocsAttributionLoginPath(params)).toBe("/login?ref=docs&topic=first-generation");
    expect(buildDocsAttributionNewTaskPath(params)).toBe("/explore?ref=docs&topic=first-generation");
  });

  test("reuses one stored attribution across reloads instead of creating duplicate events", () => {
    const storage = memoryStorage();
    const params = new URLSearchParams("ref=docs&topic=first-generation");
    const first = captureDocsAttribution(params, storage, () => ATTRIBUTION_ID);
    const second = captureDocsAttribution(params, storage, () => "44444444-4444-4444-8444-444444444444");

    expect(first).toEqual({
      attributionId: ATTRIBUTION_ID,
      topic: "first-generation",
      docsCtaRecorded: false,
      firstGenerationAccepted: false,
    });
    expect(second).toEqual(first);
    expect(readDocsAttribution(storage)).toEqual(first);
  });

  test("a newly clicked different valid topic replaces the prior attribution", () => {
    const storage = memoryStorage();
    captureDocsAttribution(new URLSearchParams("ref=docs&topic=first-generation"), storage, () => ATTRIBUTION_ID);
    expect(
      captureDocsAttribution(
        new URLSearchParams("ref=docs&topic=create-video"),
        storage,
        () => "44444444-4444-4444-8444-444444444444",
      ),
    ).toMatchObject({
      attributionId: "44444444-4444-4444-8444-444444444444",
      topic: "create-video",
    });
  });

  test("a stale completion cannot overwrite a newly clicked attribution", async () => {
    const storage = memoryStorage();
    let resolveRecord!: () => void;
    const pending = recordDocsCtaOpened(
      new URLSearchParams("ref=docs&topic=first-generation"),
      storage,
      () =>
        new Promise<void>((resolve) => {
          resolveRecord = resolve;
        }),
    );
    captureDocsAttribution(
      new URLSearchParams("ref=docs&topic=create-video"),
      storage,
      () => "44444444-4444-4444-8444-444444444444",
    );
    resolveRecord();
    await pending;

    expect(readDocsAttribution(storage)).toMatchObject({
      attributionId: "44444444-4444-4444-8444-444444444444",
      topic: "create-video",
      docsCtaRecorded: false,
    });
  });

  test("analytics failures are fail-open and retain one retryable accepted attribution", async () => {
    const storage = memoryStorage();
    const calls: string[] = [];
    const fail = async (input: { eventName: string }) => {
      calls.push(input.eventName);
      throw new Error("offline");
    };
    await recordDocsCtaOpened(new URLSearchParams("ref=docs&topic=first-generation"), storage, fail as never);
    await recordFirstGenerationFromDocsAttribution(storage, fail as never);

    expect(calls).toEqual(["docs_cta_opened", "first_generation"]);
    expect(readDocsAttribution(storage)).toMatchObject({
      topic: "first-generation",
      docsCtaRecorded: false,
      firstGenerationAccepted: true,
    });
  });

  test("fails closed on malformed stored state", () => {
    const storage = memoryStorage();
    storage.setItem("somic-docs-conversion-attribution", JSON.stringify({ topic: "unknown" }));
    expect(readDocsAttribution(storage)).toBeNull();
  });

  test("throwing browser storage never rejects or emits an unpersisted attribution", async () => {
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("storage disabled");
      },
      removeItem: () => {
        throw new Error("storage disabled");
      },
      clear: () => {},
      key: () => null,
      length: 0,
    } as Storage;
    const calls: unknown[] = [];
    const record = async (input: unknown) => {
      calls.push(input);
    };

    expect(
      captureDocsAttribution(new URLSearchParams("ref=docs&topic=first-generation"), storage, () => ATTRIBUTION_ID),
    ).toBeNull();
    await expect(
      recordDocsCtaOpened(new URLSearchParams("ref=docs&topic=first-generation"), storage, record as never),
    ).resolves.toBeUndefined();
    await expect(recordFirstGenerationFromDocsAttribution(storage, record as never)).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });
});
