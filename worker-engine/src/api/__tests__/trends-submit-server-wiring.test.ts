/**
 * The Trends tool stays off without PUBLIC_APP_URL, and says so once at
 * startup instead of disappearing from the agent's tools without a trace.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import { createServer } from "../server.ts";

// createServer resolves the embedding config at boot; the CI step that runs this
// suite carries no provider key, so give it the same placeholder sibling
// server-boot tests use (src/__tests__/teams.test.ts).
process.env.OPENROUTER_API_KEY ??= "test-openrouter-key";

function fakePool() {
  const client = { query: async () => ({ rows: [] }), release: () => {} };
  return { query: async () => ({ rows: [] }), connect: async () => client } as never;
}

const OFF_WARNING = "Trends submit tool is off: PUBLIC_APP_URL is not set";
const savedPublicAppUrl = process.env.PUBLIC_APP_URL;

afterEach(() => {
  if (savedPublicAppUrl === undefined) delete process.env.PUBLIC_APP_URL;
  else process.env.PUBLIC_APP_URL = savedPublicAppUrl;
});

function bootCapturingWarnings() {
  const lines: string[] = [];
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    const server = createServer({
      pool: fakePool(),
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
      agentSessionStore: {},
      agentQuestionRuntime: {},
    } as never);
    return { server, warnings: lines.filter((line) => line.includes(OFF_WARNING)) };
  } finally {
    stderr.mockRestore();
  }
}

describe("Trends submit tool startup wiring", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("warn");
  });
  afterEach(() => restoreLogLevel());

  test("an unset PUBLIC_APP_URL leaves the tool off and logs one warning", () => {
    delete process.env.PUBLIC_APP_URL;
    const { server, warnings } = bootCapturingWarnings();
    try {
      expect(server.trendsSubmitRuntime).toBeUndefined();
      expect(warnings).toHaveLength(1);
    } finally {
      server.stop();
    }
  });

  test("a set PUBLIC_APP_URL turns the tool on without the warning", () => {
    process.env.PUBLIC_APP_URL = "https://studio.example.test";
    const { server, warnings } = bootCapturingWarnings();
    try {
      expect(server.trendsSubmitRuntime).toBeDefined();
      expect(warnings).toEqual([]);
    } finally {
      server.stop();
    }
  });
});
