import { closeSync } from "node:fs";
import { openInitializedChatContextFd } from "../chat-context.ts";
import {
  forEachDirectoryNameAt,
  listDirectoryNamesAt,
  openEnumeratedDirectoryChildFd,
  openExistingDirectoryPathAt,
  unlinkEnumeratedChildAt,
} from "../directory-fd.ts";
import { isProviderStateScratchPath } from "./provider-state-paths.ts";

/**
 * Login state a provider CLI can persist in its own config directory, relative
 * to a chat's context root (`resolveProviderStatePaths`).
 *
 * Studio hands every CLI its credential through the environment or a per-turn
 * auth home, but a CLI may still write its own login store beside the chat's
 * transcripts (`$CLAUDE_CONFIG_DIR/.credentials.json`, a Codex or OpenCode
 * `auth.json`, Cursor's `auth.json` / `cli-config.json`). That store can hold
 * derived tokens the transcript scrub cannot recognise, and the chat's next turn
 * may be run by another editor of the project. So no turn may inherit one: the
 * chat-context bridge never carries these paths in either direction, and every
 * turn removes the copies left on the host and in the sandbox before its
 * provider starts.
 *
 * `*` matches any run of characters, `/` included, exactly as `find -path`
 * does, so the in-sandbox `find` and the host predicate select the same set.
 * A store path that is a directory takes everything below it along.
 */
export const PROVIDER_CREDENTIAL_STORE_PATTERNS: readonly string[] = [
  ".claude/.credentials.json",
  ".codex/auth.json",
  ".codex/.credentials.json",
  ".cursor/auth.json",
  ".cursor/cli-config.json",
  ".cursor/*/auth.json",
  ".cursor/*/cli-config.json",
  ".opencode/xdg/data/opencode/auth.json",
  ".opencode/xdg/data/opencode/mcp-auth.json",
];

const SAFE_PATTERN = /^\.[a-z]+(?:\/[A-Za-z0-9._*-]+)+$/;
for (const pattern of PROVIDER_CREDENTIAL_STORE_PATTERNS) {
  // Patterns are embedded in single-quoted shell words; keep them inert.
  if (!SAFE_PATTERN.test(pattern)) throw new Error(`unsafe provider credential store pattern: ${pattern}`);
}

/** Top-level provider directories that can hold a credential store. */
const PROVIDER_CREDENTIAL_STORE_ROOTS: readonly string[] = [
  ...new Set(PROVIDER_CREDENTIAL_STORE_PATTERNS.map((pattern) => pattern.split("/")[0] as string)),
];

/**
 * Every fixed folder on the way to a store, shallowest first (`.opencode`,
 * then `.opencode/xdg`, ...). The provider writes its store through these
 * names, so one planted as a link (`.claude -> notes`) would send the next
 * login store to a path no pattern names. Both cleanups remove anything at
 * these names that is not a real folder; the provider recreates the folder.
 */
export const PROVIDER_CREDENTIAL_STORE_DIRECTORIES: readonly string[] = [
  ...new Set(
    PROVIDER_CREDENTIAL_STORE_PATTERNS.flatMap((pattern) => {
      const segments = pattern.split("/").slice(0, -1);
      const wildcard = segments.findIndex((segment) => segment.includes("*"));
      const fixed = wildcard < 0 ? segments : segments.slice(0, wildcard);
      return fixed.map((_, index) => fixed.slice(0, index + 1).join("/"));
    }),
  ),
].sort((left, right) => left.split("/").length - right.split("/").length || left.localeCompare(right));

// `find`'s `*` matches any byte, a newline included; so does `[\s\S]`, where `.` would not.
const PROVIDER_CREDENTIAL_STORE_MATCHER = new RegExp(
  `^(?:${PROVIDER_CREDENTIAL_STORE_PATTERNS.map((pattern) =>
    pattern
      .split("*")
      .map((part) => part.replace(/[.\\+?^${}()|[\]]/g, "\\$&"))
      .join("[\\s\\S]*"),
  ).join("|")})(?:/[\\s\\S]*)?$`,
);

/** True when a chat-context-relative path is, or lies below, a provider credential store. */
export function isProviderCredentialStorePath(path: string): boolean {
  return PROVIDER_CREDENTIAL_STORE_MATCHER.test(path);
}

/** The provider folder names as one `find -path` primary, and the depth of the deepest. */
const PROVIDER_CREDENTIAL_STORE_DIRECTORY_PRIMARY = `\\( ${PROVIDER_CREDENTIAL_STORE_DIRECTORIES.map(
  (directory) => `-path './${directory}'`,
).join(" -o ")} \\)`;
const PROVIDER_CREDENTIAL_STORE_DIRECTORY_DEPTH = Math.max(
  ...PROVIDER_CREDENTIAL_STORE_DIRECTORIES.map((directory) => directory.split("/").length),
);

/**
 * The same set as a `find` primary over paths printed relative to `.`:
 * `\( -path './p' -o -path './p/*' ... \)`.
 */
export const PROVIDER_CREDENTIAL_STORE_FIND_PRIMARY = `\\( ${PROVIDER_CREDENTIAL_STORE_PATTERNS.flatMap((pattern) => [
  `-path './${pattern}'`,
  `-path './${pattern}/*'`,
]).join(" -o ")} \\)`;

/**
 * Removes every credential store below a sandbox chat context root (`$1`).
 *
 * Anything at a provider folder's name that is not a real folder goes first.
 * Every removal is one `find -P` walk from the root: it never follows a link,
 * descends through the folders it holds open, and `-delete` unlinks inside the
 * folder it holds, so a path swapped for a link mid-walk (a leftover tenant
 * process) cannot redirect a removal outside the root; no step re-resolves a
 * path through a folder name. Exits 0 when nothing remains. The root itself is
 * the server-derived path the whole bridge writes to (the agent's policy grants
 * it, not its parent), so it is trusted here exactly as there.
 */
