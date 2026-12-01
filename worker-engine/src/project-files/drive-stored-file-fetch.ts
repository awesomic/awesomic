/**
 * Streams one stored file onto the project Drive (L3 item 6). The VM pulls it
 * from the read-only broker action with one command into a temp file beside the
 * target, then the lease renames it into place without following links. Nothing
 * is piped through the worker: the VM command gets no stdin (the Vercel runtime
 * cannot stream it), and the bytes never pass through worker memory.
 *
 * The short-lived token reaches the VM in the command's environment and is
 * written to a 0600 `mktemp` header file in the app principal's private temp
 * directory (never on the Drive), read by `curl -H @file` and removed on exit,
 * so it stays out of argv, process listings, command logs and the project. It
 * grants only this one stored object of this project for five minutes.
 */

import { randomUUID } from "node:crypto";
import { PROJECT_FILES_PROXY_PREFIX } from "@/project-files/agent-project-file-sync-contract.ts";
import type { ProjectDriveLease } from "@/sandbox/project-drive-access.ts";
import {
  issueProjectFileStreamToken,
  PROJECT_FILE_STREAM_ACTION,
  PROJECT_FILE_STREAM_TOKEN_TTL_MS,
} from "@/sandbox/proxy/project-file-stream.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("drive-stored-file-fetch");

export interface DriveStoredFile {
  /** An existing Files row of this project; the broker refuses any other. */
  fileId: string;
  storageKey: string;
  sizeBytes: number;
}

/** Every stream gets at least this long, however small the file. */
const STREAM_FETCH_BASE_MS = 5 * 60 * 1000;
/** The slowest link a stream is given time for, on top of the base. */
const STREAM_MIN_BYTES_PER_SECOND = 512 * 1024;
/** No single stream runs longer, so a stream temp past the stale age below is always dead. */
const STREAM_FETCH_MAX_MS = 80 * 60 * 1000;

/**
 * The time one stored file may take to stream, proportional to its size: a
 * 500 MB upload is never held to a small file's budget (uploads go up to 2 GiB
 * by default, `projects-config.ts`).
 */
export function streamFetchTimeoutMs(sizeBytes: number): number {
  const transferMs = (Math.max(0, sizeBytes) / STREAM_MIN_BYTES_PER_SECOND) * 1000;
  return Math.min(STREAM_FETCH_MAX_MS, Math.ceil(STREAM_FETCH_BASE_MS + transferMs));
}

/**
 * A stream temp older than this belongs to no live stream: curl itself stops
 * at `STREAM_FETCH_MAX_MS`, even when the worker that started it died.
 */
export const STALE_STREAM_TEMP_MINUTES = 90;
/** Every stream temp is named this way (never after the file), so the sweep and the mirror can tell it apart. */
export const STREAM_TEMP_NAME_PATTERN = ".somic-stream-*.part";
/** Env name the fetch script reads the token from. */
export const STREAM_TOKEN_ENV = "SOMIC_STREAM_TOKEN";
/**
 * The script prints a line this often while curl runs. The worker waits for
 * the command on one HTTP response that carries only the command's output, and
 * Bun drops a response that stays silent for 5 minutes
 * (`BUN_CONFIG_HTTP_IDLE_TIMEOUT`) with "TimeoutError: The operation timed
 * out". A silent curl of a big upload failed there, whatever its `--max-time`.
 */
export const STREAM_HEARTBEAT_SECONDS = 2;

/**
 * The longest one attempt may take to reach the broker (DNS, TCP and TLS). The
 * leg VM -> Cloudflare edge -> worker is outside Studio, and it sometimes fails
 * before any request is sent: a TLS handshake that breaks (curl 35) or never
 * finishes, which curl's own 300-second default connect limit turned into a
 * 5-minute hang and a failed turn (curl 28).
 */
