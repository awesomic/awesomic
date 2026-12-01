import { expect, test } from "bun:test";
import { notInstalledHandlers, OSS_EDITION_HEADER, OSS_EDITION_NOT_INSTALLED } from "../not-installed.ts";

// Public-only (open-source edition): a hidden route keeps its path and answers the marked 404.
test("a hidden route's handlers answer 404 with the not-installed marker", async () => {
  const handlers = notInstalledHandlers(["listPlans", "createCheckout"]);
  expect(Object.keys(handlers)).toEqual(["listPlans", "createCheckout"]);
  const response = handlers.createCheckout(new Request("http://localhost/api/billing/checkout", { method: "POST" }));
  expect(response.status).toBe(404);
  expect(response.headers.get(OSS_EDITION_HEADER)).toBe(OSS_EDITION_NOT_INSTALLED);
  expect(await response.json()).toEqual({ error: "Not Found", code: "NOT_FOUND", statusCode: 404 });
});
