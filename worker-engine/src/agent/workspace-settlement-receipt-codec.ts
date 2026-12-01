import { MAX_BRIDGE_SCANNED_ENTRIES, WORKSPACE_PULL_BASELINE_MAX_BYTES } from "@/sandbox/bridge-limits.ts";
import type {
  WorkspaceSettlementPublication,
  WorkspaceSettlementPublicationFailure,
  WorkspaceSettlementReceipt,
  WorkspaceSettlementSkip,
} from "./workspace-settlement-receipt.ts";

export const WORKSPACE_SETTLEMENT_RECEIPT_STORAGE_VERSION = 2 as const;
export const MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS = MAX_BRIDGE_SCANNED_ENTRIES;
export const MAX_WORKSPACE_SETTLEMENT_RECEIPT_JSON_BYTES = WORKSPACE_PULL_BASELINE_MAX_BYTES;
/** Pull and project-file skips are normalized by reason/unit before this boundary. */
export const MAX_WORKSPACE_SETTLEMENT_RECEIPT_SKIP_GROUPS = 32;
/**
 * A realistic maximum receipt can name the full manifest in six semantic
 * collections (pull, manifest, synced, updated, deleted, and loss). This is a
 * receipt-wide budget: many individually valid arrays cannot multiply it.
 */
export const MAX_WORKSPACE_SETTLEMENT_RECEIPT_COLLECTION_ENTRIES = MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS * 6;
export const MAX_WORKSPACE_SETTLEMENT_RECEIPT_EXPANDED_REFERENCES = MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS * 6;

export class WorkspaceSettlementReceiptDecodeBudget {
  #collectionEntries = 0;
  #expandedReferences = 0;

  consumeCollectionEntries(count: number): boolean {
    if (!Number.isSafeInteger(count) || count < 0) return false;
    this.#collectionEntries += count;
    return this.#collectionEntries <= MAX_WORKSPACE_SETTLEMENT_RECEIPT_COLLECTION_ENTRIES;
  }

  consumeExpandedReferences(count: number): boolean {
    if (!Number.isSafeInteger(count) || count < 0) return false;
    this.#expandedReferences += count;
    return this.#expandedReferences <= MAX_WORKSPACE_SETTLEMENT_RECEIPT_EXPANDED_REFERENCES;
  }
}

function serializedJsonUtf8Bytes(value: unknown): number | null {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? null : Buffer.byteLength(serialized);
  } catch {
    return null;
  }
}

export function createWorkspaceSettlementReceiptDecodeBudget(
  value: unknown,
  knownJsonUtf8Bytes?: number,
): WorkspaceSettlementReceiptDecodeBudget | null {
  const bytes = knownJsonUtf8Bytes ?? serializedJsonUtf8Bytes(value);
  if (bytes === null || bytes > MAX_WORKSPACE_SETTLEMENT_RECEIPT_JSON_BYTES) return null;
  return new WorkspaceSettlementReceiptDecodeBudget();
}

function consumeCollection(budget: WorkspaceSettlementReceiptDecodeBudget, value: unknown): value is unknown[] {
  return Array.isArray(value) && budget.consumeCollectionEntries(value.length);
}

function consumeReferenceCollection(
  budget: WorkspaceSettlementReceiptDecodeBudget,
  value: unknown,
): value is unknown[] {
  return consumeCollection(budget, value) && budget.consumeExpandedReferences(value.length);
}

function consumeV1Skips(budget: WorkspaceSettlementReceiptDecodeBudget, value: unknown): boolean {
  if (
    !Array.isArray(value) ||
    value.length > MAX_WORKSPACE_SETTLEMENT_RECEIPT_SKIP_GROUPS ||
    !budget.consumeCollectionEntries(value.length)
  ) {
    return false;
  }
  return value.every((entry) => isObject(entry) && consumeReferenceCollection(budget, entry.paths));
}

