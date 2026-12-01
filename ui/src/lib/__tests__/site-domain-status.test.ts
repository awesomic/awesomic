import { describe, expect, test } from "bun:test";
import { DOMAIN_STATUS, domainDescription } from "../site-domain-status";

describe("project site domain status", () => {
  test("names every server status with a tone", () => {
    expect(DOMAIN_STATUS.pending).toEqual({ label: "Awaiting verification", tone: "warning" });
    expect(DOMAIN_STATUS.active).toEqual({ label: "Connected", tone: "success" });
    expect(DOMAIN_STATUS.disabled).toEqual({ label: "Disabled", tone: "neutral" });
  });

  test("describes the domain kind and marks the primary one", () => {
    expect(domainDescription({ kind: "free_subdomain", isPrimary: true, status: "active" })).toBe(
      "Free Awesomic subdomain · Primary",
    );
    expect(domainDescription({ kind: "custom", isPrimary: false, status: "pending" })).toBe("Custom domain");
  });

  test("says DNS is verified only for a connected custom domain", () => {
    expect(domainDescription({ kind: "custom", isPrimary: true, status: "active" })).toBe(
      "Custom domain · DNS verified · Primary",
    );
    expect(domainDescription({ kind: "custom", isPrimary: false, status: "disabled" })).toBe("Custom domain");
  });
});
