import { describe, expect, test } from "bun:test";
import { getPublicOrigin } from "./public-origin.ts";

function withPublicAppUrl(value: string | undefined, run: () => void) {
  const previous = process.env.PUBLIC_APP_URL;
  try {
    if (value === undefined) delete process.env.PUBLIC_APP_URL;
    else process.env.PUBLIC_APP_URL = value;
    run();
  } finally {
    if (previous === undefined) delete process.env.PUBLIC_APP_URL;
    else process.env.PUBLIC_APP_URL = previous;
  }
}

describe("connect public origin", () => {
  test("accepts HTTPS and loopback HTTP origins", () => {
    withPublicAppUrl("https://studio.example/", () => expect(getPublicOrigin()).toBe("https://studio.example"));
    withPublicAppUrl("http://localhost:55070", () => expect(getPublicOrigin()).toBe("http://localhost:55070"));
  });

  test("fails loud when the origin is missing or unsafe", () => {
    for (const value of [undefined, "studio.example", "http://studio.example", "https://studio.example/path"]) {
      withPublicAppUrl(value, () => expect(() => getPublicOrigin()).toThrow("PUBLIC_APP_URL"));
    }
  });
});