export const STREAM_CONNECT_TIMEOUT_SECONDS = 15;
/**
 * An attempt that moves no byte for about this long is given up (curl 28) and
 * retried: `--speed-limit 1 --speed-time`, judged over curl's last few seconds.
 * The connect limit ends at TLS, so a stream that froze mid-body used to wait
 * out its whole size budget, past the token's five minutes, and no retry could
 * follow. It also bounds the wait for the broker's first byte, which the broker
 * sends once its token check and storage open are done.
 */
export const STREAM_STALL_SECONDS = 15;
/** Attempts per stream, all inside its one size-based budget. */
export const STREAM_FETCH_ATTEMPTS = 4;
/**
 * A retry starts only this long after the script starts: the broker checks the
 * token when a request arrives, so one sent after the token's five minutes
 * would only be refused (curl 22). The margin covers the retry's own connect
 * limit and up to 15 s between minting the token and the script's start; a
 * slower launch can still meet a refusal, which is final and named as one.
 */
const STREAM_RETRY_WINDOW_SECONDS = PROJECT_FILE_STREAM_TOKEN_TTL_MS / 1000 - 2 * STREAM_CONNECT_TIMEOUT_SECONDS;
/**
 * Lines the script prints on stderr for each retried and for the final failed
 * attempt. The final one is stderr's last line, so the `StoredFileStreamError`
 * of a failed stream names the stage, the curl exit and the attempt count.
 */
const STREAM_RETRY_MARK = "somic-stream-retry";
const STREAM_FAILED_MARK = "somic-stream-failed";
const STREAM_RETRY_LINE = new RegExp(`^${STREAM_RETRY_MARK} attempt=(\\d+) exit=(\\d+) stage=(connect|transfer)$`);

/**
 * `$1` output path, `$2` broker URL, `$3` request body, `$4` the whole stream's
 * time limit in seconds, `$5` how long after the start a retry may begin. The header file never leaves `$TMPDIR`. The `umask 077`
 * that guards it also made the streamed file 0600; it ends group-writable (0664)
 * so every chat can edit it. The heartbeat's `sleep` never holds the output open.
 *
 * Each attempt gets a short connect limit and whatever is left of `$4`, so
 * retries never stretch the budget; `--max-time 0` would mean no limit, so
 * an attempt never gets less than a second. Only a network failure is retried (6, 7,
 * 18, 28, 35, 52, 56, 92; 18 is a body cut short of its length, 92 an HTTP/2
 * stream reset, 28 also a transfer stalled past `STREAM_STALL_SECONDS`): the
 * request is an idempotent read of stored bytes into a temp that is renamed only
 * on success, and curl's `-o` truncates it, so a retry restarts cleanly. An HTTP
 * refusal (22) is final. `time_pretransfer` is zero until DNS, TCP and TLS are
 * done, so it names the stage that failed.
 */
const FETCH_SCRIPT = `set -eu
umask 077
h=$(mktemp)
(while sleep ${STREAM_HEARTBEAT_SECONDS} >/dev/null 2>&1; do echo .; done) &
beat=$!
trap 'kill "$beat" 2>/dev/null || true; rm -f "$h"' EXIT
printf 'Authorization: Bearer %s\\n' "$${STREAM_TOKEN_ENV}" > "$h"
start=$(date +%s)
deadline=$((start + $4))
attempt=1
while :; do
  left=$((deadline - $(date +%s)))
  test "$left" -ge 1 || left=1
  code=0
  pre=$(curl -fsS --connect-timeout ${STREAM_CONNECT_TIMEOUT_SECONDS} --speed-limit 1 --speed-time ${STREAM_STALL_SECONDS} --max-time "$left" -w '%{time_pretransfer}' -X POST -H "@$h" -H 'Content-Type: application/json' --data-binary "$3" -o "$1" "$2") || code=$?
  test "$code" = 0 && break
  case "$pre" in *[1-9]*) stage=transfer ;; *) stage=connect ;; esac
  left=$((deadline - $(date +%s)))
  case "$code" in 6|7|18|28|35|52|56|92) retry=1 ;; *) retry=0 ;; esac
  if test "$retry" = 1 && test "$attempt" -lt ${STREAM_FETCH_ATTEMPTS} && test "$left" -gt $((attempt + 1)) && test $(($(date +%s) + attempt - start)) -lt "$5"; then
    echo "${STREAM_RETRY_MARK} attempt=$attempt exit=$code stage=$stage" >&2
    sleep "$attempt"
    attempt=$((attempt + 1))
    continue
  fi
  echo "${STREAM_FAILED_MARK} attempt=$attempt exit=$code stage=$stage" >&2
  exit "$code"
done
chmod 0664 "$1"`;

