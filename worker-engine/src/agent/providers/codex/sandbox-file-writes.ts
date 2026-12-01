import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import { createLogger } from "@/shared/logger.ts";
import type { SandboxHandle } from "../../../sandbox/backend.ts";
import type { NormalizedEvent } from "../normalized-event.ts";

const log = createLogger("codex-sandbox-file-writes");

const SANDBOX_FILE_STAT_TIMEOUT_MS = 10_000;

// One read-only stat per path, run as the chat's own principal over the paths
// Codex reported. os.stat follows a link the way the host mapper's statSync does;
// a path that is absent or not a regular file is null.
const SANDBOX_FILE_STAT_SCRIPT = `
import json, os, stat, sys
sizes = {}
for rel in sys.argv[1:]:
    try:
        st = os.stat(rel)
        sizes[rel] = st.st_size if stat.S_ISREG(st.st_mode) else None
    except OSError:
        sizes[rel] = None
print(json.dumps(sizes))
`;

/** Size of each regular file, null when it is absent or not a regular file. */
type SandboxFileSizes = ReadonlyMap<string, number | null>;

/**
 * Settle Codex's add and update claims against the files in the sandbox: an
 * existing file gets its real size, a missing one gets no card (the host
 * mapper's rule). A delete is Codex's own report of that moment and stays as it
 * is — one stat at the end of a batch cannot tell "deleted, then re-added" from
 * "never deleted". Other events pass through untouched.
 */
function applySandboxFileSizes(events: readonly NormalizedEvent[], sizes: SandboxFileSizes): NormalizedEvent[] {
  return events.flatMap((event): NormalizedEvent[] => {
    if (event.type !== "file_write" || event.deletedAt) return [event];
    const size = sizes.get(event.path);
    if (size === undefined) return [event];
    return size === null ? [] : [{ ...event, size }];
  });
}

export async function resolveSandboxFileWrites(
  events: NormalizedEvent[],
  input: { sandbox: Pick<SandboxHandle, "runCommand">; cwd: string; filesystemPolicy: AgentFilesystemPolicy },
): Promise<NormalizedEvent[]> {
  const paths = [
    ...new Set(events.flatMap((event) => (event.type === "file_write" && !event.deletedAt ? [event.path] : []))),
  ];
  if (paths.length === 0) return events;
  try {
    const result = await input.sandbox.runCommand(
      "/usr/bin/python3",
      ["-I", "-c", SANDBOX_FILE_STAT_SCRIPT, ...paths],
      {
        cwd: input.cwd,
        filesystemPolicy: input.filesystemPolicy,
        timeoutMs: SANDBOX_FILE_STAT_TIMEOUT_MS,
      },
    );
    if (result.exitCode !== 0) throw new Error(`stat exited ${result.exitCode}`);
    return applySandboxFileSizes(events, parseSandboxFileSizes(result.stdout, paths));
  } catch (error) {
    // A file card is a transcript decoration; the turn and its files never depend
    // on it. Keep Codex's own claim rather than lose the card.
    log.warn("codex sandbox file stat failed", { paths: paths.length, error: String(error) });
    return events;
  }
}

function parseSandboxFileSizes(stdout: string, paths: readonly string[]): SandboxFileSizes {
  const parsed = JSON.parse(stdout) as unknown;
  if (!parsed || typeof parsed !== "object") throw new Error("stat output is not an object");
  const record = parsed as Record<string, unknown>;
  const sizes = new Map<string, number | null>();
  for (const path of paths) {
    const value = record[path];
    if (value === null) sizes.set(path, null);
    else if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) sizes.set(path, value);
  }
  return sizes;
}
