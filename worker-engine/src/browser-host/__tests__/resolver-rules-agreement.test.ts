import { describe, expect, test } from "bun:test";
import { AWESOMIC_BLOCKED_DOMAINS, buildBrowserResolverRules } from "@/browser/resolver-rules.ts";
import { parseResolverRules } from "../wire.ts";

// The worker builds the rules and the host refuses any it can't parse, so a rule
// shape one side adds and the other doesn't know stops every browser from starting.
describe("resolver rules the worker builds", () => {
  test("are all accepted by the host", () => {
    const rules = buildBrowserResolverRules({
      sealedHosts: ["api.stripe.com", "API.OpenAI.com."],
      env: { PUBLIC_APP_URL: "https://studio.example.test", WORKER_BASE_URL: "https://api.example.test/v1" },
    });
    expect(rules).toContain("MAP api.stripe.com. ~NOTFOUND");
    expect(rules).toContain("MAP studio.example.test. ~NOTFOUND");
    // Wildcard rules come from this instance's own domains (`instance-defaults.ts`).
    expect(rules.some((rule) => rule.startsWith("MAP *."))).toBe(AWESOMIC_BLOCKED_DOMAINS.length > 0);
    expect(parseResolverRules(rules)).toEqual(rules);
  });

  test("the host still refuses anything that isn't a plain MAP rule", () => {
    for (const bad of ["MAP a.com 1.2.3.4", "EXCLUDE a.com", "MAP a.com.. ~NOTFOUND", "MAP a com ~NOTFOUND"]) {
      expect(() => parseResolverRules([bad])).toThrow();
    }
  });
});
