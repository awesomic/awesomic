import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { CATALOG_MAX_BYTES, CatalogValidationError, parseCatalogText, REQUIRED_CAPABILITY_IDS } from "../catalog";

const FIXED_NOW = new Date("2026-07-27T00:00:00.000Z");
const temporaryRoots: string[] = [];

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("required test fixture value is missing");
  return value;
}

async function createRepoRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "docs-catalog-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "ui/src"), { recursive: true });
  await mkdir(join(root, "worker-engine/src"), { recursive: true });
  await writeFile(join(root, "AGENTS.md"), "# Contract\n");
  await writeFile(join(root, "ui/src/evidence.ts"), "export {};\n");
  await writeFile(join(root, "worker-engine/src/evidence.ts"), "export {};\n");
  return root;
}

function capability(id: string) {
  return {
    id,
    title: id,
    summary: `Summary for ${id}`,
    product_status: "shipped",
    visibility: "public",
    availability: { kind: "all" },
    publication_state: "reserved",
    public_url: `/docs/capabilities/${id}`,
    audiences: ["developers"],
    tags: ["getting-started"],
    prerequisites: ["Sign in to Studio."],
    user_flow: ["Open Studio.", "Review the result."],
    states: [{ name: "ready", description: "The capability is ready." }],
    relationships: [] as Array<{ type: "inherits" | "related"; capability_id: string }>,
    owner: { team: "Studio", accountable: "Product/docs owner" },
    evidence: {
      verification: "repo_verified",
      verified_at: "2026-07-26T00:00:00.000Z",
      items: [{ kind: "source", path: "AGENTS.md", note: "Repository contract." }],
    },
    runtime: {
      references: ["runtime-capability"],
      operational_notes: ["internal-canary"],
    },
  };
}

function validCatalogObject() {
  return {
    schema_version: 1,
    capabilities: REQUIRED_CAPABILITY_IDS.map(capability),
  };
}

async function parseObject(value: unknown, options: { root?: string; now?: Date } = {}) {
  const root = options.root ?? (await createRepoRoot());
  return parseCatalogText(stringify(value), {
    repoRoot: root,
    now: options.now ?? FIXED_NOW,
  });
}

function expectCatalogError(error: unknown, code: string) {
  expect(error).toBeInstanceOf(CatalogValidationError);
  expect((error as CatalogValidationError).issues.some((issue) => issue.code === code)).toBe(true);
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true })));
});

describe("strict YAML document parsing", () => {
  test("accepts the required pilot capability IDs", async () => {
    const catalog = await parseObject(validCatalogObject());
    expect(catalog.capabilities.map(({ id }) => id)).toEqual([...REQUIRED_CAPABILITY_IDS].sort());
  });

  test.each([
    ["multiple documents", "schema_version: 1\ncapabilities: []\n---\nother: true\n"],
    ["duplicate root keys", "schema_version: 1\nschema_version: 1\ncapabilities: []\n"],
    ["anchor", "schema_version: &version 1\ncapabilities: []\n"],
    ["alias", "schema_version: &version 1\ncapabilities: []\nextra: *version\n"],
    ["merge key", "schema_version: 1\nbase: &base\n  title: base\ncapabilities:\n  - <<: *base\n"],
    ["custom tag warning", "schema_version: 1\ncapabilities: !unsafe []\n"],
  ])("rejects %s", async (_label, source) => {
    const root = await createRepoRoot();
    await expect(parseCatalogText(source, { repoRoot: root, now: FIXED_NOW })).rejects.toBeInstanceOf(
      CatalogValidationError,
    );
  });

  test("rejects a tagged scalar mapping key at any depth", async () => {
    const root = await createRepoRoot();
    try {
      await parseCatalogText("!!str schema_version: 1\ncapabilities: []\n", {
        repoRoot: root,
        now: FIXED_NOW,
      });
      throw new Error("expected a tagged scalar key to fail");
    } catch (error) {
      expectCatalogError(error, "YAML_TAG_FORBIDDEN");
    }
  });

  test("rejects input larger than the named byte limit", async () => {
    const root = await createRepoRoot();
    const source = `schema_version: 1\ncapabilities: []\n#${"x".repeat(CATALOG_MAX_BYTES)}`;
    await expect(parseCatalogText(source, { repoRoot: root, now: FIXED_NOW })).rejects.toThrow("CATALOG_TOO_LARGE");
  });
});

