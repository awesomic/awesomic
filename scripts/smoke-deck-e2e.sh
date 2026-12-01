#!/usr/bin/env bash
# CREDIT-SPENDING MANUAL SMOKE TEST.
#
# This script creates a real local Awesomic Studio task and spends provider
# credits to generate a five-slide deck. Run it only on an intentionally
# configured local Docker stack.
#
# This local Docker flow does NOT exercise PR-1's Vercel-only detached sandbox
# log-stream path. It validates task/session completion and the deck artifact
# contract exercised by PR-3 and PR-7.
#
# Usage:
#   DECK_SMOKE_CONFIRM=1 ./scripts/smoke-deck-e2e.sh
#
# Optional:
#   DECK_SMOKE_BASE_URL=http://localhost:3103
#   DECK_SMOKE_PROVIDER=claude
#   DECK_SMOKE_TIMEOUT_SECONDS=1800
#   DECK_SMOKE_POLL_SECONDS=15
#   DECK_SMOKE_CLEANUP=1   # API-delete the successful smoke task
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEFAULT_WORKER_PORT=3103
DEFAULT_TIMEOUT_SECONDS=1800
DEFAULT_POLL_SECONDS=15
COMPLETION_GRACE_SECONDS=30
DEFAULT_LOCAL_BEARER_TOKEN="seed_session_admin"
DEFAULT_VITE_PORT=5173
DEFAULT_LOCAL_HOST="localhost"
LOCAL_HOST_ALLOWLIST="localhost,127.0.0.1"
CANONICAL_SLIDE_PATTERN='^slides/slide-[0-9]{2}/index\.html$'
EXPECTED_CANONICAL_SLIDES="slides/slide-01/index.html,slides/slide-02/index.html,slides/slide-03/index.html,slides/slide-04/index.html,slides/slide-05/index.html"

require_command() {
  local command_name="$1"
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "Required command is missing: ${command_name}" >&2
    exit 1
  fi
}

read_env_value() {
  local env_file="$1"
  local key="$2"

  if [ -f "$env_file" ]; then
    awk -F= -v key="$key" '
      $0 ~ "^[[:space:]]*" key "[[:space:]]*=" {
        value=$0
        sub(/^[^=]*=/, "", value)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
        gsub(/^"|"$/, "", value)
        print value
        exit
      }
    ' "$env_file"
  fi
}

read_worker_port() {
  local configured_port=""
  configured_port="$(read_env_value "${ROOT_DIR}/.env" "WORKER_PORT")"
  printf "%s" "${configured_port:-$DEFAULT_WORKER_PORT}"
}

validate_positive_int() {
  local name="$1"
  local value="$2"
  local maximum="$3"

  if ! [[ "$value" =~ ^[0-9]+$ ]] || [ "$value" -lt 1 ] || [ "$value" -gt "$maximum" ]; then
    echo "${name} must be an integer between 1 and ${maximum}." >&2
    exit 1
  fi
}

json_required_string() {
  local payload="$1"
  local field="$2"

  printf "%s" "$payload" | bun -e '
    const payload = JSON.parse(await Bun.stdin.text());
    const value = payload?.[process.argv[1]];
    if (typeof value !== "string" || value.trim().length === 0) {
      console.error(`Response field ${process.argv[1]} must be a non-empty string.`);
      process.exit(1);
    }
    process.stdout.write(value);
  ' "$field"
}

json_nullable_string() {
  local payload="$1"
  local field="$2"

  printf "%s" "$payload" | bun -e '
    const payload = JSON.parse(await Bun.stdin.text());
    const value = payload?.[process.argv[1]];
    if (value === null || value === undefined) process.exit(0);
    if (typeof value !== "string") {
      console.error(`Response field ${process.argv[1]} must be a string or null.`);
      process.exit(1);
    }
    process.stdout.write(value);
  ' "$field"
}

require_command curl
require_command bun

