import { describe, expect, test } from "bun:test";
import { installStoragePolyfills } from "../test-utils/storage-polyfill";

installStoragePolyfills();

const { knownTaskSource } = await import("../App");
const { serverTaskToTask } = await import("../lib/server-task-to-task");

describe("knownTaskSource", () => {
  const tasks = [
    { id: "agent-1", source: "agent" as const },
    { id: "human-1", source: "human" as const },
    { id: "unlabelled" },
  ];

  test("reads the source from a task the client already listed", () => {
    expect(knownTaskSource("agent-1", tasks)).toBe("agent");
    expect(knownTaskSource("human-1", tasks)).toBe("human");
  });

  test("recognises a human task from its id alone", () => {
    expect(knownTaskSource("human_abc", [])).toBe("human");
  });

  test("has no answer for a Studio task the client has not listed", () => {
    expect(knownTaskSource("00000000-0000-4000-8000-000000000001", tasks)).toBeNull();
  });

  // AC6: a Marketplace task that was never projected locally has no UUID — its card
  // carries the Marketplace hash. Resolving it as human is what sends it to the
  // human-task routes; the plain `GET /tasks/:id` 400s on a non-UUID, and that
  // failure used to fall through to the agent chat view and a 404 conversation.
  test("resolves an unlisted non-UUID id as a Marketplace passthrough task", () => {
    expect(knownTaskSource("x8dPhuzl", tasks)).toBe("human");
  });

  test("has no answer for a listed task whose source is absent", () => {
    expect(knownTaskSource("unlabelled", tasks)).toBeNull();
  });

  test("has no answer without a task id", () => {
    expect(knownTaskSource(undefined, tasks)).toBeNull();
  });
});

/**
 * The resolver's fast path only exists if the projection that fills the store
 * carries `source`. Every case above hands `knownTaskSource` a hand-built
 * literal, so all of them passed while the real list rows arrived without the
 * field and the resolver fetched on every switch.
 */
describe("knownTaskSource over the real store projection", () => {
  const serverTask = (id: string, source: "agent" | "human") =>
    ({
      id,
      title: null,
      brief: "",
      status: "completed",
      createdAt: "2026-09-23T00:00:00Z",
      source,
    }) as unknown as Parameters<typeof serverTaskToTask>[0];

  test("an agent task listed through serverTaskToTask resolves without a fetch", () => {
    const tasks = [serverTaskToTask(serverTask("agent-1", "agent"))];
    expect(tasks[0]?.source).toBe("agent");
    expect(knownTaskSource("agent-1", tasks)).toBe("agent");
  });

  test("a human task keeps its source through the same projection", () => {
    const tasks = [serverTaskToTask(serverTask("t-2", "human"))];
    expect(knownTaskSource("t-2", tasks)).toBe("human");
  });
});