describe("deep catalog validation", () => {
  test("rejects an empty catalog and empty required arrays", async () => {
    await expect(parseObject({ schema_version: 1, capabilities: [] })).rejects.toThrow("CATALOG_EMPTY");

    const input = validCatalogObject();
    required(input.capabilities[0]).audiences = [];
    await expect(parseObject(input)).rejects.toThrow("CATALOG_SCHEMA_INVALID");
  });

  test("rejects duplicate IDs and tags", async () => {
    const duplicateId = validCatalogObject();
    required(duplicateId.capabilities[1]).id = required(duplicateId.capabilities[0]).id;
    required(duplicateId.capabilities[1]).public_url = required(duplicateId.capabilities[0]).public_url;
    await expect(parseObject(duplicateId)).rejects.toThrow("CAPABILITY_ID_DUPLICATE");

    const duplicateTag = validCatalogObject();
    required(duplicateTag.capabilities[0]).tags = ["getting-started", "getting-started"];
    await expect(parseObject(duplicateTag)).rejects.toThrow("CAPABILITY_TAG_DUPLICATE");
  });

  test.each([
    ["dot segments", "/docs/capabilities/../../admin"],
    ["query strings", "/docs/capabilities/what-is-studio?from=docs"],
    ["fragments", "/docs/capabilities/what-is-studio#overview"],
    ["an ID mismatch", "/docs/capabilities/first-generation"],
  ])("rejects public URLs with %s", async (_label, publicUrl) => {
    const input = validCatalogObject();
    required(input.capabilities[0]).public_url = publicUrl;
    await expect(parseObject(input)).rejects.toThrow("CATALOG_SCHEMA_INVALID");
  });

  test("rejects missing relationship targets and public-to-internal relationships", async () => {
    const missingTarget = validCatalogObject();
    required(missingTarget.capabilities[0]).relationships = [{ type: "related", capability_id: "missing-capability" }];
    await expect(parseObject(missingTarget)).rejects.toThrow("RELATIONSHIP_TARGET_MISSING");

    const internalTarget = validCatalogObject();
    const internalCapability = capability("internal-secret-canary");
    internalCapability.visibility = "internal";
    internalTarget.capabilities.push(internalCapability);
    required(internalTarget.capabilities[0]).relationships = [
      { type: "related", capability_id: internalCapability.id },
    ];
    await expect(parseObject(internalTarget)).rejects.toThrow("PUBLIC_RELATIONSHIP_TARGET_NOT_PUBLIC");
  });

  test("rejects unknown and prototype-pollution-shaped fields", async () => {
    const unknown = validCatalogObject() as Record<string, unknown>;
    unknown.surprise = true;
    await expect(parseObject(unknown)).rejects.toThrow("CATALOG_SCHEMA_INVALID");

    const root = await createRepoRoot();
    await expect(
      parseCatalogText("schema_version: 1\ncapabilities: []\nconstructor:\n  prototype:\n    polluted: true\n", {
        repoRoot: root,
        now: FIXED_NOW,
      }),
    ).rejects.toThrow("YAML_POLLUTION_KEY");
  });

  test("rejects malformed nested enums and missing owner", async () => {
    const badState = validCatalogObject();
    required(required(badState.capabilities[0]).states[0]).name = "magical";
    await expect(parseObject(badState)).rejects.toThrow("CATALOG_SCHEMA_INVALID");

    const missingOwner = validCatalogObject() as {
      schema_version: number;
      capabilities: Array<Record<string, unknown>>;
    };
    delete required(missingOwner.capabilities[0]).owner;
    await expect(parseObject(missingOwner)).rejects.toThrow("CATALOG_SCHEMA_INVALID");
  });

  test("requires all pilot IDs without forbidding future records", async () => {
    const missing = validCatalogObject();
    missing.capabilities.pop();
    await expect(parseObject(missing)).rejects.toThrow("CAPABILITY_REQUIRED_ID_MISSING");

    const extended = validCatalogObject();
    extended.capabilities.push(capability("future-record"));
    const parsed = await parseObject(extended);
    expect(parsed.capabilities).toHaveLength(REQUIRED_CAPABILITY_IDS.length + 1);
  });
});

