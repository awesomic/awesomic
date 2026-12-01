import type { CanonicalCapability, CanonicalCatalog, CapabilityState } from "./catalog";
import type { DocsAvailability } from "./pilot";

export type PublicCapability = {
  id: string;
  title: string;
  summary: string;
  productStatus: "shipped" | "beta" | "deprecated";
  availability: DocsAvailability;
  publicationState: "reserved" | "live";
  publicUrl: string;
  audiences: Array<"developers" | "marketing-managers">;
  tags: string[];
  prerequisites: string[];
  userFlow: string[];
  states: CapabilityState[];
  relationships: Array<{ type: "inherits" | "related"; capabilityId: string }>;
  evidenceStatus: "repo_verified" | "release_verified";
};

export type PublicRegistry = {
  schemaVersion: 1;
  publicationState: "provisional";
  registryVersion: string;
  capabilities: PublicCapability[];
};

export type CatalogDigests = {
  productDigest: string;
  runtimeDigest: string;
};

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function sha256(value: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(value);
  return hasher.digest("hex");
}

function canonicalize(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonicalize(nested)]),
    );
  }
  return value;
}

function canonicalBytes(value: JsonValue): string {
  return JSON.stringify(canonicalize(value));
}

function publicCapability(capability: CanonicalCapability): PublicCapability {
  if (capability.productStatus === "planned") {
    throw new Error(`public capability ${capability.id} cannot have planned status`);
  }
  if (capability.evidence.verification === "unverified") {
    throw new Error(`public capability ${capability.id} must be verified`);
  }
  return {
    id: capability.id,
    title: capability.title,
    summary: capability.summary,
    productStatus: capability.productStatus,
    availability:
      capability.availability.kind === "all"
        ? { kind: "all" }
        : { kind: "plan_specific", plans: [...capability.availability.plans] },
    publicationState: capability.publicationState,
    publicUrl: capability.publicUrl,
    audiences: [...capability.audiences].sort(),
    tags: [...capability.tags].sort(),
    prerequisites: capability.prerequisites,
    userFlow: capability.userFlow,
    states: capability.states,
    relationships: [...capability.relationships].sort((left, right) =>
      `${left.type}:${left.capabilityId}`.localeCompare(`${right.type}:${right.capabilityId}`),
    ),
    evidenceStatus: capability.evidence.verification,
  };
}

function productDigestInput(capabilities: CanonicalCapability[]): JsonValue {
  return capabilities
    .filter(({ visibility }) => visibility === "public")
    .map(publicCapability)
    .sort((left, right) => left.id.localeCompare(right.id)) as unknown as JsonValue;
}

function assertPublicRelationshipTargets(capabilities: CanonicalCapability[]): void {
  const visibilityById = new Map(capabilities.map(({ id, visibility }) => [id, visibility]));
  for (const capability of capabilities) {
    if (capability.visibility !== "public") continue;
    for (const relationship of capability.relationships) {
      if (visibilityById.get(relationship.capabilityId) !== "public") {
        throw new Error(
          `public capability ${capability.id} relationship target ${relationship.capabilityId} must exist and be public`,
        );
      }
    }
  }
}

function runtimeDigestInput(capabilities: CanonicalCapability[]): JsonValue {
  return capabilities
    .map(({ id, owner, evidence, runtime }) => ({
      id,
      owner,
      evidence: {
        ...evidence,
        items: [...evidence.items].sort((left, right) =>
          `${left.path}:${left.kind}`.localeCompare(`${right.path}:${right.kind}`),
        ),
      },
      runtime: {
        references: [...runtime.references].sort(),
        operationalNotes: [...runtime.operationalNotes].sort(),
      },
    }))
    .sort((left, right) => left.id.localeCompare(right.id)) as unknown as JsonValue;
}

export function buildCatalogDigests(catalog: CanonicalCatalog): CatalogDigests {
  assertPublicRelationshipTargets(catalog.capabilities);
  return {
    productDigest: sha256(canonicalBytes(productDigestInput(catalog.capabilities))),
    runtimeDigest: sha256(canonicalBytes(runtimeDigestInput(catalog.capabilities))),
  };
}

export function buildPublicRegistry(catalog: CanonicalCatalog): PublicRegistry {
  const { productDigest } = buildCatalogDigests(catalog);
  const capabilities = catalog.capabilities
    .filter(({ visibility }) => visibility === "public")
    .map(publicCapability)
    .sort((left, right) => left.id.localeCompare(right.id));
  if (capabilities.length === 0) {
    throw new Error("public registry cannot be empty");
  }

  return {
    schemaVersion: 1,
    publicationState: "provisional",
    registryVersion: `sha256:${productDigest}`,
    capabilities,
  };
}

function publicCapabilityJson(capability: PublicCapability): JsonValue {
  return {
    id: capability.id,
    title: capability.title,
    summary: capability.summary,
    product_status: capability.productStatus,
    availability:
      capability.availability.kind === "all"
        ? { kind: "all" }
        : { kind: "plan_specific", plans: [...capability.availability.plans] },
    publication_state: capability.publicationState,
    public_url: capability.publicUrl,
    audiences: capability.audiences,
    tags: capability.tags,
    prerequisites: capability.prerequisites,
    user_flow: capability.userFlow,
    states: capability.states,
    relationships: capability.relationships.map(({ type, capabilityId }) => ({
      type,
      capability_id: capabilityId,
    })),
    evidence_status: capability.evidenceStatus,
  };
}

function prettyJson(value: JsonValue, depth = 0): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const indent = "  ".repeat(depth);
  const nestedIndent = "  ".repeat(depth + 1);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const compact = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
    if (value.every((item) => item === null || typeof item !== "object") && indent.length + compact.length <= 120) {
      return compact;
    }
    return `[\n${value.map((item) => `${nestedIndent}${prettyJson(item, depth + 1)}`).join(",\n")}\n${indent}]`;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return "{}";
  return `{\n${entries
    .map(([key, nested]) => `${nestedIndent}${JSON.stringify(key)}: ${prettyJson(nested, depth + 1)}`)
    .join(",\n")}\n${indent}}`;
}

export function serializePublicRegistry(registry: PublicRegistry): string {
  const serialized: JsonValue = {
    schema_version: registry.schemaVersion,
    publication_state: registry.publicationState,
    registry_version: registry.registryVersion,
    capabilities: registry.capabilities.map(publicCapabilityJson),
  };
  return `${prettyJson(serialized)}\n`;
}
