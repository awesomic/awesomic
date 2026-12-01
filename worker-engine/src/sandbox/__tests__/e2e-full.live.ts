// Manual live smoke tests for the Vercel Sandbox runtime.
//
// Manual: VERCEL_TOKEN=… SANDBOX_BASE_SNAPSHOT_ID=… \
//   bun test ./src/sandbox/__tests__/e2e-full.live.ts
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { VercelSandboxBackend } from "../backends/vercel.ts";
import { acquireChatSandbox, releaseChatSandbox } from "../lifecycle.ts";

describe("Vercel Sandbox e2e (live)", () => {
  test("chat sandbox: cat fails on /app/.env", async () => {
    const backend = new VercelSandboxBackend();
    const acq = await acquireChatSandbox({
      backend,
      taskId: randomUUID(),
      snapshotId: process.env.SANDBOX_BASE_SNAPSHOT_ID!,
    });
    try {
      const result = await acq.sandbox.runCommand("cat", ["/app/worker-engine/.env"], {
        trustedControlPlane: "file-bridge",
      });
      // Must fail — .env must not exist inside the sandbox
      expect(result.exitCode).not.toBe(0);
      // Combined output must not contain the orchestrator API key
      const combined = result.stdout + result.stderr;
      expect(combined).not.toContain("ANTHROPIC_API_KEY");
    } finally {
      await releaseChatSandbox(acq, { permanent: true });
    }
  }, 120_000);
});