/** Receipt-wide admission for the expanded semantic authority before storage encoding. */
export function validateWorkspaceSettlementReceiptSemanticBudget(
  value: unknown,
  budget: WorkspaceSettlementReceiptDecodeBudget,
): boolean {
  if (
    !isObject(value) ||
    !isObject(value.pull) ||
    !isObject(value.projectFiles) ||
    !isObject(value.publications) ||
    !isObject(value.loss)
  ) {
    return false;
  }
  if (
    !consumeReferenceCollection(budget, value.pull.changedPaths) ||
    !consumeReferenceCollection(budget, value.pull.deletedPaths) ||
    !consumeV1Skips(budget, value.pull.skipped) ||
    !consumeReferenceCollection(budget, value.projectFiles.manifest) ||
    !consumeReferenceCollection(budget, value.projectFiles.syncedPaths) ||
    !consumeReferenceCollection(budget, value.projectFiles.updatedPaths) ||
    !consumeReferenceCollection(budget, value.projectFiles.deletedPaths) ||
    !consumeV1Skips(budget, value.projectFiles.skipped) ||
    !consumeReferenceCollection(budget, value.publications.artifacts) ||
    !consumeReferenceCollection(budget, value.publications.failures) ||
    !consumeReferenceCollection(budget, value.loss.knownPaths)
  ) {
    return false;
  }
  for (const failure of value.publications.failures) {
    if (!isObject(failure)) return false;
    if (
      (failure.missingAssets !== undefined && !consumeReferenceCollection(budget, failure.missingAssets)) ||
      (failure.ambiguousAssets !== undefined && !consumeReferenceCollection(budget, failure.ambiguousAssets))
    ) {
      return false;
    }
  }
  return true;
}

type CompactPathRef = number;
type CompactPathSet = CompactPathRef[] | { ranges: number[] };

interface CompactWorkspaceSettlementReceipt {
  version: typeof WORKSPACE_SETTLEMENT_RECEIPT_STORAGE_VERSION;
  stage: WorkspaceSettlementReceipt["stage"];
  paths: string[];
  pull: {
    status: WorkspaceSettlementReceipt["pull"]["status"];
    manifestComplete: boolean;
    truncation: WorkspaceSettlementReceipt["pull"]["truncation"];
    changedPaths: CompactPathSet;
    deletedPaths: CompactPathSet;
    skipped: Array<Omit<WorkspaceSettlementSkip, "paths"> & { paths: CompactPathSet }>;
  };
  projectFiles: {
    status: WorkspaceSettlementReceipt["projectFiles"]["status"];
    mode: WorkspaceSettlementReceipt["projectFiles"]["mode"];
    manifest: Array<[path: CompactPathRef, deleted: 0 | 1, kind: 0 | 1]>;
    syncedPaths: CompactPathSet;
    updatedPaths: CompactPathSet;
    deletedPaths: CompactPathSet;
    skipped: Array<Omit<WorkspaceSettlementSkip, "paths"> & { paths: CompactPathSet }>;
  };
  publications: {
    status: WorkspaceSettlementReceipt["publications"]["status"];
    artifacts: Array<Omit<WorkspaceSettlementPublication, "path"> & { path: CompactPathRef }>;
    failures: Array<
      Omit<WorkspaceSettlementPublicationFailure, "path" | "missingAssets" | "ambiguousAssets"> & {
        path: CompactPathRef;
        missingAssets?: CompactPathSet;
        ambiguousAssets?: CompactPathSet;
      }
    >;
  };
  loss: { certainty: WorkspaceSettlementReceipt["loss"]["certainty"]; knownPaths: CompactPathSet };
}

function receiptPaths(receipt: WorkspaceSettlementReceipt): string[] {
  return [
    ...receipt.pull.changedPaths,
    ...receipt.pull.deletedPaths,
    ...receipt.pull.skipped.flatMap((entry) => entry.paths),
    ...receipt.projectFiles.manifest.map((entry) => entry.path),
    ...receipt.projectFiles.syncedPaths,
    ...receipt.projectFiles.updatedPaths,
    ...receipt.projectFiles.deletedPaths,
    ...receipt.projectFiles.skipped.flatMap((entry) => entry.paths),
    ...receipt.publications.artifacts.map((entry) => entry.path),
    ...receipt.publications.failures.flatMap((entry) => [
      entry.path,
      ...(entry.missingAssets ?? []),
      ...(entry.ambiguousAssets ?? []),
    ]),
    ...receipt.loss.knownPaths,
  ];
}

