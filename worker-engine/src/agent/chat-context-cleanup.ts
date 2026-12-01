import { closeSync, fstatSync } from "node:fs";
import {
  forEachDirectoryNameAt,
  openEnumeratedDirectoryChildFd,
  openExistingDirectoryPathAt,
  removeEmptyDirectoryEntryIfPresent,
  unlinkFileAt,
} from "./directory-fd.ts";

/**
 * How many folders deep a descriptor-per-level walk over a chat's tree may go:
 * each level holds one open descriptor, so the bound is what keeps a deep chain
 * from exhausting the process's descriptors. `walkSingleLinkTree` shares it.
 */
export const CHAT_CONTEXT_CLEANUP_MAX_DEPTH = 32;
const CHAT_CONTEXT_CLEANUP_MAX_ENTRIES = 50_000;

export interface ChatContextCleanupLimits {
  maxDepth: number;
  maxEntries: number;
}

export interface ChatContextCleanupOptions {
  limits?: ChatContextCleanupLimits;
  beforeMutation?: () => void;
  beforeEntryMutation?: (relativePath: string, index: number) => void;
}

interface CleanupPlanEntry {
  kind: "directory" | "leaf";
  relativePath: string;
  parentRelativePath: string;
  name: string;
  depth: number;
  dev: string;
  ino: string;
  parentDev: string;
  parentIno: string;
}

const DEFAULT_CHAT_CONTEXT_CLEANUP_LIMITS: ChatContextCleanupLimits = {
  maxDepth: CHAT_CONTEXT_CLEANUP_MAX_DEPTH,
  maxEntries: CHAT_CONTEXT_CLEANUP_MAX_ENTRIES,
};

export function clearChatContextDirectoryContentsBounded(
  rootFd: number,
  options: ChatContextCleanupOptions = {},
): number {
  const limits = validateCleanupLimits(options.limits ?? DEFAULT_CHAT_CONTEXT_CLEANUP_LIMITS);
  const preflight = buildCleanupPlan(rootFd, limits);
  options.beforeMutation?.();
  const mutationPlan = buildCleanupPlan(rootFd, limits);
  if (!cleanupPlansMatch(preflight, mutationPlan)) throw new Error("chat context changed before bounded cleanup");
  executeCleanupPlan(rootFd, mutationPlan, limits, options.beforeEntryMutation);
  return mutationPlan.length;
}

interface CleanupFrame {
  directoryFd: number;
  relativePath: string;
  depth: number;
  names: string[];
  index: number;
  ownsDescriptor: boolean;
  identity: { dev: string; ino: string };
  parentIdentity: { dev: string; ino: string };
  parentRelativePath: string;
  name: string;
}

function buildCleanupPlan(rootFd: number, limits: ChatContextCleanupLimits): CleanupPlanEntry[] {
  const plan: CleanupPlanEntry[] = [];
  let entries = 0;
  const collectNames = (directoryFd: number): string[] => {
    const names: string[] = [];
    forEachDirectoryNameAt(directoryFd, (name) => {
      entries += 1;
      if (entries > limits.maxEntries) throw new Error("chat context cleanup exceeds the entry-count limit");
      names.push(name);
    });
    return names.sort((left, right) => left.localeCompare(right));
  };
  const rootIdentity = fstatSync(rootFd);
  const rootIdentityStrings = { dev: String(rootIdentity.dev), ino: String(rootIdentity.ino) };
  const frames: CleanupFrame[] = [
    {
      directoryFd: rootFd,
      relativePath: "",
      depth: 0,
      names: collectNames(rootFd),
      index: 0,
      ownsDescriptor: false,
      identity: rootIdentityStrings,
      parentIdentity: rootIdentityStrings,
      parentRelativePath: "",
      name: "",
    },
  ];
  try {
    while (frames.length > 0) {
      const frame = frames.at(-1);
      if (!frame) break;
      const name = frame.names[frame.index++];
      if (name === undefined) {
        frames.pop();
        if (frame.ownsDescriptor) {
          plan.push({
            kind: "directory",
            relativePath: frame.relativePath,
            parentRelativePath: frame.parentRelativePath,
            name: frame.name,
            depth: frame.depth,
            dev: frame.identity.dev,
            ino: frame.identity.ino,
            parentDev: frame.parentIdentity.dev,
            parentIno: frame.parentIdentity.ino,
          });
          closeSync(frame.directoryFd);
        }
        continue;
      }
      const relativePath = frame.relativePath ? `${frame.relativePath}/${name}` : name;
      const childDirectoryFd = openEnumeratedDirectoryChildFd(frame.directoryFd, name);
      if (childDirectoryFd === null) {
        plan.push({
          kind: "leaf",
          relativePath,
          parentRelativePath: frame.relativePath,
          name,
          depth: frame.depth,
          dev: frame.identity.dev,
          ino: frame.identity.ino,
          parentDev: frame.identity.dev,
          parentIno: frame.identity.ino,
        });
        continue;
      }
      const childDepth = frame.depth + 1;
      if (childDepth > limits.maxDepth) {
        closeSync(childDirectoryFd);
        throw new Error("chat context cleanup exceeds the maximum depth");
      }
      const identity = fstatSync(childDirectoryFd);
      try {
        frames.push({
          directoryFd: childDirectoryFd,
          relativePath,
          depth: childDepth,
          names: collectNames(childDirectoryFd),
          index: 0,
          ownsDescriptor: true,
          identity: { dev: String(identity.dev), ino: String(identity.ino) },
          parentIdentity: frame.identity,
          parentRelativePath: frame.relativePath,
          name,
        });
      } catch (error) {
        closeSync(childDirectoryFd);
        throw error;
      }
    }
    return plan;
  } finally {
    for (const frame of frames.reverse()) {
      if (frame.ownsDescriptor) closeSync(frame.directoryFd);
    }
  }
}