WORKER_PORT="${WORKER_PORT:-$(read_worker_port)}"
RAW_BASE_URL="${DECK_SMOKE_BASE_URL:-http://localhost:${WORKER_PORT}}"
CONFIGURED_VITE_PORT="$(read_env_value "${ROOT_DIR}/ui/.env" "VITE_PORT")"
UI_PORT="${VITE_PORT:-${CONFIGURED_VITE_PORT:-$DEFAULT_VITE_PORT}}"
CONFIGURED_LOCAL_HOST="$(read_env_value "${ROOT_DIR}/.env" "SOMIC_HOST_CANONICAL")"
UI_HOST="${SOMIC_HOST_CANONICAL:-${CONFIGURED_LOCAL_HOST:-$DEFAULT_LOCAL_HOST}}"
BASE_URL="$(bun -e '
  let url;
  try {
    url = new URL(process.argv[1]);
  } catch {
    console.error("DECK_SMOKE_BASE_URL must be a valid local HTTP URL.");
    process.exit(1);
  }
  const allowedHosts = new Set(process.argv[2].split(","));
  if (
    url.protocol !== "http:" ||
    !allowedHosts.has(url.hostname) ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    console.error(`DECK_SMOKE_BASE_URL is restricted to http:// on ${[...allowedHosts].join(", ")} (optional port only).`);
    process.exit(1);
  }
  process.stdout.write(`${url.protocol}//${url.host}`);
' "$RAW_BASE_URL" "$LOCAL_HOST_ALLOWLIST")"

if [ "${DECK_SMOKE_CONFIRM:-}" != "1" ]; then
  echo "This smoke spends real provider credits. Re-run with DECK_SMOKE_CONFIRM=1 to confirm." >&2
  exit 1
fi

TIMEOUT_SECONDS="${DECK_SMOKE_TIMEOUT_SECONDS:-$DEFAULT_TIMEOUT_SECONDS}"
POLL_SECONDS="${DECK_SMOKE_POLL_SECONDS:-$DEFAULT_POLL_SECONDS}"
CLEANUP_AFTER_SUCCESS="${DECK_SMOKE_CLEANUP:-0}"
PROVIDER="${DECK_SMOKE_PROVIDER:-claude}"
AUTH_TOKEN="${DECK_SMOKE_BEARER_TOKEN:-$DEFAULT_LOCAL_BEARER_TOKEN}"

validate_positive_int "DECK_SMOKE_TIMEOUT_SECONDS" "$TIMEOUT_SECONDS" 7200
validate_positive_int "DECK_SMOKE_POLL_SECONDS" "$POLL_SECONDS" 60
validate_positive_int "VITE_PORT" "$UI_PORT" 65535

UI_ROOT="$(bun -e '
  const allowedHosts = new Set(process.argv[1].split(","));
  const host = process.argv[2];
  const port = process.argv[3];
  if (!allowedHosts.has(host)) {
    console.error(`SOMIC_HOST_CANONICAL is restricted to ${[...allowedHosts].join(", ")}.`);
    process.exit(1);
  }
  const url = new URL(`http://${host}:${port}`);
  process.stdout.write(`${url.protocol}//${url.host}`);
' "$LOCAL_HOST_ALLOWLIST" "$UI_HOST" "$UI_PORT")"

if [ "$CLEANUP_AFTER_SUCCESS" != "0" ] && [ "$CLEANUP_AFTER_SUCCESS" != "1" ]; then
  echo "DECK_SMOKE_CLEANUP must be 0 or 1." >&2
  exit 1
fi

case "$PROVIDER" in
  claude | codex | opencode | cursor) ;;
  *)
    echo "DECK_SMOKE_PROVIDER must be claude, codex, opencode, or cursor." >&2
    exit 1
    ;;
esac

authorized_curl() {
  curl -fsS \
    --connect-timeout 5 \
    --max-time 60 \
    -H "Authorization: Bearer ${AUTH_TOKEN}" \
    "$@"
}

HTTP_RESPONSE_BODY=""
HTTP_RESPONSE_STATUS=""

authorized_curl_with_status() {
  local response=""
  if ! response="$(
    curl -sS \
      --connect-timeout 5 \
      --max-time 60 \
      -H "Authorization: Bearer ${AUTH_TOKEN}" \
      -w $'\n%{http_code}' \
      "$@"
  )"; then
    return 1
  fi
  HTTP_RESPONSE_STATUS="${response##*$'\n'}"
  HTTP_RESPONSE_BODY="${response%$'\n'*}"
  [[ "$HTTP_RESPONSE_STATUS" =~ ^[0-9]{3}$ ]]
}