function compactReceipt(receipt: WorkspaceSettlementReceipt): CompactWorkspaceSettlementReceipt {
  const paths = [...new Set(receiptPaths(receipt))].sort();
  if (paths.length > MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS) {
    throw new Error(`Workspace settlement receipt path bound exceeded: ${paths.length}`);
  }
  const indexByPath = new Map(paths.map((path, index) => [path, index]));
  const ref = (path: string): number => {
    const index = indexByPath.get(path);
    if (index === undefined) throw new Error("Workspace settlement receipt path table is incomplete");
    return index;
  };
  const refs = (values: readonly string[]): CompactPathSet => {
    const indices = values.map(ref);
    if (indices.length < 2) return indices;
    const ranges: number[] = [];
    let start = indices[0] as number;
    let count = 1;
    for (let index = 1; index < indices.length; index++) {
      const current = indices[index] as number;
      if (current === start + count) count++;
      else {
        ranges.push(start, count);
        start = current;
        count = 1;
      }
    }
    ranges.push(start, count);
    return JSON.stringify(ranges).length + 11 < JSON.stringify(indices).length ? { ranges } : indices;
  };
  const skips = (values: readonly WorkspaceSettlementSkip[]) =>
    values.map((entry) => ({ ...entry, paths: refs(entry.paths) }));
  return {
    version: WORKSPACE_SETTLEMENT_RECEIPT_STORAGE_VERSION,
    stage: receipt.stage,
    paths,
    pull: {
      ...receipt.pull,
      changedPaths: refs(receipt.pull.changedPaths),
      deletedPaths: refs(receipt.pull.deletedPaths),
      skipped: skips(receipt.pull.skipped),
    },
    projectFiles: {
      ...receipt.projectFiles,
      manifest: receipt.projectFiles.manifest.map((entry) => [
        ref(entry.path),
        entry.deleted ? 1 : 0,
        entry.kind === "directory" ? 1 : 0,
      ]),
      syncedPaths: refs(receipt.projectFiles.syncedPaths),
      updatedPaths: refs(receipt.projectFiles.updatedPaths),
      deletedPaths: refs(receipt.projectFiles.deletedPaths),
      skipped: skips(receipt.projectFiles.skipped),
    },
    publications: {
      ...receipt.publications,
      artifacts: receipt.publications.artifacts.map((entry) => ({ ...entry, path: ref(entry.path) })),
      failures: receipt.publications.failures.map(({ path, missingAssets, ambiguousAssets, ...failure }) => ({
        ...failure,
        path: ref(path),
        ...(missingAssets === undefined ? {} : { missingAssets: refs(missingAssets) }),
        ...(ambiguousAssets === undefined ? {} : { ambiguousAssets: refs(ambiguousAssets) }),
      })),
    },
    loss: { certainty: receipt.loss.certainty, knownPaths: refs(receipt.loss.knownPaths) },
  };
}

export function serializeWorkspaceSettlementReceipt(receipt: WorkspaceSettlementReceipt): string {
  const invalidPath = findInvalidWorkspaceSettlementReceiptPath(receipt);
  if (invalidPath) {
    // Field and shape only: a path is the user's file name and stays out of logs.
    throw new Error(
      `Workspace settlement receipt contains an invalid path in ${invalidPath.field} (${invalidPath.reason})`,
    );
  }
  if (!validateWorkspaceSettlementReceiptSemanticBudget(receipt, new WorkspaceSettlementReceiptDecodeBudget())) {
    throw new Error("Workspace settlement receipt global collection/reference bound exceeded");
  }
  const serialized = JSON.stringify(compactReceipt(receipt));
  const bytes = Buffer.byteLength(serialized);
  if (bytes > MAX_WORKSPACE_SETTLEMENT_RECEIPT_JSON_BYTES) {
    throw new Error(`Workspace settlement receipt JSON byte bound exceeded: ${bytes}`);
  }
  return serialized;
}