function cleanupPlansMatch(first: readonly CleanupPlanEntry[], second: readonly CleanupPlanEntry[]): boolean {
  if (first.length !== second.length) return false;
  return first.every((entry, index) => {
    const other = second[index];
    return (
      other !== undefined &&
      entry.kind === other.kind &&
      entry.relativePath === other.relativePath &&
      entry.parentRelativePath === other.parentRelativePath &&
      entry.name === other.name &&
      entry.depth === other.depth &&
      entry.dev === other.dev &&
      entry.ino === other.ino &&
      entry.parentDev === other.parentDev &&
      entry.parentIno === other.parentIno
    );
  });
}

function executeCleanupPlan(
  rootFd: number,
  plan: readonly CleanupPlanEntry[],
  limits: ChatContextCleanupLimits,
  beforeEntryMutation?: (relativePath: string, index: number) => void,
): void {
  let mutations = 0;
  for (const [index, entry] of plan.entries()) {
    mutations += 1;
    if (mutations > limits.maxEntries) throw new Error("chat context cleanup exceeds the mutation entry-count limit");
    if (entry.depth > limits.maxDepth) throw new Error("chat context cleanup exceeds the mutation depth limit");
    beforeEntryMutation?.(entry.relativePath, index);
    const parentFd = openExistingDirectoryPathAt(rootFd, entry.parentRelativePath || null);
    if (parentFd === null) throw new Error("chat context changed during bounded cleanup");
    try {
      const parentIdentity = fstatSync(parentFd);
      if (String(parentIdentity.dev) !== entry.parentDev || String(parentIdentity.ino) !== entry.parentIno) {
        throw new Error("chat context changed during bounded cleanup");
      }
      if (entry.kind === "leaf") {
        unlinkFileAt(parentFd, entry.name);
        continue;
      }
      const directoryFd = openEnumeratedDirectoryChildFd(parentFd, entry.name);
      if (directoryFd === null) throw new Error("chat context changed during bounded cleanup");
      try {
        const identity = fstatSync(directoryFd);
        if (String(identity.dev) !== entry.dev || String(identity.ino) !== entry.ino) {
          throw new Error("chat context changed during bounded cleanup");
        }
        forEachDirectoryNameAt(directoryFd, () => {
          throw new Error("chat context grew during bounded cleanup");
        });
      } finally {
        closeSync(directoryFd);
      }
      removeEmptyDirectoryEntryIfPresent(parentFd, entry.name);
    } finally {
      closeSync(parentFd);
    }
  }
}

function validateCleanupLimits(limits: ChatContextCleanupLimits): ChatContextCleanupLimits {
  for (const value of [limits.maxDepth, limits.maxEntries]) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("chat context cleanup limits must be non-negative safe integers");
    }
  }
  return limits;
}
