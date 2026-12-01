import { describe, expect, test } from "bun:test";
import { registrableDomain } from "@/browser-store/registrable-domain.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import { AWESOMIC_BLOCKED_DOMAINS, buildBrowserResolverRules, resolverRulesCover } from "../resolver-rules.ts";

// This instance's own domains come from `instance-defaults.ts`, so the expectations below hold in both editions.
const OWN_DOMAIN_RULES = [
  ...[...AWESOMIC_BLOCKED_DOMAINS].sort().flatMap((domain) => [`MAP ${domain} ~NOTFOUND`, `MAP ${domain}. ~NOTFOUND`]),
  ...AWESOMIC_BLOCKED_DOMAINS.flatMap((domain) => [`MAP *.${domain} ~NOTFOUND`, `MAP *.${domain}. ~NOTFOUND`]),
];

describe("buildBrowserResolverRules", () => {
  test("this instance's own domains are its app hosts' registrable domains plus the sites base domain", () => {
    for (const host of instanceDefaults.appOriginHosts) {
      expect(AWESOMIC_BLOCKED_DOMAINS).toContain(registrableDomain(host) as string);
    }
    if (instanceDefaults.sitesBaseDomain.includes(".")) {
      expect(AWESOMIC_BLOCKED_DOMAINS).toContain(instanceDefaults.sitesBaseDomain);
    }
    expect(new Set(AWESOMIC_BLOCKED_DOMAINS).size).toBe(AWESOMIC_BLOCKED_DOMAINS.length);
  });

  test("blocks sealed hosts and Awesomic's own origins, never third-party AI hosts", () => {
    const rules = buildBrowserResolverRules({
      sealedHosts: ["api.stripe.com", "API.Example.org."],
      env: {
        PUBLIC_APP_URL: "https://studio.example.test",
        WORKER_BASE_URL: "https://worker.internal-example.net/api",
        SANDBOX_PROXY_PUBLIC_BASE_URL: "https://tunnel.trycloudflare.com",
        ANTHROPIC_BASE_URL: "https://api.anthropic.com",
        OPENAI_BASE_URL: "https://api.openai.com/v1",
        OPENROUTER_BASE_URL: "https://openrouter.ai/api",
      },
    });
    expect(rules).toContain("MAP api.stripe.com ~NOTFOUND");
    expect(rules).toContain("MAP api.example.org ~NOTFOUND");
    expect(rules).toContain("MAP studio.example.test ~NOTFOUND");
    expect(rules).toContain("MAP worker.internal-example.net ~NOTFOUND");
    expect(rules).toContain("MAP tunnel.trycloudflare.com ~NOTFOUND");
    for (const domain of AWESOMIC_BLOCKED_DOMAINS) {
      expect(rules).toContain(`MAP ${domain} ~NOTFOUND`);
      expect(rules).toContain(`MAP *.${domain} ~NOTFOUND`);
    }
    const joined = rules.join(",");
    for (const host of ["api.anthropic.com", "api.openai.com", "openrouter.ai", "codex-proxy.example.dev"]) {
      expect(joined).not.toContain(host);
    }
  });

  test("drops anything that is not a plain DNS name, so no input can add a rule", () => {
    const rules = buildBrowserResolverRules({
      sealedHosts: ["evil.com ~NOTFOUND, MAP * 127.0.0.1", "10.0.0.1", "localhost", "", "a,b.com"],
      env: { PUBLIC_APP_URL: "http://localhost:5173", UI_BASE_URL: "not a url" },
    });
    expect(rules).toEqual(OWN_DOMAIN_RULES);
  });

  test("IP literals in any spelling, empty labels and over-long labels are dropped", () => {
    const rules = buildBrowserResolverRules({
      sealedHosts: ["[::1]", "2130706433", "0x7f.0.0.1", "1.2.3.4.", "a.com..", `${"a".repeat(64)}.com`],
      env: {},
    });
    expect(rules).toEqual(buildBrowserResolverRules({ sealedHosts: [], env: {} }));
    expect(rules.join(",")).not.toMatch(/::1|2130706433|0x7f|1\.2\.3\.4|a\.com|aaaa/);
  });

  test("an upper-case, fully qualified app URL blocks both forms of its host", () => {
    const rules = buildBrowserResolverRules({
      sealedHosts: [],
      env: { PUBLIC_APP_URL: "https://APP.Example.test./x" },
    });
    expect(rules).toContain("MAP app.example.test ~NOTFOUND");
    expect(rules).toContain("MAP app.example.test. ~NOTFOUND");
    expect(rules).not.toContain("MAP app.example.test.. ~NOTFOUND");
  });

  test("every blocked host is also blocked in its trailing-dot form, wildcards included", () => {
    const rules = buildBrowserResolverRules({ sealedHosts: ["api.stripe.com."], env: {} });
    expect(rules).toContain("MAP api.stripe.com ~NOTFOUND");
    expect(rules).toContain("MAP api.stripe.com. ~NOTFOUND");
    for (const domain of AWESOMIC_BLOCKED_DOMAINS) expect(rules).toContain(`MAP *.${domain}. ~NOTFOUND`);
    expect(rules).not.toContain("MAP api.stripe.com.. ~NOTFOUND");
    // A browser started with undotted rules only no longer covers the set: it is restarted.
    const undotted = rules.filter((rule) => !rule.includes(". ~"));
    expect(resolverRulesCover(undotted, rules)).toBe(false);
  });

  test("is stable so two starts compare equal, and coverage spots a new sealed host", () => {
    const before = buildBrowserResolverRules({ sealedHosts: ["b.example.com", "a.example.com"], env: {} });
    expect(before).toEqual(buildBrowserResolverRules({ sealedHosts: ["a.example.com", "b.example.com"], env: {} }));
    const after = buildBrowserResolverRules({
      sealedHosts: ["a.example.com", "b.example.com", "c.example.com"],
      env: {},
    });
    expect(resolverRulesCover(before, before)).toBe(true);
    expect(resolverRulesCover(before, after)).toBe(false);
    expect(resolverRulesCover(after, before)).toBe(true);
  });
});