TASK_ID=""
SESSION_ID=""
RUN_ACTIVE=0

resolve_active_session() {
  local session_response=""
  local candidate_session_id=""

  if [ -n "$SESSION_ID" ] || [ -z "$TASK_ID" ]; then
    return
  fi
  if ! session_response="$(authorized_curl "${BASE_URL}/agent/tasks/${TASK_ID}/session")"; then
    return
  fi
  if ! candidate_session_id="$(json_nullable_string "$session_response" "session_id")"; then
    return
  fi
  if [[ "$candidate_session_id" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
    SESSION_ID="$candidate_session_id"
  fi
}

interrupt_generation() {
  if [ "$RUN_ACTIVE" -ne 1 ]; then
    return
  fi
  resolve_active_session
  if [ -z "$SESSION_ID" ]; then
    echo "Warning: no local session id was available to interrupt; inspect task ${TASK_ID} manually." >&2
    RUN_ACTIVE=0
    return
  fi
  echo "Interrupting the active local smoke session..." >&2
  if ! authorized_curl -X POST "${BASE_URL}/agent/sessions/${SESSION_ID}/interrupt" >/dev/null 2>&1; then
    echo "Warning: the local interrupt request failed; inspect the session manually." >&2
  fi
  RUN_ACTIVE=0
}

handle_signal() {
  echo "Smoke interrupted by signal." >&2
  interrupt_generation
  exit 130
}

trap handle_signal HUP INT TERM

echo "Checking local worker health at ${BASE_URL}/health..."
if ! curl -fsS --connect-timeout 3 --max-time 10 "${BASE_URL}/health" >/dev/null; then
  echo "Local worker health check failed. Start or repair the local Docker stack before spending credits." >&2
  exit 1
fi

DECK_PROMPT="Create exactly 5 presentation slides for a fictional AI productivity app named Orbit. Use this fixed outline: 1) title and promise, 2) the focus problem, 3) Orbit's workflow, 4) three measurable benefits, 5) closing call to action. Build a polished CSS-only deck and write canonical slides/slide-01/index.html through slides/slide-05/index.html plus somic-artifacts.json. Work directly in this session: do not ask questions, delegate to subagents, or schedule background work. Do not browse the web. Do not generate or use images or external assets. Use only HTML and CSS."
TASK_TITLE="Manual deck smoke $(date -u +%Y-%m-%dT%H:%M:%SZ)"
TASK_BRIEF="Manual local five-slide deck artifact-contract smoke."
TASK_BODY="$(bun -e '
  process.stdout.write(JSON.stringify({ title: process.argv[1], brief: process.argv[2] }));
' "$TASK_TITLE" "$TASK_BRIEF")"

echo "Creating a local inbox task..."
if ! authorized_curl_with_status \
  -X POST \
  -H "Content-Type: application/json" \
  --data-binary "$TASK_BODY" \
  "${BASE_URL}/tasks"; then
  echo "Task creation request failed before a valid HTTP response was received." >&2
  exit 1
fi
if [ "$HTTP_RESPONSE_STATUS" != "201" ]; then
  echo "Task creation returned HTTP ${HTTP_RESPONSE_STATUS}; expected 201." >&2
  exit 1
fi
TASK_RESPONSE="$HTTP_RESPONSE_BODY"
TASK_ID="$(json_required_string "$TASK_RESPONSE" "id")"
if ! [[ "$TASK_ID" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
  echo "Task creation returned an invalid task id." >&2
  exit 1
fi
TASK_INITIAL_STATUS="$(json_required_string "$TASK_RESPONSE" "status")"
if [ "$TASK_INITIAL_STATUS" != "draft" ]; then
  echo "Task creation returned status ${TASK_INITIAL_STATUS}; expected draft." >&2
  exit 1
fi

IDEMPOTENCY_KEY="deck-smoke-${TASK_ID}"
MESSAGE_BODY="$(bun -e '
  process.stdout.write(JSON.stringify({
    task_id: process.argv[1],
    content: process.argv[2],
    provider: process.argv[3],
    skill_ids: [],
    skill_placements: [],
    attachments: [],
  }));
' "$TASK_ID" "$DECK_PROMPT" "$PROVIDER")"

echo "Queueing one ${PROVIDER} deck turn (task ${TASK_ID})..."
MESSAGE_RESPONSE=""
RUN_ACTIVE=1
for attempt in 1 2; do
  if authorized_curl_with_status \
    -X POST \
    -H "Content-Type: application/json" \
    -H "Idempotency-Key: ${IDEMPOTENCY_KEY}" \
    --data-binary "$MESSAGE_BODY" \
    "${BASE_URL}/agent/message" && [ "$HTTP_RESPONSE_STATUS" = "202" ]; then
    MESSAGE_RESPONSE="$HTTP_RESPONSE_BODY"
    break
  fi
  if [ "$attempt" -eq 1 ]; then
    echo "The first HTTP submission did not return 202; retrying the identical request once with the same Idempotency-Key..." >&2
  else
    echo "Both identical HTTP submission attempts failed to return 202." >&2
    interrupt_generation
    exit 1
  fi
done

if ! SESSION_ID="$(json_required_string "$MESSAGE_RESPONSE" "sessionId")"; then
  SESSION_ID=""
  echo "Agent message response did not contain a usable session id." >&2
  interrupt_generation
  exit 1
fi
if ! [[ "$SESSION_ID" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
  echo "Agent message response returned an invalid session id." >&2
  SESSION_ID=""
  interrupt_generation
  exit 1
fi

started_at="$(date +%s)"
deadline=$((started_at + TIMEOUT_SECONDS))
convergence_started_at=0

echo "Polling for session=idle and task=completed (timeout ${TIMEOUT_SECONDS}s)..."
while :; do
  now="$(date +%s)"
  if [ "$now" -ge "$deadline" ]; then
    echo "Deck smoke timed out after ${TIMEOUT_SECONDS}s." >&2
    interrupt_generation
    exit 1
  fi

  session_response=""
  task_response=""
  if ! session_response="$(authorized_curl "${BASE_URL}/agent/tasks/${TASK_ID}/session?session_id=${SESSION_ID}")"; then
    echo "Session status request failed; retrying on the next poll." >&2
    sleep "$POLL_SECONDS"
    continue
  fi
  if ! task_response="$(authorized_curl "${BASE_URL}/tasks/${TASK_ID}")"; then
    echo "Task status request failed; retrying on the next poll." >&2
    sleep "$POLL_SECONDS"
    continue
  fi

  if ! observed_session_id="$(json_nullable_string "$session_response" "session_id")"; then
    echo "Session status response was malformed." >&2
    interrupt_generation
    exit 1
  fi
  if ! session_status="$(json_nullable_string "$session_response" "status")"; then
    echo "Session status response was malformed." >&2
    interrupt_generation
    exit 1
  fi
  if ! task_status="$(json_required_string "$task_response" "status")"; then
    echo "Task status response was malformed." >&2
    interrupt_generation
    exit 1
  fi
  elapsed=$((now - started_at))

  if [ "$observed_session_id" != "$SESSION_ID" ]; then
    echo "Session status endpoint returned a different session id." >&2
    interrupt_generation
    exit 1
  fi

  case "$session_status" in
    idle | queued | running | compacting) ;;
    awaiting_user)
      RUN_ACTIVE=0
      echo "Deck smoke stopped because the agent is awaiting user input." >&2
      exit 1
      ;;
    interrupted | error | archived)
      RUN_ACTIVE=0
      echo "Deck smoke reached terminal session status: ${session_status}." >&2
      exit 1
      ;;
    *)
      echo "Deck smoke received an unknown session status." >&2
      interrupt_generation
      exit 1
      ;;
  esac

  case "$task_status" in
    draft | running | completed) ;;
    review | failed)
      RUN_ACTIVE=0
      echo "Deck smoke reached terminal task status: ${task_status}." >&2
      exit 1
      ;;
    *)
      echo "Deck smoke received an unknown task status." >&2
      interrupt_generation
      exit 1
      ;;
  esac

  printf "  elapsed=%ss session=%s task=%s\n" "$elapsed" "$session_status" "$task_status"

  if [ "$session_status" = "idle" ] && [ "$task_status" = "completed" ]; then
    RUN_ACTIVE=0
    break
  fi

  if [ "$session_status" = "idle" ] || [ "$task_status" = "completed" ]; then
    if [ "$convergence_started_at" -eq 0 ]; then
      convergence_started_at="$now"
    elif [ $((now - convergence_started_at)) -ge "$COMPLETION_GRACE_SECONDS" ]; then
      echo "Session/task terminal state did not converge within ${COMPLETION_GRACE_SECONDS}s." >&2
      interrupt_generation
      exit 1
    fi
  fi

  sleep "$POLL_SECONDS"
