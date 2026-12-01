import { describe, expect, test } from "bun:test";
import {
  AWESOMIC_STAFF_EMAIL_DOMAIN,
  isAwesomicStaffEmail,
  isInternalMarketplaceCompany,
  isStaffEmailOfDomain,
} from "../config.ts";
import { instanceDefaults } from "../instance-defaults.ts";

describe("config — the internal Marketplace company", () => {
  // Company #1 is Awesomic's own in the Marketplace, for good; the Marketplace names the same id.
  test("is company #1, whether the id arrives as text or as a number", () => {
    expect(isInternalMarketplaceCompany("1")).toBe(true);
    expect(isInternalMarketplaceCompany(1)).toBe(true);
  });

  test("is no other company", () => {
    for (const companyId of ["2", "10", "11", "01", " 1", "", "1.0"]) {
      expect(isInternalMarketplaceCompany(companyId), companyId).toBe(false);
    }
    expect(isInternalMarketplaceCompany(0)).toBe(false);
  });
});

describe("config — staff email", () => {
  const domain = "staff.example";

  test("accepts exactly the staff domain, whatever the case", () => {
    expect(isStaffEmailOfDomain("ana@staff.example", domain)).toBe(true);
    expect(isStaffEmailOfDomain("Ana.Silva@STAFF.EXAMPLE", domain)).toBe(true);
    expect(isStaffEmailOfDomain("someone+tag@staff.example", domain)).toBe(true);
  });

  test("refuses a look-alike domain and every other domain", () => {
    for (const email of [
      "someone@evilstaff.example",
      "someone@notstaff.example",
      "someone@staff.example.example.com",
      "someone@staff.exаmple", // a Cyrillic a, not the Latin one
      "someone@example.com",
      "someone@sub.staff.example",
      "not-an-email",
      "",
    ]) {
      expect(isStaffEmailOfDomain(email, domain), email).toBe(false);
    }
  });

  test("reads the part after the last @, so a plus address stays staff", () => {
    expect(isStaffEmailOfDomain("first@other.com@staff.example", domain)).toBe(true);
    expect(isStaffEmailOfDomain("first@staff.example@other.com", domain)).toBe(false);
  });

  test("an empty staff domain makes nobody staff", () => {
    for (const email of ["someone@", "someone@example.com", "", "@"]) {
      expect(isStaffEmailOfDomain(email, ""), email).toBe(false);
    }
  });

  test("Awesomic staff are exactly this instance's staff domain", () => {
    expect(AWESOMIC_STAFF_EMAIL_DOMAIN).toBe(instanceDefaults.staffEmailDomain);
    expect(isAwesomicStaffEmail("someone@example.com")).toBe(false);
    if (AWESOMIC_STAFF_EMAIL_DOMAIN) {
      expect(isAwesomicStaffEmail(`someone@${AWESOMIC_STAFF_EMAIL_DOMAIN.toUpperCase()}`)).toBe(true);
      expect(isAwesomicStaffEmail(`someone@evil${AWESOMIC_STAFF_EMAIL_DOMAIN}`)).toBe(false);
    } else {
      expect(isAwesomicStaffEmail("someone@")).toBe(false);
    }
  });
});
