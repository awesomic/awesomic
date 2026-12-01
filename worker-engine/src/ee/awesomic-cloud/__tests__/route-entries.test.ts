import { describe, expect, test } from "bun:test";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";
import { buildAwesomicCloudRouteEntries } from "../route-entries.ts";

describe("open-source Awesomic Cloud routes", () => {
  test("a self-hosted Studio mounts no instance, content or Self-hosted admin route", () => {
    expect(buildAwesomicCloudRouteEntries({ connectPool: {} })).toEqual([]);
    const paths = buildServerRouteEntries({})
      .filter((entry) => !!entry)
      .map((entry) => `${entry.id} ${entry.path ?? ""}`);
    expect(paths.filter((path) => /awesomic-cloud|\/instances\/|\/content\/|awesomic-instances/.test(path))).toEqual(
      [],
    );
  });
});