done

echo "Discovering authenticated artifacts..."
DISCOVERY_RESPONSE="$(authorized_curl "${BASE_URL}/agent/sessions/${SESSION_ID}/artifacts/discover")"
ARTIFACT_SUMMARY="$(printf "%s" "$DISCOVERY_RESPONSE" | bun -e '
  const payload = JSON.parse(await Bun.stdin.text());
  const canonical = new RegExp(process.argv[1]);
  const expectedPaths = process.argv[2].split(",");
  const previews = Array.isArray(payload.previews) ? payload.previews : [];
  const items = Array.isArray(payload.items) ? payload.items : [];
  const slidePreviews = previews.filter(
    (item) => item && typeof item.path === "string" && item.path.startsWith("slides/"),
  );
  const slideItems = items.filter(
    (item) => item && typeof item.path === "string" && item.path.startsWith("slides/"),
  );
  const preferred = payload.preferredPath;
  const manifestPreferred = payload.manifestPreferredPath;
  const preferredItem = payload.preferredItem;
  const fail = (message) => {
    console.error(message);
    process.exit(1);
  };
  const isExactSet = (actualPaths) =>
    actualPaths.length === expectedPaths.length &&
    new Set(actualPaths).size === actualPaths.length &&
    expectedPaths.every((path) => actualPaths.includes(path));
  const previewPaths = slidePreviews.map((item) => item.path);
  const itemPaths = slideItems.map((item) => item.path);
  if (!isExactSet(previewPaths) || !isExactSet(itemPaths)) {
    fail("Artifact discovery must contain the exact canonical slide set slide-01 through slide-05, with no missing or extra slides.");
  }
  if (!slideItems.every((item) => item.type === "preview" && Number(item.size) > 0)) {
    fail("Every expected API slide must be a non-empty preview item.");
  }
  if (typeof preferred !== "string" || !canonical.test(preferred) || !expectedPaths.includes(preferred)) {
    fail("Artifact discovery preferredPath is not a canonical slide.");
  }
  if (
    typeof manifestPreferred !== "string" ||
    !canonical.test(manifestPreferred) ||
    !expectedPaths.includes(manifestPreferred)
  ) {
    fail("Artifact discovery manifestPreferredPath is not a canonical slide.");
  }
  if (preferred !== manifestPreferred) {
    fail("Artifact discovery preferredPath and manifestPreferredPath disagree.");
  }
  if (
    !preferredItem ||
    preferredItem.type !== "preview" ||
    preferredItem.path !== preferred ||
    Number(preferredItem.size) <= 0
  ) {
    fail("Artifact discovery preferredItem is missing, empty, or inconsistent with preferredPath.");
  }
  if (!slideItems.some((item) => item.path === manifestPreferred)) {
    fail("The manifest preferred path is not a non-empty discovered slide.");
  }
  process.stdout.write(`${expectedPaths.length}\t${preferred}\t${manifestPreferred}`);