/** The first receipt field holding a path outside the project path contract, and why. */
function findInvalidWorkspaceSettlementReceiptPath(
  receipt: WorkspaceSettlementReceipt,
): { field: string; reason: UnsafeRelativePathReason } | null {
  const fields: Array<[field: string, paths: readonly string[]]> = [
    ["pull.changedPaths", receipt.pull.changedPaths],
    ["pull.deletedPaths", receipt.pull.deletedPaths],
    ["pull.skipped.paths", receipt.pull.skipped.flatMap((entry) => entry.paths)],
    ["projectFiles.manifest", receipt.projectFiles.manifest.map((entry) => entry.path)],
    ["projectFiles.syncedPaths", receipt.projectFiles.syncedPaths],
    ["projectFiles.updatedPaths", receipt.projectFiles.updatedPaths],
    ["projectFiles.deletedPaths", receipt.projectFiles.deletedPaths],
    ["projectFiles.skipped.paths", receipt.projectFiles.skipped.flatMap((entry) => entry.paths)],
    ["publications.artifacts.path", receipt.publications.artifacts.map((entry) => entry.path)],
    ["publications.failures.path", receipt.publications.failures.map((entry) => entry.path)],
    [
      "publications.failures.missingAssets",
      receipt.publications.failures.flatMap((entry) => entry.missingAssets ?? []),
    ],
    [
      "publications.failures.ambiguousAssets",
      receipt.publications.failures.flatMap((entry) => entry.ambiguousAssets ?? []),
    ],
    ["loss.knownPaths", receipt.loss.knownPaths],
  ];
  for (const [field, paths] of fields) {
    for (const path of paths) {
      const reason = unsafeRelativePathReason(path);
      if (reason) return { field, reason };
    }
  }
  return null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type UnsafeRelativePathReason = "not_a_string" | "empty" | "absolute" | "nul_byte" | "empty_or_dot_segment";

function unsafeRelativePathReason(value: unknown): UnsafeRelativePathReason | null {
  if (typeof value !== "string") return "not_a_string";
  if (value.length === 0) return "empty";
  if (value.startsWith("/")) return "absolute";
  if (value.includes("\0")) return "nul_byte";
  return value.split("/").every((part) => part !== "" && part !== "." && part !== "..") ? null : "empty_or_dot_segment";
}

/** The one durable project path rule: relative, non-empty, no NUL, no empty/dot/traversal segment. */
export function isWorkspaceSettlementReceiptPath(value: unknown): value is string {
  return unsafeRelativePathReason(value) === null;
}

function isCanonicalPathTable(value: unknown, budget: WorkspaceSettlementReceiptDecodeBudget): value is string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS ||
    !budget.consumeCollectionEntries(value.length)
  ) {
    return false;
  }
  let previous: string | null = null;
  for (const path of value) {
    if (!isWorkspaceSettlementReceiptPath(path) || (previous !== null && previous >= path)) return false;
    previous = path;
  }
  return true;
}

function decodeRefs(
  value: unknown,
  paths: readonly string[],
  budget: WorkspaceSettlementReceiptDecodeBudget,
): string[] | null {
  if (Array.isArray(value)) {
    if (!budget.consumeCollectionEntries(value.length) || !budget.consumeExpandedReferences(value.length)) {
      return null;
    }
    if (value.length > MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS) return null;
    const decoded: string[] = [];
    let previous = -1;
    for (const candidate of value) {
      if (
        !Number.isSafeInteger(candidate) ||
        (candidate as number) <= previous ||
        (candidate as number) >= paths.length
      ) {
        return null;
      }
      previous = candidate as number;
      decoded.push(paths[candidate as number] as string);
    }
    return decoded;
  }
  if (isObject(value) && Array.isArray(value.ranges) && value.ranges.length % 2 === 0) {
    if (!budget.consumeCollectionEntries(value.ranges.length)) return null;
    let expandedCount = 0;
    for (let index = 0; index < value.ranges.length; index += 2) {
      const start = value.ranges[index];
      const count = value.ranges[index + 1];
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(count) ||
        (start as number) < 0 ||
        (count as number) < 1
      ) {
        return null;
      }
      if ((count as number) > MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS - expandedCount) return null;
      expandedCount += count as number;
    }
    if (!budget.consumeExpandedReferences(expandedCount)) return null;
    const decoded: string[] = [];
    let previous = -1;
    for (let index = 0; index < value.ranges.length; index += 2) {
      const start = value.ranges[index] as number;
      const count = value.ranges[index + 1] as number;
      for (let offset = 0; offset < count; offset++) {
        const candidate = start + offset;
        if (!Number.isSafeInteger(candidate) || candidate <= previous || candidate >= paths.length) return null;
        previous = candidate;
        decoded.push(paths[candidate] as string);
      }
    }
    return decoded;
  }
  return null;
}

function decodeSkips(
  value: unknown,
  paths: readonly string[],
  budget: WorkspaceSettlementReceiptDecodeBudget,
): unknown[] | null {
  if (
    !Array.isArray(value) ||
    value.length > MAX_WORKSPACE_SETTLEMENT_RECEIPT_SKIP_GROUPS ||
    !budget.consumeCollectionEntries(value.length)
  ) {
    return null;
  }
  const decoded: unknown[] = [];
  for (const entry of value) {
    if (!isObject(entry)) return null;
    const pathValues = decodeRefs(entry.paths, paths, budget);
    if (!pathValues) return null;
    decoded.push({ ...entry, paths: pathValues });
  }
  return decoded;
}

