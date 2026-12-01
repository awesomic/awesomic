import { mock } from "bun:test";

const cleanupOutcome = process.env.MCP_BROWSER_TEST_CLEANUP_OUTCOME;
if (cleanupOutcome !== "failed" && cleanupOutcome !== "timed_out") {
  throw new Error("MCP browser cleanup preload requires a terminal non-success outcome");
}

mock.module(new URL("../../playwright-launch.ts", import.meta.url).href, () => ({
  SHARED_CHROMIUM_TERMINAL_CLOSE_DEADLINE_MS: 1_000,
  createSharedHeadlessChromium: () => ({
    get: async () => {
      throw new Error("Cleanup lifecycle fixture must not launch Chromium");
    },
    invalidate: async () => "completed" as const,
    close: async () => {
      console.error(`MCP_BROWSER_TEST_CLOSE:${cleanupOutcome}`);
      return cleanupOutcome;
    },
  }),
}));
