import { describe, expect, test } from "bun:test";
import { domainVerificationToken } from "@/api/lib/site-domain-helpers.ts";
import { checkCustomDomainTxt } from "../sites-helpers.ts";

const DOMAIN_ID = "00000000-0000-0000-0000-000000000301";
const HOSTNAME = "www.client.com";
const dnsError = (code: string) => Object.assign(new Error(code), { code });

describe("checkCustomDomainTxt", () => {
  test("finds the token among the TXT values", async () => {
    const resolveTxt = async () => [["unrelated"], [` ${domainVerificationToken(DOMAIN_ID)} `]];
    expect(await checkCustomDomainTxt(HOSTNAME, DOMAIN_ID, { resolveTxt })).toBe("found");
  });

  test("reports a missing record when DNS answers without the token or says the name has none", async () => {
    expect(await checkCustomDomainTxt(HOSTNAME, DOMAIN_ID, { resolveTxt: async () => [["other"]] })).toBe("missing");
    for (const code of ["ENODATA", "ENOTFOUND"]) {
      const resolveTxt = async () => Promise.reject(dnsError(code));
      expect(await checkCustomDomainTxt(HOSTNAME, DOMAIN_ID, { resolveTxt })).toBe("missing");
    }
  });

  test("reports no answer when the resolver fails for another reason", async () => {
    for (const code of ["ETIMEOUT", "ESERVFAIL", "ECONNREFUSED"]) {
      const resolveTxt = async () => Promise.reject(dnsError(code));
      expect(await checkCustomDomainTxt(HOSTNAME, DOMAIN_ID, { resolveTxt })).toBe("unanswered");
    }
  });

  test("stops waiting at the cap instead of hanging on a slow resolver", async () => {
    const resolveTxt = () => new Promise<string[][]>(() => {});
    const startedAt = performance.now();
    expect(await checkCustomDomainTxt(HOSTNAME, DOMAIN_ID, { resolveTxt, timeoutMs: 20 })).toBe("unanswered");
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });
});