/** Decode only compact v2. The owning receipt parser validates every expanded field and derived fact. */
export function decodeWorkspaceSettlementReceiptV2(
  value: unknown,
  budget: WorkspaceSettlementReceiptDecodeBudget,
): unknown | null {
  if (!isObject(value) || value.version !== WORKSPACE_SETTLEMENT_RECEIPT_STORAGE_VERSION) return null;
  if (!isCanonicalPathTable(value.paths, budget)) return null;
  const paths = value.paths as string[];
  if (
    !isObject(value.pull) ||
    !isObject(value.projectFiles) ||
    !isObject(value.publications) ||
    !isObject(value.loss)
  ) {
    return null;
  }
  const changedPaths = decodeRefs(value.pull.changedPaths, paths, budget);
  const pullDeletedPaths = decodeRefs(value.pull.deletedPaths, paths, budget);
  const pullSkipped = decodeSkips(value.pull.skipped, paths, budget);
  const manifest =
    Array.isArray(value.projectFiles.manifest) &&
    value.projectFiles.manifest.length <= MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS &&
    budget.consumeCollectionEntries(value.projectFiles.manifest.length) &&
    budget.consumeExpandedReferences(value.projectFiles.manifest.length)
      ? value.projectFiles.manifest.map((entry) => {
          if (
            !Array.isArray(entry) ||
            entry.length !== 3 ||
            !Number.isSafeInteger(entry[0]) ||
            (entry[1] !== 0 && entry[1] !== 1) ||
            (entry[2] !== 0 && entry[2] !== 1)
          ) {
            return null;
          }
          const path = paths[entry[0] as number];
          return path === undefined
            ? null
            : { path, deleted: entry[1] === 1, kind: entry[2] === 1 ? ("directory" as const) : ("file" as const) };
        })
      : null;
  const syncedPaths = decodeRefs(value.projectFiles.syncedPaths, paths, budget);
  const updatedPaths = decodeRefs(value.projectFiles.updatedPaths, paths, budget);
  const projectDeletedPaths = decodeRefs(value.projectFiles.deletedPaths, paths, budget);
  const projectSkipped = decodeSkips(value.projectFiles.skipped, paths, budget);
  const artifacts =
    Array.isArray(value.publications.artifacts) &&
    value.publications.artifacts.length <= MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS &&
    budget.consumeCollectionEntries(value.publications.artifacts.length) &&
    budget.consumeExpandedReferences(value.publications.artifacts.length)
      ? value.publications.artifacts.map((entry) => {
          if (!isObject(entry) || !Number.isSafeInteger(entry.path)) return null;
          const path = paths[entry.path as number];
          return path === undefined ? null : { ...entry, path };
        })
      : null;
  let failures: unknown[] | null = null;
  if (
    Array.isArray(value.publications.failures) &&
    value.publications.failures.length <= MAX_WORKSPACE_SETTLEMENT_RECEIPT_PATHS &&
    budget.consumeCollectionEntries(value.publications.failures.length) &&
    budget.consumeExpandedReferences(value.publications.failures.length)
  ) {
    failures = [];
    for (const entry of value.publications.failures) {
      if (!isObject(entry) || !Number.isSafeInteger(entry.path)) return null;
      const path = paths[entry.path as number];
      if (path === undefined) return null;
      const missingAssets =
        entry.missingAssets === undefined ? undefined : decodeRefs(entry.missingAssets, paths, budget);
      if (missingAssets === null) return null;
      const ambiguousAssets =
        entry.ambiguousAssets === undefined ? undefined : decodeRefs(entry.ambiguousAssets, paths, budget);
      if (ambiguousAssets === null) return null;
      failures.push({
        ...entry,
        path,
        ...(missingAssets === undefined ? {} : { missingAssets }),
        ...(ambiguousAssets === undefined ? {} : { ambiguousAssets }),
      });
    }
  }
  const knownPaths = decodeRefs(value.loss.knownPaths, paths, budget);
  if (
    !changedPaths ||
    !pullDeletedPaths ||
    !pullSkipped ||
    !manifest ||
    manifest.some((entry) => entry === null) ||
    !syncedPaths ||
    !updatedPaths ||
    !projectDeletedPaths ||
    !projectSkipped ||
    !artifacts ||
    artifacts.some((entry) => entry === null) ||
    !failures ||
    !knownPaths
  ) {
    return null;
  }
  return {
    version: 1,
    stage: value.stage,
    pull: { ...value.pull, changedPaths, deletedPaths: pullDeletedPaths, skipped: pullSkipped },
    projectFiles: {
      ...value.projectFiles,
      manifest,
      syncedPaths,
      updatedPaths,
      deletedPaths: projectDeletedPaths,
      skipped: projectSkipped,
    },
    publications: { ...value.publications, artifacts, failures },
    loss: { ...value.loss, knownPaths },
  };
}
