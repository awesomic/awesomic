import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getRequiredSpacesStorageConfigFromEnv } from "@/shared/config.ts";
import { SpacesDriver } from "../spaces-driver.ts";

const LIVE =
  process.env.SPACES_INTEGRATION_TEST === "1" &&
  Boolean(
    process.env.SPACES_ENDPOINT &&
      process.env.SPACES_BUCKET &&
      process.env.SPACES_REGION &&
      process.env.SPACES_KEY &&
      process.env.SPACES_SECRET,
  );

const describeLiveSpacesIntegration = LIVE ? describe : describe.skip;

describeLiveSpacesIntegration("SpacesDriver live integration", () => {
  test("round-trips bytes against a private bucket", async () => {
    const driver = new SpacesDriver(getRequiredSpacesStorageConfigFromEnv(process.env, "SPACES_INTEGRATION_TEST=1"));
    const key = `teams/integration/projects/live/files/${randomUUID()}/v1.txt`;
    const bytes = new TextEncoder().encode("live spaces integration");
    const body = new Response(bytes).body;
    if (!body) throw new Error("missing integration upload body");

    try {
      const put = await driver.put(key, body, {
        contentType: "text/plain",
        sizeBytes: bytes.byteLength,
      });
      const head = await driver.head(key);
      expect(head?.etag).toBe(put.etag);
      expect(await new Response(await driver.getStream(key, { start: 5, end: 10 })).text()).toBe("spaces");
    } finally {
      await driver.delete(key).catch(() => undefined);
    }
  });
});
