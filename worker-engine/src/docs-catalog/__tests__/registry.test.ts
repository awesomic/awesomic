import { describe, expect, test } from "bun:test";
import type { CanonicalCatalog } from "../catalog";
import { buildCatalogDigests, buildPublicRegistry, type PublicCapability, serializePublicRegistry } from "../registry";

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test value is missing");
  return value;
}

function canonicalCatalog(): CanonicalCatalog {
  return {
    schemaVersion: 1,
    capabilities: [
      {
        id: "public-record",
        title: "Public record",
        summary: "Safe summary",
        productStatus: "shipped",
        visibility: "public",
        availability: { kind: "all" },
        publicationState: "reserved",
        publicUrl: "/docs/capabilities/public-record",
        audiences: ["developers"],
        tags: ["start"],
        prerequisites: ["Sign in."],
        userFlow: ["Send a prompt."],
        states: [{ name: "ready", description: "Ready." }],
        relationships: [],
        owner: { team: "Studio", accountable: "private-owner-canary" },
        evidence: {
          verification: "repo_verified",
          verifiedAt: "2026-07-26T00:00:00.000Z",
          items: [
            {
              kind: "source",
              path: "private/path-canary.ts",
              note: "private-note-canary",
            },
          ],
        },
        runtime: {
          references: ["private-model-tool-route-canary"],
          operationalNotes: ["private-operational-canary"],
        },
      },
      {
        id: "internal-record-canary",
        title: "Internal",
        summary: "Must not publish",
        productStatus: "shipped",
        visibility: "internal",
        availability: { kind: "all" },
        publicationState: "reserved",
        publicUrl: "/docs/capabilities/internal-record-canary",
        audiences: ["developers"],
        tags: ["internal"],
        prerequisites: ["Internal access."],
        userFlow: ["Do not expose."],
        states: [{ name: "ready", description: "Ready." }],
        relationships: [],
        owner: { team: "Studio", accountable: "owner" },
        evidence: {
          verification: "repo_verified",
          verifiedAt: "2026-07-26T00:00:00.000Z",
          items: [{ kind: "source", path: "AGENTS.md", note: "Internal." }],
        },
        runtime: { references: [], operationalNotes: [] },
      },
    ],
  };
}

describe("public projection", () => {
  test("constructs a closed public allowlist and excludes non-public records", () => {
    const registry = buildPublicRegistry(canonicalCatalog());
    expect(Object.keys(registry).sort()).toEqual([
      "capabilities",
      "publicationState",
      "registryVersion",
      "schemaVersion",
    ]);
    expect(registry.capabilities).toHaveLength(1);
    expect(registry.capabilities[0]?.id).toBe("public-record");

    const publicShape: PublicCapability = required(registry.capabilities[0]);
    expect(Object.keys(publicShape).sort()).toEqual([
      "audiences",
      "availability",
      "evidenceStatus",
      "id",
      "prerequisites",
      "productStatus",
      "publicUrl",
      "publicationState",
      "relationships",
      "states",
      "summary",
      "tags",
      "title",
      "userFlow",
    ]);

    const bytes = serializePublicRegistry(registry);
    for (const forbiddenCanary of [
      "internal-record-canary",
      "private-owner-canary",
      "private/path-canary.ts",
      "private-note-canary",
      "private-model-tool-route-canary",
      "private-operational-canary",
      "verifiedAt",
      '"product_digest":',
      '"runtime_digest":',
      '"source_sha256":',
      '"runtime":',
      '"owner":',
    ]) {
      expect(bytes).not.toContain(forbiddenCanary);
    }
  });

  test("fails closed when a public relationship targets an internal or missing record", () => {
    for (const forbiddenTarget of ["internal-record-canary", "missing-record-canary"]) {
      const catalog = canonicalCatalog();
      required(catalog.capabilities[0]).relationships = [{ type: "related", capabilityId: forbiddenTarget }];
      expect(() => buildPublicRegistry(catalog)).toThrow(forbiddenTarget);
    }

    expect(serializePublicRegistry(buildPublicRegistry(canonicalCatalog()))).not.toContain("internal-record-canary");
  });

  test("keeps private changes out of public bytes while runtime digests change independently", () => {
    const baselineCatalog = canonicalCatalog();
    const baselineBytes = serializePublicRegistry(buildPublicRegistry(baselineCatalog));
    const baselineDigests = buildCatalogDigests(baselineCatalog);

    const privateChanged = structuredClone(baselineCatalog);
    required(privateChanged.capabilities[0]).runtime.references.push("another-private-ref");
    required(required(privateChanged.capabilities[0]).evidence.items[0]).note = "Changed private evidence";

    const changedBytes = serializePublicRegistry(buildPublicRegistry(privateChanged));
    const changedDigests = buildCatalogDigests(privateChanged);
    expect(changedBytes).toBe(baselineBytes);
    expect(changedDigests.productDigest).toBe(baselineDigests.productDigest);
    expect(changedDigests.runtimeDigest).not.toBe(baselineDigests.runtimeDigest);

    const internalChanged = structuredClone(baselineCatalog);
    required(internalChanged.capabilities[1]).runtime.operationalNotes.push("internal-only-change");
    required(internalChanged.capabilities[1]).owner.accountable = "changed-internal-owner";
    const internalBytes = serializePublicRegistry(buildPublicRegistry(internalChanged));
    const internalDigests = buildCatalogDigests(internalChanged);
    expect(internalBytes).toBe(baselineBytes);
    expect(internalDigests.productDigest).toBe(baselineDigests.productDigest);
    expect(internalDigests.runtimeDigest).not.toBe(baselineDigests.runtimeDigest);

    const productChanged = structuredClone(baselineCatalog);
    required(productChanged.capabilities[0]).summary = "Changed public summary";
    const productDigests = buildCatalogDigests(productChanged);
    expect(productDigests.productDigest).not.toBe(baselineDigests.productDigest);
    expect(productDigests.runtimeDigest).toBe(baselineDigests.runtimeDigest);
  });

  test("is byte reproducible and insensitive to set-like source ordering", () => {
    const first = canonicalCatalog();
    const firstPublic = required(first.capabilities[0]);
    required(first.capabilities[1]).visibility = "public";
    firstPublic.audiences = ["marketing-managers", "developers"];
    firstPublic.tags = ["start", "overview"];
    firstPublic.relationships = [
      { type: "related", capabilityId: "public-record" },
      { type: "related", capabilityId: "internal-record-canary" },
    ];
    firstPublic.runtime.references = ["b", "a"];

    const second = structuredClone(first);
    second.capabilities.reverse();
    const secondPublic = required(second.capabilities.find(({ id }) => id === firstPublic.id));
    secondPublic.audiences.reverse();
    secondPublic.tags.reverse();
    secondPublic.relationships.reverse();
    secondPublic.runtime.references.reverse();

    expect(serializePublicRegistry(buildPublicRegistry(first))).toBe(
      serializePublicRegistry(buildPublicRegistry(second)),
    );
  });

  test("uses deterministic public-projection versioning without a generation timestamp", () => {
    const registry = buildPublicRegistry(canonicalCatalog());
    expect(registry.registryVersion).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(serializePublicRegistry(registry)).not.toContain("generated");
  });
});