/**
 * `$1` the project root. Removes only regular stream temps past the stale age;
 * `find` never follows a link, `-xdev` stays on the Drive, and `-execdir`
 * removes each by name from inside its own directory (`-delete` would imply
 * `-depth`, which makes `-prune` do nothing). A file or folder a running turn
 * removes mid-walk is not an error (`-ignore_readdir_race`). The Drive is a
 * filesystem of its own whose `lost+found/` is root's 0700 directory: the app
 * principal cannot read it, so a walk into it failed every sweep with exit 1.
 * Nothing of ours is ever in it, so the walk skips it.
 */
const SWEEP_SCRIPT = `exec find "$1" -xdev -ignore_readdir_race -path "$1/lost+found" -prune -o -type f -name '${STREAM_TEMP_NAME_PATTERN}' -mmin +${STALE_STREAM_TEMP_MINUTES} -execdir rm -f -- {} +`;

/**
 * Remove the stream temps a dead worker left on the Drive (its in-VM curl
 * outlives it). Run at each turn attach, in the background; a failure only
 * leaves the temp for the next attach, and the mirror never shows it.
 */
export async function removeStaleStreamTemps(lease: ProjectDriveLease): Promise<void> {
  const result = await lease.runAsApp({
    cmd: "sh",
    args: ["-c", SWEEP_SCRIPT, "somic-stream-sweep", lease.driveRoot],
    timeoutMs: 120_000,
  });
  if (result.exitCode !== 0) {
    // find names the path it could not walk; the bare exit code hid it.
    const detail = result.stderr.trim().split("\n").slice(0, 3).join("; ").slice(0, 500);
    throw new Error(`stream temp sweep failed (exit ${result.exitCode})${detail ? `: ${detail}` : ""}`);
  }
}

/**
 * A fresh hidden temp beside `path`, named like every stream temp so the sweep
 * and the mirror tell it apart. Never derived from the file's name: a long name
 * plus a suffix overflows the 255-byte name limit.
 */
export function driveStreamTempPath(path: string): string {
  return tempBeside(path, STREAM_TEMP_NAME_PATTERN);
}

/**
 * How a Drive write is named before its atomic rename (the in-VM write op
 * uses the same prefix). The mirror skips it like a stream temp, but nothing
 * sweeps it: a conditional save swaps from one, so it may hold the only copy
 * of a page another chat wrote, and it stays until moved beside the page.
 */
export const WRITE_TEMP_NAME_PATTERN = ".somic-write-*";

/** A fresh write temp beside `path`, never derived from the file's name (see `driveStreamTempPath`). */
export function driveWriteTempPath(path: string): string {
  return tempBeside(path, WRITE_TEMP_NAME_PATTERN);
}

function tempBeside(path: string, pattern: string): string {
  const slash = path.lastIndexOf("/");
  const parent = slash < 0 ? "" : path.slice(0, slash);
  return `${parent ? `${parent}/` : ""}${pattern.replace("*", randomUUID())}`;
}

/**
 * The in-VM fetch script exited non-zero, so the bytes did not reach the Drive.
 * In production that is almost always the VM -> broker network (curl 28
 * timeout, 56 connection reset, 35 TLS connect), but any exit lands here: 22 a
 * broker refusal, 23 a Drive write error, 1 the script's own `mktemp`/`chmod`.
 * The worker still reaches the VM. A caller that can leave the file owed to the
 * Drive (`recordBootstrapSkippedRows`) does so instead of failing its whole job;
 * `stderr` (curl's own one-line reason, never the token) tells a systemic
 * outage from flakiness in the logs.
 */
