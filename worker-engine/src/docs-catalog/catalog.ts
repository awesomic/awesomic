import { lstat } from "node:fs/promises";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { isAlias, isMap, isNode, isPair, isScalar, isSeq, parseAllDocuments } from "yaml";
import { z } from "zod";
import { DOCS_PILOT_CAPABILITY_IDS, DOCS_PLAN_IDS, type DocsAvailability } from "./pilot";

export const CATALOG_SCHEMA_VERSION = 1 as const;
export const CATALOG_MAX_BYTES = 512 * 1024;
export const CATALOG_MAX_EVIDENCE_AGE_DAYS = 90;
export const REQUIRED_CAPABILITY_IDS = DOCS_PILOT_CAPABILITY_IDS;

const ALLOWED_EVIDENCE_ROOTS = ["AGENTS.md", "docs/agents", "ui/src", "worker-engine/src"];
const POLLUTION_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const STABLE_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RFC3339_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const EVIDENCE_PATH_FAILURE_REASONS = {
  invalidSyntax: "path must be normalized and under an approved repository root",
  outsideRepository: "path escapes the repository root",
  inaccessible: "evidence path does not exist or is not accessible",
  symlink: "symlinked evidence is forbidden",
  notFile: "evidence must be a regular file",
} as const;

export type CatalogIssue = {
  code: string;
  path: string;
  recordId?: string;
  reason: string;
  hint: string;
};

export class CatalogValidationError extends Error {
  readonly issues: CatalogIssue[];

  constructor(issues: CatalogIssue[]) {
    super(
      issues
        .map(
          ({ code, path, recordId, reason, hint }) =>
            `${code}${recordId ? ` [${recordId}]` : ""} ${path}: ${reason}. ${hint}`,
        )
        .join("\n"),
    );
    this.name = "CatalogValidationError";
    this.issues = issues;
  }
}

const nonEmptyString = z.string().trim().min(1);
const stringList = z.array(nonEmptyString).min(1);
function isRfc3339UtcInstant(value: string): boolean {
  if (!RFC3339_PATTERN.test(value)) return false;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return false;
  const canonicalValue = value.includes(".") ? value : value.replace("Z", ".000Z");
  return new Date(timestamp).toISOString() === canonicalValue;
}

const stateSchema = z
  .object({
    name: z.enum(["loading", "empty", "blocked", "error", "ready", "reserved", "current", "unpublished_changes"]),
    description: nonEmptyString,
  })
  .strict();
const relationshipSchema = z
  .object({
    type: z.enum(["inherits", "related"]),
    capability_id: nonEmptyString.regex(STABLE_ID_PATTERN),
  })
  .strict();
const evidenceItemSchema = z
  .object({
    kind: z.enum(["source", "test", "contract"]),
    path: nonEmptyString,
    note: nonEmptyString,
  })
  .strict();
const evidenceSchema = z
  .object({
    verification: z.enum(["repo_verified", "release_verified", "unverified"]),
    verified_at: z.string().min(1).refine(isRfc3339UtcInstant, "Invalid RFC 3339 UTC timestamp"),
    items: z.array(evidenceItemSchema).min(1),
  })
  .strict();
const runtimeSchema = z
  .object({
    references: z.array(nonEmptyString),
    operational_notes: z.array(nonEmptyString),
  })
  .strict();
const availabilitySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("all") }).strict(),
  z
    .object({
      kind: z.literal("plan_specific"),
      plans: z.array(z.enum(DOCS_PLAN_IDS)).min(1),
    })
    .strict(),
]);
const capabilitySchema = z
  .object({
    id: nonEmptyString.regex(STABLE_ID_PATTERN),
    title: nonEmptyString,
    summary: nonEmptyString,
    product_status: z.enum(["shipped", "beta", "deprecated", "planned"]),
    visibility: z.enum(["public", "internal"]),
    availability: availabilitySchema,
    publication_state: z.enum(["reserved", "live"]),
    public_url: z.string().min(1),
    audiences: z.array(z.enum(["developers", "marketing-managers"])).min(1),
    tags: z.array(nonEmptyString.regex(STABLE_ID_PATTERN)).min(1),
    prerequisites: stringList,
    user_flow: stringList,
    states: z.array(stateSchema).min(1),
    relationships: z.array(relationshipSchema),
    owner: z
      .object({
        team: nonEmptyString,
        accountable: nonEmptyString,
      })
      .strict(),
    evidence: evidenceSchema,
    runtime: runtimeSchema,
  })
  .strict()
  .superRefine((capability, context) => {
    const canonicalUrl = `/docs/capabilities/${capability.id}`;
    if (capability.public_url !== canonicalUrl) {
      context.addIssue({
        code: "custom",
        path: ["public_url"],
        message: `Public URL must exactly match ${canonicalUrl}`,
      });
    }
  });