' "$CANONICAL_SLIDE_PATTERN" "$EXPECTED_CANONICAL_SLIDES")"

IFS=$'\t' read -r API_SLIDE_COUNT API_PREFERRED_PATH API_MANIFEST_PREFERRED_PATH <<< "$ARTIFACT_SUMMARY"

ARTIFACT_ROOT="${ROOT_DIR}/worker-engine/artifacts/${TASK_ID}"
DISK_SLIDE_COUNT="$(bun -e '
  import { readFile, readdir, stat } from "node:fs/promises";
  import { join } from "node:path";

  const canonical = new RegExp(process.argv[1]);
  const expectedPaths = process.argv[2].split(",");
  const root = process.argv[3];
  const expectedPreferred = process.argv[4];
  const expectedManifestPreferred = process.argv[5];
  const fail = (message) => {
    console.error(message);
    process.exit(1);
  };
  if (!canonical.test(expectedPreferred) || !canonical.test(expectedManifestPreferred)) {
    fail("API preferred paths were not safe canonical slide paths.");
  }

  const manifestPath = join(root, "somic-artifacts.json");
  let manifestRaw;
  try {
    const manifestStat = await stat(manifestPath);
    if (!manifestStat.isFile() || manifestStat.size <= 0) fail("Disk manifest is missing or empty.");
    manifestRaw = await readFile(manifestPath, "utf8");
  } catch {
    fail("Disk manifest is missing or unreadable.");
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch {
    fail("Disk manifest is not valid JSON.");
  }
  if (manifest.preferredPath !== expectedManifestPreferred) {
    fail("Disk manifest preferredPath does not match authenticated artifact discovery.");
  }

  let entries;
  try {
    entries = await readdir(join(root, "slides"), { withFileTypes: true });
  } catch {
    fail("Disk slides directory is missing or unreadable.");
  }
  const actualPaths = entries.flatMap((entry) => {
    if (entry.isDirectory() && entry.name.startsWith("slide-")) {
      return [`slides/${entry.name}/index.html`];
    }
    if (entry.isFile() && entry.name.startsWith("slide-") && entry.name.endsWith(".html")) {
      return [`slides/${entry.name}`];
    }
    return [];
  });
  const hasExactSet =
    actualPaths.length === expectedPaths.length &&
    new Set(actualPaths).size === actualPaths.length &&
    expectedPaths.every((path) => actualPaths.includes(path));
  if (!hasExactSet) {
    fail("Disk artifact must contain the exact canonical slide set slide-01 through slide-05, with no missing or extra slides.");
  }

  let nonEmptySlides = 0;
  for (const path of expectedPaths) {
    const slidePath = join(root, ...path.split("/"));
    try {
      const slideStat = await stat(slidePath);
      if (slideStat.isFile() && slideStat.size > 0) nonEmptySlides += 1;
    } catch {
      fail(`Canonical slide ${path} is missing or unreadable.`);
    }
  }
  if (nonEmptySlides !== expectedPaths.length) {
    fail("Disk artifact must contain five non-empty canonical slides.");
  }

  const preferredDiskPath = join(root, ...expectedPreferred.split("/"));
  try {
    const preferredStat = await stat(preferredDiskPath);
    if (!preferredStat.isFile() || preferredStat.size <= 0) fail("Disk preferred slide is missing or empty.");
  } catch {
    fail("Disk preferred slide is missing or unreadable.");
  }

  process.stdout.write(String(nonEmptySlides));
' "$CANONICAL_SLIDE_PATTERN" "$EXPECTED_CANONICAL_SLIDES" "$ARTIFACT_ROOT" "$API_PREFERRED_PATH" "$API_MANIFEST_PREFERRED_PATH")"

if [ "$DISK_SLIDE_COUNT" -ne "$API_SLIDE_COUNT" ]; then
  echo "Authenticated discovery and disk canonical slide counts disagree." >&2
  exit 1
fi
trap - HUP INT TERM

if [ "$CLEANUP_AFTER_SUCCESS" = "1" ]; then
  echo "Deleting the successful smoke task through the authenticated API..."
  authorized_curl -X DELETE "${BASE_URL}/tasks/${TASK_ID}" >/dev/null
fi

finished_at="$(date +%s)"
total_elapsed=$((finished_at - started_at))

echo "PASS: local deck smoke completed with ${DISK_SLIDE_COUNT} non-empty canonical slides."
echo "Task: ${TASK_ID}"
echo "Session: ${SESSION_ID}"
echo "Elapsed: ${total_elapsed}s"
echo "Preferred artifact: ${API_PREFERRED_PATH}"
echo "Local artifacts: ${ARTIFACT_ROOT}"
echo "Studio UI: ${UI_ROOT}"
