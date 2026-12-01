import { describe, expect, test } from "bun:test";
import { readPrefilledEmail, withPrefilledEmail } from "../auth-prefill-email";

describe("readPrefilledEmail", () => {
  test("reads an address", () => {
    expect(readPrefilledEmail(new URLSearchParams("email=ana%40example.com"))).toBe("ana@example.com");
    expect(readPrefilledEmail(new URLSearchParams("email=ana%2Bbf%40example.com"))).toBe("ana+bf@example.com");
  });

  test("ignores anything that is not an address", () => {
    expect(readPrefilledEmail(new URLSearchParams("email=not-an-email"))).toBeNull();
    expect(readPrefilledEmail(new URLSearchParams("email=a%40b%20c"))).toBeNull();
    expect(readPrefilledEmail(new URLSearchParams(`email=${"a".repeat(300)}%40x.co`))).toBeNull();
    expect(readPrefilledEmail(new URLSearchParams(""))).toBeNull();
  });
});

describe("withPrefilledEmail", () => {
  test("sets the email and keeps the rest", () => {
    expect(withPrefilledEmail(new URLSearchParams("returnTo=%2Fa"), "ana@example.com").toString()).toBe(
      "returnTo=%2Fa&email=ana%40example.com",
    );
  });
});
