/**
 * The caps a workspace-bridge transfer is measured against.
 *
 * They sit in their own leaf module because two modules need the same numbers
 * for different reasons: the bridge enforces them while it walks and writes,
 * and `bridge-diagnosis.ts` records the ones that were in force when a transfer
 * stopped. Keeping them here lets the diagnosis taxonomy state a limit without
 * importing the bridge, so the taxonomy stays loadable on its own.
 *
 * This module imports nothing. A cap is a literal, never derived from runtime
 * state, so the value a diagnosis reports is the value that was enforced. The
 * one function here is a pure check over these literals.
 */

/** Per-file ceiling — files larger than this are skipped in both directions. */
export const MAX_BRIDGE_FILE_BYTES = 512 * 1024 * 1024;
/** Total bytes transferred per content page/stage before the rest is staged or skipped. */
export const MAX_BRIDGE_TOTAL_BYTES = 1024 * 1024 * 1024;
/** Max files transferred per content page/stage (runaway guard). */
export const MAX_BRIDGE_FILES = 100_000;
/** Max project directories enumerated or created per bridge operation. */
export const MAX_BRIDGE_DIRECTORIES = 5000;
/** Max entries examined while building a bridge manifest before the walk stops. */
export const MAX_BRIDGE_SCANNED_ENTRIES = 200_000;
/**
 * Linux PATH_MAX: the most bytes, terminating NUL included, that a path-taking
 * syscall (open, mkdir, stat) accepts. Every hop of a bridged file names it by
 * such a path — the sandbox write's tar extract and `mkdir -p` under the
 * absolute sandbox root, the pull scanner's hash of `./<path>` — so this, not
 * how many folders deep a file sits, is what the filesystem actually limits.
 */
export const LINUX_PATH_MAX_BYTES = 4096;
/** Linux NAME_MAX: the most bytes one path segment may hold on ext4, overlayfs and tmpfs. */
export const LINUX_NAME_MAX_BYTES = 255;
/**
 * Bytes reserved for the absolute root a bridged path is joined under. Real
 * roots are about 70 bytes (`/vercel/sandbox/artifacts/projects/<uuid>`);
 * the bridge refuses a longer root, so the reserve is enforced, not assumed.
 */
export const MAX_BRIDGE_ROOT_PATH_BYTES = 512;
/**
 * Longest root-relative path the bridge carries: `<root>/<path>` plus its NUL
 * still fits PATH_MAX. Folder depth itself is unlimited; a path past this is
 * excluded from the transfer as `BRIDGE_PATH_TOO_LONG_SKIP_REASON`, the way an
 * ignored path is, so it never fails a restore and never authorizes a deletion.
 */
export const MAX_BRIDGE_PATH_BYTES = LINUX_PATH_MAX_BYTES - 1 - MAX_BRIDGE_ROOT_PATH_BYTES - 1;
/** Skip-histogram reason for a path the filesystem cannot hold under a bridge root. */
export const BRIDGE_PATH_TOO_LONG_SKIP_REASON = "path_too_long";

/** Whether a root-relative posix path fits PATH_MAX under a bridge root and NAME_MAX per segment. */
export function fitsBridgePathLimits(path: string): boolean {
  if (Buffer.byteLength(path) > MAX_BRIDGE_PATH_BYTES) return false;
  return path.split("/").every((segment) => Buffer.byteLength(segment) <= LINUX_NAME_MAX_BYTES);
}
/** Maximum serialized baseline/receipt bytes admitted at the workspace boundary. */
export const WORKSPACE_PULL_BASELINE_MAX_BYTES = 64 * 1024 * 1024;
/**
 * Maximum bounded content-selection rounds for one sandbox pull.
 *
 * A structurally valid file is at most 512 MiB, so a full 1 GiB page always
 * packs at least two non-empty files. Add one for the possibly context-reserved
 * first page. Runtime convergence uses the exact immutable plan's tighter page
 * count; this is only the absolute structural parser ceiling.
 */
export const MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS =
  Math.ceil(MAX_BRIDGE_SCANNED_ENTRIES / Math.floor(MAX_BRIDGE_TOTAL_BYTES / MAX_BRIDGE_FILE_BYTES)) + 1;
/**
 * Ceiling on one *push*-direction enumeration pass before the walk is
 * abandoned. Measured 2026-08-18: the exact script completed 150k real empty
 * files in 16.422s in a fresh two-vCPU Vercel sandbox, so the linear projection
 * to the 200k ceiling is 21.896s. A push enumerates once, without a delta
 * baseline to hash against, so that projection still describes it and the value
 * stays where the measurement put it.
 */
export const PUSH_ENUMERATION_TIMEOUT_MS = 120_000;
/**
 * Ceiling on one *pull*-direction enumeration pass. Raised from the push value
 * on 2026-08-19 under plan decision #8 (measured limit change), and split from
 * it so the raise covers only the direction it was measured on.
 *
 * The single-pass projection above assumes an idle sandbox. A pull now creates
 * one immutable enumeration/hash plan; later convergence pages stream from
 * that plan without another tree walk or baseline hash pass. On the S1 notice
 * fixture (~48k entries over ~327MB) one run
 * recorded `enumerate_failed: 1` with `files_pulled: 0` on a loaded host, while
 * another run completed the same dispatch and pulled 40,000 — the same code
 * and fixture landing on both sides of the 120s edge purely on load. 300s keeps
 * the walk bounded while covering the measured spread.
 */
export const PULL_ENUMERATION_TIMEOUT_MS = 300_000;

/**
 * Whole-pull wall-clock envelope, measured by a monotonic caller clock.
 * Eight per-page timeout windows cover the existing S1 envelope. An end-of-turn
 * pull runs under the turn's timeout heartbeat; a settlement recovery extends
 * the VM's provider time to this deadline first
 * (`PROJECT_VM_SETTLEMENT_TIMEOUT_TARGET_MS`), so the shorter idle window never
 * cuts a pull.
 */
export const MAX_WORKSPACE_PULL_DEADLINE_MS = PULL_ENUMERATION_TIMEOUT_MS * 8;