const rawCatalogSchema = z
  .object({
    schema_version: z.literal(CATALOG_SCHEMA_VERSION),
    capabilities: z.array(capabilitySchema),
  })
  .strict();

export type CapabilityState = {
  name: "loading" | "empty" | "blocked" | "error" | "ready" | "reserved" | "current" | "unpublished_changes";
  description: string;
};

export type CanonicalCapability = {
  id: string;
  title: string;
  summary: string;
  productStatus: "shipped" | "beta" | "deprecated" | "planned";
  visibility: "public" | "internal";
  availability: DocsAvailability;
  publicationState: "reserved" | "live";
  publicUrl: string;
  audiences: Array<"developers" | "marketing-managers">;
  tags: string[];
  prerequisites: string[];
  userFlow: string[];
  states: CapabilityState[];
  relationships: Array<{ type: "inherits" | "related"; capabilityId: string }>;
  owner: { team: string; accountable: string };
  evidence: {
    verification: "repo_verified" | "release_verified" | "unverified";
    verifiedAt: string;
    items: Array<{ kind: "source" | "test" | "contract"; path: string; note: string }>;
  };
  runtime: { references: string[]; operationalNotes: string[] };
};

export type CanonicalCatalog = {
  schemaVersion: typeof CATALOG_SCHEMA_VERSION;
  capabilities: CanonicalCapability[];
};

function issue(code: string, path: string, reason: string, hint: string): CatalogIssue {
  return { code, path, reason, hint };
}

function inspectYamlNode(node: unknown, path: string, issues: CatalogIssue[]): void {
  if (node === null || node === undefined) return;
  if (isAlias(node)) {
    issues.push(
      issue("YAML_ALIAS_FORBIDDEN", path, "aliases make the reviewed value indirect", "Inline the value instead"),
    );
    return;
  }
  if (isNode(node)) {
    if (node.anchor) {
      issues.push(
        issue("YAML_ANCHOR_FORBIDDEN", path, "anchors make the reviewed value indirect", "Inline the value instead"),
      );
    }
    if (node.tag) {
      issues.push(
        issue(
          "YAML_TAG_FORBIDDEN",
          path,
          "explicit YAML tags are not part of the catalog contract",
          "Use plain YAML scalars, sequences, and mappings",
        ),
      );
    }
  }
  if (isPair(node)) {
    if (isScalar(node.key)) {
      inspectYamlNode(node.key, `${path}.<key>`, issues);
      const key = String(node.key.value);
      if (key === "<<") {
        issues.push(
          issue(
            "YAML_MERGE_KEY_FORBIDDEN",
            path,
            "merge keys obscure the final mapping",
            "Write every field explicitly",
          ),
        );
      }
      if (POLLUTION_KEYS.has(key)) {
        issues.push(
          issue(
            "YAML_POLLUTION_KEY",
            `${path}.${key}`,
            "prototype-pollution-shaped keys are forbidden",
            "Remove the key",
          ),
        );
      }
      inspectYamlNode(node.value, `${path}.${key}`, issues);
      return;
    }
    inspectYamlNode(node.key, `${path}.<key>`, issues);
    inspectYamlNode(node.value, `${path}.<value>`, issues);
    return;
  }
  if (isMap(node) || isSeq(node)) {
    node.items.forEach((item, index) => {
      inspectYamlNode(item, `${path}[${index}]`, issues);
    });
  }
}

function mapZodIssues(error: z.ZodError): CatalogIssue[] {
  return error.issues.map((zodIssue) =>
    issue(
      "CATALOG_SCHEMA_INVALID",
      zodIssue.path.length > 0 ? `$.${zodIssue.path.join(".")}` : "$",
      zodIssue.message,
      "Match the strict capability catalog schema",
    ),
  );
}

function normalizeCapability(raw: z.infer<typeof capabilitySchema>): CanonicalCapability {
  return {
    id: raw.id,
    title: raw.title,
    summary: raw.summary,
    productStatus: raw.product_status,
    visibility: raw.visibility,
    availability:
      raw.availability.kind === "all" ? { kind: "all" } : { kind: "plan_specific", plans: [...raw.availability.plans] },
    publicationState: raw.publication_state,
    publicUrl: raw.public_url,
    audiences: [...raw.audiences].sort(),
    tags: [...raw.tags].sort(),
    prerequisites: raw.prerequisites,
    userFlow: raw.user_flow,
    states: raw.states,
    relationships: raw.relationships
      .map(({ type, capability_id }) => ({ type, capabilityId: capability_id }))
      .sort((left, right) => `${left.type}:${left.capabilityId}`.localeCompare(`${right.type}:${right.capabilityId}`)),
    owner: raw.owner,
    evidence: {
      verification: raw.evidence.verification,
      verifiedAt: raw.evidence.verified_at,
      items: [...raw.evidence.items].sort((left, right) =>
        `${left.path}:${left.kind}`.localeCompare(`${right.path}:${right.kind}`),
      ),
    },
    runtime: {
      references: [...raw.runtime.references].sort(),
      operationalNotes: [...raw.runtime.operational_notes].sort(),
    },
  };
}