export class StoredFileStreamError extends Error {
  constructor(
    readonly exitCode: number,
    readonly stderr = "",
  ) {
    super(`stored file stream failed (exit ${exitCode})`);
    this.name = "StoredFileStreamError";
  }
}

export async function fetchStoredFileIntoDrive(
  lease: ProjectDriveLease,
  input: DriveStoredFile & { path: string; exclusive?: boolean; signal?: AbortSignal },
  proxyOrigin: string,
): Promise<"written" | "exists"> {
  const temp = await streamStoredFileToDriveTemp(lease, input, proxyOrigin);
  try {
    const renamed = await lease.rename(temp, input.path, { noReplace: input.exclusive === true });
    if (renamed === "absent") throw new Error("stored file stream wrote nothing");
    return renamed === "exists" ? "exists" : "written";
  } finally {
    await lease.remove(temp).catch(() => undefined);
  }
}

/**
 * Stream the stored bytes into a hidden temp file beside `input.path` and
 * return its path; nothing is visible at `input.path` yet. The caller renames
 * it into place (or removes it). A failed stream leaves no temp behind.
 */
export async function streamStoredFileToDriveTemp(
  lease: ProjectDriveLease,
  input: DriveStoredFile & { path: string; signal?: AbortSignal },
  proxyOrigin: string,
): Promise<string> {
  // Loud, not a curl error against a relative URL: the VM cannot reach the broker.
  if (!proxyOrigin) throw new Error("the sandbox broker's public origin is not configured; stored files cannot stream");
  const temp = driveStreamTempPath(input.path);
  const slash = temp.lastIndexOf("/");
  if (slash > 0) await lease.makeDirectory(temp.slice(0, slash));
  const token = issueProjectFileStreamToken({
    projectId: lease.projectId,
    fileId: input.fileId,
    storageKey: input.storageKey,
    sizeBytes: input.sizeBytes,
  });
  const budgetMs = streamFetchTimeoutMs(input.sizeBytes);
  try {
    const result = await lease.runAsApp({
      cmd: "sh",
      args: [
        "-c",
        FETCH_SCRIPT,
        "somic-stream-fetch",
        temp,
        `${proxyOrigin}${PROJECT_FILES_PROXY_PREFIX}`,
        JSON.stringify({ action: PROJECT_FILE_STREAM_ACTION }),
        String(Math.ceil(budgetMs / 1000)),
        String(STREAM_RETRY_WINDOW_SECONDS),
      ],
      env: { [STREAM_TOKEN_ENV]: token, TMPDIR: lease.tempRoot },
      // Past curl's own limit, so curl's clean failure comes first; the caller's signal stops it sooner.
      timeoutMs: budgetMs + 30_000,
      ...(input.signal ? { signal: AbortSignal.any([input.signal, AbortSignal.timeout(budgetMs + 30_000)]) } : {}),
    });
    for (const retry of readStreamRetries(result.stderr)) {
      log.warn("stored file stream retried after a network failure", {
        project_id: lease.projectId,
        file_id: input.fileId,
        attempt: retry.attempt,
        curl_exit: retry.exit,
        stage: retry.stage,
      });
    }
    if (result.exitCode !== 0) throw new StoredFileStreamError(result.exitCode, result.stderr.trim().slice(-300));
    return temp;
  } catch (error) {
    await lease.remove(temp).catch(() => undefined);
    throw error;
  }
}

export interface StreamAttempt {
  attempt: number;
  exit: number;
  /** `connect`: DNS, TCP or TLS never finished, so no request reached the broker. */
  stage: "connect" | "transfer";
}

/** The attempts the fetch script retried, as it reported them on stderr. */
export function readStreamRetries(stderr: string): StreamAttempt[] {
  const retries: StreamAttempt[] = [];
  for (const line of stderr.split("\n")) {
    const mark = STREAM_RETRY_LINE.exec(line);
    if (mark)
      retries.push({ attempt: Number(mark[1]), exit: Number(mark[2]), stage: mark[3] as StreamAttempt["stage"] });
  }
  return retries;
}
