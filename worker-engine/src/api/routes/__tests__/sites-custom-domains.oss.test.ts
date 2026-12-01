import { describe, expect, test } from "bun:test";
import { ValidationError } from "../../../shared/errors.ts";
import { removeCustomHostname } from "../../account-deletion-composition.ts";
import { createCustomDomainLifecycle } from "../sites-custom-domains.ts";

// Public edition only: custom domains are absent. Adding one answers the same 4xx a private server
// without Cloudflare gives, and account deletion still completes its domain step.

/** A pool whose transaction finds no custom domain on the deleted projects. */
function fakePool() {
  const client = { query: async () => ({ rows: [] }), release: () => undefined };
  return { connect: async () => client };
}

describe("custom domains are absent", () => {
  test("every custom-domain action is refused with a 4xx", async () => {
    const lifecycle = createCustomDomainLifecycle({
      pool: null,
      customHostnames: null,
      dns: { resolveTxt: async () => [] },
    });
    expect(() => lifecycle.requireCustomHostnames()).toThrow(ValidationError);
    await expect(lifecycle.activate({})).rejects.toBeInstanceOf(ValidationError);
    await expect(lifecycle.remove({})).rejects.toBeInstanceOf(ValidationError);
  });

  test("account deletion's domain cleanup completes without a Cloudflare registry", async () => {
    await expect(
      removeCustomHostname(
        { customHostnames: null, pool: fakePool() as never },
        { id: "d1", hostname: "www.example.com", status: "active" },
        ["p1"],
      ),
    ).resolves.toBeUndefined();
  });
});