function isUnderAllowedEvidenceRoot(path: string): boolean {
  return ALLOWED_EVIDENCE_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

async function validateEvidencePath(repoRoot: string, evidencePath: string): Promise<void> {
  const normalized = posix.normalize(evidencePath);
  const invalidSyntax =
    isAbsolute(evidencePath) ||
    evidencePath.includes("\\") ||
    normalized !== evidencePath ||
    normalized === "." ||
    normalized.startsWith("../") ||
    !isUnderAllowedEvidenceRoot(normalized);
  if (invalidSyntax) {
    throw new Error(EVIDENCE_PATH_FAILURE_REASONS.invalidSyntax);
  }

  const absoluteRoot = resolve(repoRoot);
  const absolutePath = resolve(absoluteRoot, ...normalized.split("/"));
  const pathFromRoot = relative(absoluteRoot, absolutePath);
  if (pathFromRoot.startsWith(`..${sep}`) || pathFromRoot === ".." || isAbsolute(pathFromRoot)) {
    throw new Error(EVIDENCE_PATH_FAILURE_REASONS.outsideRepository);
  }

  let current = absoluteRoot;
  for (const component of normalized.split("/")) {
    current = join(current, component);
    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(current);
    } catch {
      throw new Error(EVIDENCE_PATH_FAILURE_REASONS.inaccessible);
    }
    if (stats.isSymbolicLink()) throw new Error(EVIDENCE_PATH_FAILURE_REASONS.symlink);
  }
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(absolutePath);
  } catch {
    throw new Error(EVIDENCE_PATH_FAILURE_REASONS.inaccessible);
  }
  if (!stats.isFile()) throw new Error(EVIDENCE_PATH_FAILURE_REASONS.notFile);
}

async function validateCatalogSemantics(catalog: CanonicalCatalog, repoRoot: string, now: Date): Promise<void> {
  const issues: CatalogIssue[] = [];
  const ids = new Set<string>();
  const urls = new Set<string>();

  for (const capability of catalog.capabilities) {
    if (ids.has(capability.id)) {
      issues.push(
        issue(
          "CAPABILITY_ID_DUPLICATE",
          "$.capabilities[].id",
          `duplicate capability ID ${capability.id}`,
          "Use one globally stable ID per record",
        ),
      );
    }
    ids.add(capability.id);
    if (urls.has(capability.publicUrl)) {
      issues.push(
        issue(
          "PUBLIC_URL_DUPLICATE",
          `$.capabilities.${capability.id}.public_url`,
          `duplicate public URL ${capability.publicUrl}`,
          "Reserve one canonical URL per record",
        ),
      );
    }
    urls.add(capability.publicUrl);

    if (new Set(capability.tags).size !== capability.tags.length) {
      issues.push(
        issue(
          "CAPABILITY_TAG_DUPLICATE",
          `$.capabilities.${capability.id}.tags`,
          "tags contain duplicates",
          "Keep each normalized tag once",
        ),
      );
    }
    if (
      capability.availability.kind === "plan_specific" &&
      new Set(capability.availability.plans).size !== capability.availability.plans.length
    ) {
      issues.push(
        issue(
          "CAPABILITY_AVAILABILITY_DUPLICATE",
          `$.capabilities.${capability.id}.availability.plans`,
          "availability plans contain duplicates",
          "Keep each supported plan once",
        ),
      );
    }
    if (capability.visibility === "public" && capability.productStatus === "planned") {
      issues.push(
        issue(
          "PUBLIC_STATUS_UNVERIFIED",
          `$.capabilities.${capability.id}.product_status`,
          "planned records cannot enter the public projection",
          "Use internal visibility until the capability ships",
        ),
      );
    }
    if (capability.visibility === "public" && capability.publicationState !== "reserved") {
      issues.push(
        issue(
          "PUBLICATION_STATE_UNVERIFIED",
          `$.capabilities.${capability.id}.publication_state`,
          "Phase 0 URLs are reserved and not live",
          "Keep publication_state reserved until Phase 1A verifies a live URL",
        ),
      );
    }

    const verifiedAtMs = Date.parse(capability.evidence.verifiedAt);
    const ageMs = now.getTime() - verifiedAtMs;
    if (verifiedAtMs > now.getTime()) {
      issues.push(
        issue(
          "EVIDENCE_FUTURE",
          `$.capabilities.${capability.id}.evidence.verified_at`,
          "evidence verification is in the future",
          "Use the actual completed verification time",
        ),
      );
    } else if (ageMs > CATALOG_MAX_EVIDENCE_AGE_DAYS * 24 * 60 * 60 * 1000) {
      issues.push(
        issue(
          "EVIDENCE_STALE",
          `$.capabilities.${capability.id}.evidence.verified_at`,
          `evidence is older than ${CATALOG_MAX_EVIDENCE_AGE_DAYS} days`,
          "Refresh the referenced evidence before generation",
        ),
      );
    }

    for (const evidence of capability.evidence.items) {
      try {
        await validateEvidencePath(repoRoot, evidence.path);
      } catch (error) {
        issues.push({
          code: "EVIDENCE_PATH_INVALID",
          path: `$.capabilities.${capability.id}.evidence.items.${evidence.path}`,
          recordId: capability.id,
          reason: error instanceof Error ? error.message : "invalid evidence path",
          hint: "Use a normalized repo-relative regular file under an approved root",
        });
      }
    }
  }

  const capabilitiesById = new Map(catalog.capabilities.map((capability) => [capability.id, capability]));
  for (const capability of catalog.capabilities) {
    for (const relationship of capability.relationships) {
      const target = capabilitiesById.get(relationship.capabilityId);
      if (!target) {
        issues.push(
          issue(
            "RELATIONSHIP_TARGET_MISSING",
            `$.capabilities.${capability.id}.relationships.${relationship.capabilityId}`,
            `relationship target ${relationship.capabilityId} does not exist`,
            "Point the relationship at a catalog capability ID",
          ),
        );
      } else if (capability.visibility === "public" && target.visibility !== "public") {
        issues.push(
          issue(
            "PUBLIC_RELATIONSHIP_TARGET_NOT_PUBLIC",
            `$.capabilities.${capability.id}.relationships.${relationship.capabilityId}`,
            `public capability relationship target ${relationship.capabilityId} is not public`,
            "Keep public relationships within the public disclosure graph",
          ),
        );
      }
    }
  }

  for (const requiredId of REQUIRED_CAPABILITY_IDS) {
    if (!ids.has(requiredId)) {
      issues.push(
        issue(
          "CAPABILITY_REQUIRED_ID_MISSING",
          "$.capabilities",
          `required pilot ID ${requiredId} is missing`,
          "Add the reviewed Studio Docs pilot record",
        ),
      );
    }
  }

  if (issues.length > 0) throw new CatalogValidationError(issues);
}