export const REMOVE_SANDBOX_PROVIDER_CREDENTIAL_STORES_SCRIPT = `set -u
[ -d "$1" ] || exit 0
cd -- "$1" || exit 3
find -P . -mindepth 1 -maxdepth ${PROVIDER_CREDENTIAL_STORE_DIRECTORY_DEPTH} ${PROVIDER_CREDENTIAL_STORE_DIRECTORY_PRIMARY} ! -type d -delete || exit 1
left="$(find -P . -mindepth 1 -maxdepth ${PROVIDER_CREDENTIAL_STORE_DIRECTORY_DEPTH} ${PROVIDER_CREDENTIAL_STORE_DIRECTORY_PRIMARY} ! -type d -print -quit)" || exit 1
[ -z "$left" ] || exit 1
set --
for root in ${PROVIDER_CREDENTIAL_STORE_ROOTS.map((root) => `'${root}'`).join(" ")}; do
  if [ -d "$root" ] && [ ! -L "$root" ]; then set -- "$@" "./$root"; fi
done
[ "$#" -gt 0 ] || exit 0
find -P "$@" ! -type d ${PROVIDER_CREDENTIAL_STORE_FIND_PRIMARY} -delete || exit 1
left="$(find -P "$@" ! -type d ${PROVIDER_CREDENTIAL_STORE_FIND_PRIMARY} -print -quit)" || exit 1
[ -z "$left" ] || exit 1`;

/** Same ceiling as one bridge enumeration: a runaway provider tree fails closed. */
const MAX_HOST_CREDENTIAL_STORE_SCANNED_ENTRIES = 200_000;

export class ProviderCredentialStoreCleanupError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ProviderCredentialStoreCleanupError";
  }
}

/**
 * Removes every credential store below a retained host chat context root.
 * Descriptor-relative throughout: a provider directory or any folder below it
 * that is a symlink is never entered, and a matching entry is unlinked as a
 * name (a planted link is removed, its target untouched). Provider scratch is
 * not walked; the bridge never carries it. Returns the removed paths.
 */
export function removeHostProviderCredentialStores(contextRootFd: number): string[] {
  const removed = removeMisplacedProviderDirectories(contextRootFd);
  let scanned = 0;
  const walk = (directoryFd: number, directoryPath: string): void => {
    const names: string[] = [];
    forEachDirectoryNameAt(directoryFd, (name) => {
      scanned++;
      if (scanned > MAX_HOST_CREDENTIAL_STORE_SCANNED_ENTRIES) {
        throw new ProviderCredentialStoreCleanupError("provider state is too large to check for credential stores");
      }
      names.push(name);
    });
    for (const name of names) {
      const path = `${directoryPath}/${name}`;
      if (isProviderStateScratchPath(path)) continue;
      const childFd = openEnumeratedDirectoryChildFd(directoryFd, name);
      if (childFd !== null) {
        try {
          walk(childFd, path);
        } finally {
          closeSync(childFd);
        }
        continue;
      }
      if (!isProviderCredentialStorePath(path)) continue;
      unlinkEnumeratedChildAt(directoryFd, name);
      removed.push(path);
    }
  };
  const presentRoots = new Set<string>();
  forEachDirectoryNameAt(contextRootFd, (name) => {
    if (PROVIDER_CREDENTIAL_STORE_ROOTS.includes(name)) presentRoots.add(name);
  });
  for (const root of PROVIDER_CREDENTIAL_STORE_ROOTS) {
    if (!presentRoots.has(root)) continue;
    // A provider directory planted as a link is never entered; the bridge never walks it either.
    const rootFd = openEnumeratedDirectoryChildFd(contextRootFd, root);
    if (rootFd === null) continue;
    try {
      walk(rootFd, root);
    } finally {
      closeSync(rootFd);
    }
  }
  return removed;
}

/** Anything at a provider folder's name that is not a real folder (a planted link, a file) is unlinked. */
function removeMisplacedProviderDirectories(contextRootFd: number): string[] {
  const removed: string[] = [];
  for (const directory of PROVIDER_CREDENTIAL_STORE_DIRECTORIES) {
    const slash = directory.lastIndexOf("/");
    const name = directory.slice(slash + 1);
    // Shallowest first, so a parent here is a real folder or already gone.
    const parentFd = openExistingDirectoryPathAt(contextRootFd, slash < 0 ? null : directory.slice(0, slash));
    if (parentFd === null) continue;
    try {
      if (!listDirectoryNamesAt(parentFd).includes(name)) continue;
      const childFd = openEnumeratedDirectoryChildFd(parentFd, name);
      if (childFd !== null) {
        closeSync(childFd);
        continue;
      }
      unlinkEnumeratedChildAt(parentFd, name);
      removed.push(directory);
    } finally {
      closeSync(parentFd);
    }
  }
  return removed;
}

/**
 * A host-lane provider runs in the chat's own context directory, so no sync
 * stands between one turn's login store and the next turn: remove it first.
 */
export async function removeChatContextProviderCredentialStores(
  cwdPath: string,
  chatContextRoot: string,
): Promise<string[]> {
  const contextFd = await openInitializedChatContextFd(cwdPath, chatContextRoot);
  try {
    return removeHostProviderCredentialStores(contextFd);
  } finally {
    closeSync(contextFd);
  }
}