describe("evidence and freshness", () => {
  test("rejects absolute, traversal, missing, directory, and symlink evidence paths", async () => {
    const root = await createRepoRoot();

    for (const evidencePath of ["/etc/passwd", "../outside.ts", "ui/src/missing.ts", "ui/src"]) {
      const input = validCatalogObject();
      required(required(input.capabilities[0]).evidence.items[0]).path = evidencePath;
      try {
        await parseObject(input, { root });
        throw new Error(`expected ${evidencePath} to fail`);
      } catch (error) {
        expectCatalogError(error, "EVIDENCE_PATH_INVALID");
      }
    }

    await symlink(join(root, "AGENTS.md"), join(root, "ui/src/symlink.ts"));
    const symlinked = validCatalogObject();
    required(required(symlinked.capabilities[0]).evidence.items[0]).path = "ui/src/symlink.ts";
    await expect(parseObject(symlinked, { root })).rejects.toThrow("EVIDENCE_PATH_INVALID");
  });

  test.each([
    "ui/src/missing.ts",
    "ui/src/unreadable/evidence.ts",
  ])("keeps filesystem failure details path-free for %s", async (evidencePath) => {
    const root = await createRepoRoot();
    const unreadableDirectory = join(root, "ui/src/unreadable");
    await mkdir(unreadableDirectory);
    await writeFile(join(unreadableDirectory, "evidence.ts"), "export {};\n");
    if (evidencePath.includes("unreadable")) await chmod(unreadableDirectory, 0);

    const input = validCatalogObject();
    required(required(input.capabilities[0]).evidence.items[0]).path = evidencePath;
    try {
      await parseObject(input, { root });
      throw new Error(`expected ${evidencePath} to fail`);
    } catch (error) {
      expectCatalogError(error, "EVIDENCE_PATH_INVALID");
      const evidenceIssue = (error as CatalogValidationError).issues.find(
        (issue) => issue.code === "EVIDENCE_PATH_INVALID",
      );
      expect(evidenceIssue?.reason).toBe("evidence path does not exist or is not accessible");
      expect(String(error)).not.toContain(root);
    } finally {
      await chmod(unreadableDirectory, 0o700);
    }
  });

  test("rejects stale and future evidence against an injected clock", async () => {
    const invalid = validCatalogObject();
    required(invalid.capabilities[0]).evidence.verified_at = "2026-99-99T00:00:00.000Z";
    await expect(parseObject(invalid, { now: FIXED_NOW })).rejects.toThrow("CATALOG_SCHEMA_INVALID");

    const stale = validCatalogObject();
    required(stale.capabilities[0]).evidence.verified_at = "2026-01-01T00:00:00.000Z";
    await expect(parseObject(stale, { now: FIXED_NOW })).rejects.toThrow("EVIDENCE_STALE");

    const future = validCatalogObject();
    required(future.capabilities[0]).evidence.verified_at = "2026-07-28T00:00:00.000Z";
    await expect(parseObject(future, { now: FIXED_NOW })).rejects.toThrow("EVIDENCE_FUTURE");
  });

  test.each([
    "2026-02-31T00:00:00.000Z",
    "2025-02-29T00:00:00Z",
  ])("rejects impossible UTC calendar timestamp %s", async (verifiedAt) => {
    const input = validCatalogObject();
    required(input.capabilities[0]).evidence.verified_at = verifiedAt;
    await expect(parseObject(input, { now: FIXED_NOW })).rejects.toThrow("CATALOG_SCHEMA_INVALID");
  });
});