export async function parseCatalogText(
  source: string,
  options: { repoRoot: string; now: Date },
): Promise<CanonicalCatalog> {
  if (Buffer.byteLength(source, "utf8") > CATALOG_MAX_BYTES) {
    throw new CatalogValidationError([
      issue(
        "CATALOG_TOO_LARGE",
        "$",
        `catalog exceeds ${CATALOG_MAX_BYTES} bytes`,
        "Split non-contract prose out of the catalog",
      ),
    ]);
  }

  const documents = parseAllDocuments(source, {
    merge: false,
    prettyErrors: false,
    strict: true,
    uniqueKeys: true,
  });
  if (documents.length !== 1) {
    throw new CatalogValidationError([
      issue(
        "YAML_DOCUMENT_COUNT",
        "$",
        `expected one YAML document, received ${documents.length}`,
        "Keep the catalog in one document",
      ),
    ]);
  }

  const document = documents[0];
  if (!document) {
    throw new CatalogValidationError([
      issue("YAML_DOCUMENT_COUNT", "$", "catalog document is missing", "Add one YAML document"),
    ]);
  }
  const parserIssues = [
    ...document.errors.map((error) => issue("YAML_PARSE_ERROR", "$", error.message, "Correct the YAML syntax")),
    ...document.warnings.map((warning) =>
      issue("YAML_PARSE_WARNING", "$", warning.message, "Remove ambiguous YAML syntax"),
    ),
  ];
  inspectYamlNode(document.contents, "$", parserIssues);
  if (parserIssues.length > 0) throw new CatalogValidationError(parserIssues);

  const parsed = rawCatalogSchema.safeParse(document.toJS({ mapAsMap: false, maxAliasCount: 0 }));
  if (!parsed.success) throw new CatalogValidationError(mapZodIssues(parsed.error));
  if (parsed.data.capabilities.length === 0) {
    throw new CatalogValidationError([
      issue(
        "CATALOG_EMPTY",
        "$.capabilities",
        "catalog has no capabilities",
        "Add the required walking-skeleton records",
      ),
    ]);
  }

  const catalog: CanonicalCatalog = {
    schemaVersion: CATALOG_SCHEMA_VERSION,
    capabilities: parsed.data.capabilities
      .map(normalizeCapability)
      .sort((left, right) => left.id.localeCompare(right.id)),
  };
  await validateCatalogSemantics(catalog, options.repoRoot, options.now);
  return catalog;
}
