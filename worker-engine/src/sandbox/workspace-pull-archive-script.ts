import { PROVIDER_CREDENTIAL_STORE_FIND_PRIMARY } from "../agent/providers/provider-credential-stores.ts";
import { PROVIDER_STATE_SCRATCH_ROOTS } from "../agent/providers/provider-state-paths.ts";
import {
  WORKSPACE_PROVIDER_CAPABILITY_ROOTS,
  WORKSPACE_PUSH_PROVENANCE_FILE,
} from "../agent/workspace-platform-files.ts";
import {
  MAX_BRIDGE_DIRECTORIES,
  MAX_BRIDGE_FILE_BYTES,
  MAX_BRIDGE_FILES,
  MAX_BRIDGE_SCANNED_ENTRIES,
  MAX_BRIDGE_TOTAL_BYTES,
} from "./bridge-limits.ts";
import { WORKSPACE_PULL_METADATA_SHELL_ARG } from "./workspace-pull-metadata-script.ts";

export const WORKSPACE_PULL_ARCHIVE_VERSION = 4;
export const WORKSPACE_PULL_BASELINE_VERSION = 1;
export { WORKSPACE_PULL_BASELINE_MAX_BYTES } from "./bridge-limits.ts";
export const MAX_BRIDGE_ARCHIVE_BYTES = MAX_BRIDGE_TOTAL_BYTES + MAX_BRIDGE_FILES * 8192 + 1024 * 1024;
/** Manifest enumeration follows the shared bridge scan ceiling, not content-file cap. */
export const MAX_WORKSPACE_PULL_MANIFEST_ENTRIES = MAX_BRIDGE_SCANNED_ENTRIES;
export const MAX_WORKSPACE_PULL_MANIFEST_BYTES = 32 * 1024 * 1024;

/**
 * Select one contiguous content page from the immutable path/size/digest plan.
 * The stream starts at the caller-bound byte offset, so later pages do not
 * enumerate, hash, or re-read earlier plan records.
 */
export const WORKSPACE_PULL_PAGE_SCRIPT = `
import { createReadStream, openSync, closeSync, writeSync } from "node:fs";

const [planPath, rawOffset, listPath, rawMaxFiles, rawMaxBytes, rawTotalCount, rawStartIndex, metadataPath] = process.argv.slice(-8);
const offset = Number(rawOffset);
const maxFiles = Number(rawMaxFiles);
const maxBytes = Number(rawMaxBytes);
const totalCount = Number(rawTotalCount);
let index = Number(rawStartIndex);
if (!planPath || !listPath || !metadataPath || ![offset, maxFiles, maxBytes, totalCount, index].every(Number.isSafeInteger)) process.exit(64);
if (offset < 0 || maxFiles < 0 || maxBytes < 0 || totalCount < 0 || index < 0 || index > totalCount) process.exit(65);

const listFd = openSync(listPath, "a");
let selectedCount = 0;
let selectedBytes = 0;
let nextOffset = offset;
let absoluteOffset = offset;
let fields = [];
let field = [];
let stopReason = "";
try {
  const stream = createReadStream(planPath, { start: offset });
  outer: for await (const chunk of stream) {
    for (let cursor = 0; cursor < chunk.length; cursor++, absoluteOffset++) {
      if (chunk[cursor] !== 0) {
        field.push(chunk[cursor]);
        continue;
      }
      fields.push(Buffer.from(field));
      field = [];
      if (fields.length !== 3) continue;
      const [path, rawSize, digest] = fields;
      if (!path || path.length === 0 || !rawSize || !digest || !/^(0|[1-9][0-9]*)$/.test(rawSize.toString()) || !/^[a-f0-9]{64}$/.test(digest.toString())) process.exit(66);
      const size = Number(rawSize.toString());
      if (!Number.isSafeInteger(size) || size < 0) process.exit(67);
      if (selectedCount >= maxFiles) {
        stopReason = "file";
        stream.destroy();
        break outer;
      }
      if (selectedBytes + size > maxBytes) {
        stopReason = "bytes";
        stream.destroy();
        break outer;
      }
      writeSync(listFd, path);
      writeSync(listFd, Buffer.from([0]));
      selectedCount++;
      selectedBytes += size;
      index++;
      nextOffset = absoluteOffset + 1;
      fields = [];
    }
  }
} finally {
  closeSync(listFd);
}
if ((fields.length !== 0 || field.length !== 0) && !stopReason) process.exit(68);
if (index > totalCount || (!stopReason && index !== totalCount)) process.exit(69);
const remaining = totalCount - index;
await Bun.write(
  metadataPath,
  Buffer.from(
    [
      selectedCount,
      selectedBytes,
      nextOffset,
      index,
      index === totalCount ? 1 : 0,
      stopReason === "file" ? remaining : 0,
      stopReason === "bytes" ? remaining : 0,
    ].join("\\0") + "\\0",
  ),
);
`;

export const WORKSPACE_PULL_PAGE_SHELL_ARG = `'${WORKSPACE_PULL_PAGE_SCRIPT}'`;

/**
 * Write the selected paths into the pull archive without following a link.
 * The scan runs on the root lane over a tree the chat can change while it is
 * being hashed: `tar -T list` would open `dir/file` by path, so a `dir` swapped
 * for a link after the scan would hand root's read of another chat's login to
 * this chat. Every component here is opened `O_NOFOLLOW` from its parent's fd,
 * and a link or special file where the scan saw a file or folder fails the pull.
 */
export const WORKSPACE_PULL_TAR_SCRIPT = String.raw`
import os, stat, sys, tarfile
list_path, archive_path = sys.argv[1], sys.argv[2]
NF = os.O_NOFOLLOW
root = os.open(".", os.O_RDONLY | os.O_DIRECTORY | NF)
def open_entry(rel):
    parts = rel.split("/")
    fd = os.dup(root)
    try:
        for seg in parts[:-1]:
            nfd = os.open(seg, os.O_RDONLY | os.O_DIRECTORY | NF, dir_fd=fd)
            os.close(fd)
            fd = nfd
        return os.open(parts[-1], os.O_RDONLY | os.O_NONBLOCK | NF, dir_fd=fd)
    finally:
        os.close(fd)
with open(list_path, "rb") as f:
    names = [os.fsdecode(n) for n in f.read().split(b"\0") if n]
with tarfile.open(archive_path, "w", format=tarfile.GNU_FORMAT) as tar:
    for rel in names:
        fd = open_entry(rel)
        st = os.fstat(fd)
        info = tarfile.TarInfo(rel)
        info.mtime = int(st.st_mtime)
        info.mode = stat.S_IMODE(st.st_mode)
        if stat.S_ISDIR(st.st_mode):
            os.close(fd)
            info.type = tarfile.DIRTYPE
            tar.addfile(info)
        elif stat.S_ISREG(st.st_mode):
            info.size = st.st_size
            with os.fdopen(fd, "rb") as fh:
                tar.addfile(info, fh)
        else:
            sys.exit(3)
`.trim();

const WORKSPACE_PULL_TAR_SHELL_ARG = `'${WORKSPACE_PULL_TAR_SCRIPT}'`;

const PROVIDER_STATE_SCRATCH_PRUNE = PROVIDER_STATE_SCRATCH_ROOTS.map((root) => `-o -path "./${root}"`).join(" ");
/** The capability seed owns these trees in a chat context; the pull never lists them, folder or file. */
const PROVIDER_CAPABILITY_PRUNE = WORKSPACE_PROVIDER_CAPABILITY_ROOTS.map((root) => `-o -path "./${root}"`).join(" ");
const PROVIDER_CAPABILITY_FILE_EXCLUSIONS = WORKSPACE_PROVIDER_CAPABILITY_ROOTS.map(
  (root) => `! -path "./${root}" ! -path "./${root}/*"`,
).join(" ");

export const WORKSPACE_PULL_ARCHIVE_SCRIPT = `
set -u
set -o pipefail
LC_ALL=C
export LC_ALL
scan="$1"
list="$2"
archive="$3"
directories="$4"
manifest="$5"
# Project files may include any .somic-pull-* name. Keep this invocation's
# scratch outside the scanned tree so its own files never become project data.
scan_root="$(pwd -P)"
scan_dir="$(cd "\${scan%/*}" && pwd -P)" || exit 1
case "$scan_dir" in "$scan_root"|"$scan_root"/*) exit 1 ;; esac
metadata_sizes="$scan.sizes"
metadata_hashes="$scan.hashes"
root_kind="$6"
max_files="$7"
max_bytes="$8"
max_manifest_entries="$9"
max_manifest_bytes="\${10}"
baseline="\${11:-}"
baseline_identity="\${12:-}"
pagination="\${13:-}"
pagination_identity="\${14:-}"
pagination_offset="\${15:-0}"
pagination_count="\${16:-0}"
pagination_index="\${17:-0}"
pagination_mode="\${18:-none}"
# Arguments after the 18th are the project's own ignore rules, passed as data:
# name:<pattern> becomes -name <pattern>, path:<p> becomes -path ./<p>, and a
# dir- prefix limits the rule to the folder-prune clause. They are only ever
# expanded as quoted array elements, never read as shell text.
project_prune=()
project_keep=()
if [ "$#" -gt 18 ]; then shift 18; else set --; fi
for rule in "$@"; do
  case "$rule" in
    name:?*) project_prune+=(-o -name "\${rule#name:}"); project_keep+=(! -name "\${rule#name:}") ;;
    path:?*) project_prune+=(-o -path "./\${rule#path:}"); project_keep+=(! -path "./\${rule#path:}") ;;
    dir-name:?*) project_prune+=(-o -name "\${rule#dir-name:}") ;;
    dir-path:?*) project_prune+=(-o -path "./\${rule#dir-path:}") ;;
    *) exit 1 ;;
  esac
done
page_metadata="$scan.page"
resume_pagination=0
keep_archive=0
cleanup() {
  rm -f -- "$scan" "$list" "$directories" "$metadata_sizes" "$metadata_hashes" "$page_metadata"
  if [ -n "$baseline" ]; then rm -f -- "$baseline"; fi
  if [ "$keep_archive" -ne 1 ]; then rm -f -- "$archive" "$manifest"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
if [ -e "$scan" ] || [ -e "$list" ] || [ -e "$archive" ] || [ -e "$directories" ] || [ -e "$manifest" ] || [ -e "$metadata_sizes" ] || [ -e "$metadata_hashes" ] || [ -e "$page_metadata" ]; then exit 1; fi
(set -C; : > "$scan"; : > "$list"; : > "$directories"; : > "$manifest"; : > "$metadata_sizes"; : > "$metadata_hashes") || exit 1
if [ -n "$pagination" ]; then
  [ "\${#pagination_identity}" -eq 32 ] || exit 1
  case "$pagination_identity" in *[!a-f0-9]*) exit 1 ;; esac
  case "$pagination_offset:$pagination_count:$pagination_index" in
    [0-9]*:[0-9]*:[0-9]*) ;;
    *) exit 1 ;;
  esac
  # The bridge supplies both paths under one sandbox workspace root. Keep the
  # pagination file bound to that root instead of assuming a host /tmp path.
  scratch_dir="\${scan%/*}"
  case "$scan:$pagination" in
    "$scratch_dir"/.somic-pull-*.scan:"$scratch_dir"/.somic-pull-"$pagination_identity".pages) ;;
    *) exit 1 ;;
  esac
fi
case "$pagination_mode" in
  none)
    [ -z "$pagination" ] || exit 1
    ;;
  create)
    [ -n "$pagination" ] || exit 1
    if [ -e "$pagination" ] || [ -L "$pagination" ]; then exit 1; fi
    (set -C; : > "$pagination") || exit 1
    ;;
  resume)
    [ -n "$pagination" ] || exit 1
    [ -f "$pagination" ] && [ ! -L "$pagination" ] || exit 1
    resume_pagination=1
    ;;
  *) exit 1 ;;
esac
if [ "$resume_pagination" -eq 0 ]; then
case "$root_kind" in
  project|task_project)
    {
      find . -mindepth 1 \
        \\( -type d \\( -false \${project_prune[@]+"\${project_prune[@]}"} \\) -prune \\) -o \
        \\( -type f \${project_keep[@]+"\${project_keep[@]}"} -print0 \\) || exit 1
    }
    {
      find . -mindepth 1 \
        \\( -type d \\( -false \${project_prune[@]+"\${project_prune[@]}"} \\) -prune \\) -o \
        \\( -type d -print0 \\) || exit 1
    } | LC_ALL=C sort -zu > "$directories" || exit 1 ;;
  chat_context)
    find . -mindepth 1 \
      \\( -type d \\( -name 'node_modules' ${PROVIDER_STATE_SCRATCH_PRUNE} ${PROVIDER_CAPABILITY_PRUNE} \\) -prune \\) -o \
      \\( -type f ! -path "./$scan" ! -path "./$list" ! -path "./$archive" \
         ! -path "./$directories" ! -path "./$manifest" \
         ! -path "./$metadata_sizes" ! -path "./$metadata_hashes" \
         ! -path "./$baseline" ! -path "./$pagination" \
         ! -path "./${WORKSPACE_PUSH_PROVENANCE_FILE}" \
         ! ${PROVIDER_CREDENTIAL_STORE_FIND_PRIMARY} \
         ${PROVIDER_CAPABILITY_FILE_EXCLUSIONS} \
         ! -name 'node_modules' -print0 \\) ;;
  *) exit 1 ;;
esac | LC_ALL=C sort -zu > "$scan" || exit 1
case "$max_files:$max_bytes:$max_manifest_entries:$max_manifest_bytes" in *[!0-9:]*|:*|*:) exit 1 ;; esac
valid_sha256() {
  case "$1" in *[!a-f0-9]*|'') return 1 ;; esac
  [ "\${#1}" -eq 64 ]
}
hash_with_sha256sum() {
  local result
  result="$(sha256sum -z -- "$1" | { IFS=' ' read -r -d '' digest _; printf '%s' "$digest"; })" || return 1
  valid_sha256 "$result" || return 1
  printf '%s' "$result"
}
hash_with_openssl() {
  local result
  result="$(openssl dgst -sha256 -r "$1" | { IFS=' ' read -r digest _; printf '%s' "$digest"; })" || return 1
  valid_sha256 "$result" || return 1
  printf '%s' "$result"
}
hash_tool=""
empty_sha256="e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
probe_digest=""
if command -v sha256sum >/dev/null 2>&1; then
  probe_digest="$(hash_with_sha256sum "$manifest")" || probe_digest=""
  if [ "$probe_digest" = "$empty_sha256" ]; then hash_tool="sha256sum"; fi
fi
if [ -z "$hash_tool" ] && command -v openssl >/dev/null 2>&1; then
  probe_digest="$(hash_with_openssl "$manifest")" || probe_digest=""
  if [ "$probe_digest" = "$empty_sha256" ]; then hash_tool="openssl"; fi
fi
baseline_trusted=0
if [ -n "$baseline" ] && [ -n "$baseline_identity" ] && [ -n "$hash_tool" ] && [ -f "$baseline" ]; then
  baseline_valid=1
  baseline_seen=0
  exec 3< "$baseline" || baseline_valid=0
  if [ "$baseline_valid" -eq 1 ]; then
    IFS= read -r -d '' baseline_version <&3 || baseline_valid=0
    IFS= read -r -d '' actual_identity <&3 || baseline_valid=0
    IFS= read -r -d '' baseline_root_kind <&3 || baseline_valid=0
    IFS= read -r -d '' baseline_count <&3 || baseline_valid=0
  fi
  if [ "$baseline_valid" -eq 1 ]; then
    case "$baseline_count" in ''|*[!0-9]*) baseline_valid=0 ;; esac
  fi
  if [ "$baseline_valid" -eq 1 ] && { [ "$baseline_version" != "${WORKSPACE_PULL_BASELINE_VERSION}" ] || [ "$actual_identity" != "$baseline_identity" ] || [ "$baseline_root_kind" != "$root_kind" ] || [ "$baseline_count" -gt "$max_manifest_entries" ]; }; then
    baseline_valid=0
  fi
  previous_baseline_rel=""
  while [ "$baseline_valid" -eq 1 ] && [ "$baseline_seen" -lt "$baseline_count" ]; do
    IFS= read -r -d '' candidate_rel <&3 || { baseline_valid=0; break; }
    IFS= read -r -d '' candidate_size <&3 || { baseline_valid=0; break; }
    IFS= read -r -d '' candidate_digest <&3 || { baseline_valid=0; break; }
    case "$candidate_size" in ''|*[!0-9]*) baseline_valid=0; break ;; esac
    case "$candidate_digest" in *[!a-f0-9]*|'') baseline_valid=0; break ;; esac
    if [ "\${#candidate_digest}" -ne 64 ] || [ -z "$candidate_rel" ] || { [ -n "$previous_baseline_rel" ] && [[ ! "$previous_baseline_rel" < "$candidate_rel" ]]; }; then
      baseline_valid=0
      break
    fi
    previous_baseline_rel="$candidate_rel"
    baseline_seen=$((baseline_seen + 1))
  done
  if [ "$baseline_valid" -eq 1 ] && { [ "$baseline_seen" -ne "$baseline_count" ] || IFS= read -r -n 1 _ <&3; }; then
    baseline_valid=0
  fi
  exec 3<&-
  if [ "$baseline_valid" -eq 1 ]; then baseline_trusted=1; fi
fi
baseline_loaded=0
baseline_index=0
baseline_rel=""
baseline_size=""
baseline_digest=""
load_next_baseline() {
  if [ "$baseline_index" -ge "$baseline_count" ]; then baseline_loaded=0; return 0; fi
  IFS= read -r -d '' baseline_rel <&3 || return 1
  IFS= read -r -d '' baseline_size <&3 || return 1
  IFS= read -r -d '' baseline_digest <&3 || return 1
  baseline_index=$((baseline_index + 1))
  baseline_loaded=1
}
if [ "$baseline_trusted" -eq 1 ]; then
  exec 3< "$baseline" || baseline_trusted=0
  if [ "$baseline_trusted" -eq 1 ]; then
    IFS= read -r -d '' _ <&3 || baseline_trusted=0
    IFS= read -r -d '' _ <&3 || baseline_trusted=0
    IFS= read -r -d '' _ <&3 || baseline_trusted=0
    IFS= read -r -d '' _ <&3 || baseline_trusted=0
    if [ "$baseline_trusted" -eq 1 ]; then load_next_baseline || exit 1; fi
  fi
fi
# Bun is part of every supported sandbox image. One streaming process preserves
# the sorted NUL path order without per-file subprocesses or an in-memory path map.
command -v bun >/dev/null 2>&1 || exit 1
write_hashes=0
if [ -n "$hash_tool" ]; then write_hashes=1; fi
bun -e ${WORKSPACE_PULL_METADATA_SHELL_ARG} "$scan" "$metadata_sizes" "$metadata_hashes" "$write_hashes" || exit 1
directory_count=0
directory_cap=0
while IFS= read -r -d '' path; do
  rel="\${path#./}"
  if [ "$directory_count" -ge ${MAX_BRIDGE_DIRECTORIES} ]; then
    directory_cap=$((directory_cap + 1))
  else
    printf '%s\\0' "$rel" >> "$list" || exit 1
    directory_count=$((directory_count + 1))
  fi
done < "$directories"
selected_count=0
selected_bytes=0
oversized=0
file_count_cap=0
total_cap=0
manifest_count=0
manifest_bytes=0
manifest_entry_cap=0
manifest_bytes_cap=0
manifest_digest_complete=true
pagination_count=0
exec 4< "$metadata_sizes" || exit 1
if [ -n "$hash_tool" ]; then exec 5< "$metadata_hashes" || exit 1; fi
while IFS= read -r -d '' path; do
  rel="\${path#./}"
  IFS= read -r -d '' size <&4 || exit 1
  case "$size" in ''|*[!0-9]*) exit 1 ;; esac
  digest=""
  if [ -n "$hash_tool" ]; then
    IFS= read -r -d '' digest <&5 || exit 1
    valid_sha256 "$digest" || exit 1
  fi
  unchanged=0
  if [ "$baseline_trusted" -eq 1 ]; then
    while [ "$baseline_loaded" -eq 1 ] && [[ "$baseline_rel" < "$rel" ]]; do
      load_next_baseline || exit 1
    done
  fi
  if [ "$baseline_trusted" -eq 1 ] && [ "$baseline_loaded" -eq 1 ] && [ "$baseline_rel" = "$rel" ] && [ "$baseline_size" = "$size" ]; then
    if [ -n "$digest" ] && [ "$digest" = "$baseline_digest" ]; then unchanged=1; fi
  fi
  if [ -z "$digest" ]; then
    digest="0000000000000000000000000000000000000000000000000000000000000000"
    manifest_digest_complete=false
  fi
  if [ "$unchanged" -ne 1 ] && [ "$size" -gt ${MAX_BRIDGE_FILE_BYTES} ]; then
    oversized=$((oversized + 1))
  elif [ "$unchanged" -ne 1 ] && [ -n "$pagination" ]; then
    printf '%s\\0%s\\0%s\\0' "$rel" "$size" "$digest" >> "$pagination" || exit 1
    pagination_count=$((pagination_count + 1))
  elif [ "$unchanged" -ne 1 ] && [ "$selected_count" -ge "$max_files" ]; then
    file_count_cap=$((file_count_cap + 1))
  elif [ "$unchanged" -ne 1 ] && [ $((selected_bytes + size)) -gt "$max_bytes" ]; then
    total_cap=$((total_cap + 1))
  elif [ "$unchanged" -ne 1 ]; then
    printf '%s\\0' "$rel" >> "$list" || exit 1
    selected_count=$((selected_count + 1))
    selected_bytes=$((selected_bytes + size))
  fi
  rel_bytes=\${#rel}
  size_bytes="\${#size}"
  entry_bytes=$((rel_bytes + size_bytes + 64 + 3))
  if [ "$manifest_count" -ge "$max_manifest_entries" ]; then
    manifest_entry_cap=$((manifest_entry_cap + 1))
  elif [ $((manifest_bytes + entry_bytes)) -gt "$max_manifest_bytes" ]; then
    manifest_bytes_cap=$((manifest_bytes_cap + 1))
  else
    printf '%s\\0%s\\0%s\\0' "$rel" "$size" "$digest" >> "$manifest" || exit 1
    manifest_count=$((manifest_count + 1))
    manifest_bytes=$((manifest_bytes + entry_bytes))
  fi
done < "$scan"
if IFS= read -r -d '' _ <&4; then exit 1; fi
exec 4<&-
if [ -n "$hash_tool" ]; then
  if IFS= read -r -d '' _ <&5; then exit 1; fi
  exec 5<&-
fi
if [ "$baseline_trusted" -eq 1 ]; then exec 3<&-; fi
else
  directory_count=0
  directory_cap=0
  selected_count=0
  selected_bytes=0
  oversized=0
  file_count_cap=0
  total_cap=0
  manifest_count=0
  manifest_bytes=0
  manifest_entry_cap=0
  manifest_bytes_cap=0
  manifest_digest_complete=false
  baseline_trusted=0
  hash_tool=""
fi
pagination_next_offset=0
pagination_complete=1
if [ -n "$pagination" ]; then
  command -v bun >/dev/null 2>&1 || exit 1
  bun -e ${WORKSPACE_PULL_PAGE_SHELL_ARG} "$pagination" "$pagination_offset" "$list" "$max_files" "$max_bytes" "$pagination_count" "$pagination_index" "$page_metadata" || exit 1
  exec 6< "$page_metadata" || exit 1
  IFS= read -r -d '' selected_count <&6 || exit 1
  IFS= read -r -d '' selected_bytes <&6 || exit 1
  IFS= read -r -d '' pagination_next_offset <&6 || exit 1
  IFS= read -r -d '' pagination_index <&6 || exit 1
  IFS= read -r -d '' pagination_complete <&6 || exit 1
  IFS= read -r -d '' file_count_cap <&6 || exit 1
  IFS= read -r -d '' total_cap <&6 || exit 1
  if IFS= read -r -n 1 _ <&6; then exit 1; fi
  exec 6<&-
  case "$pagination_complete" in 0|1) ;; *) exit 1 ;; esac
  # A single-page pull preserves the existing best-effort hash-null contract.
  # Only a plan that needs a later page must carry immutable real digests.
  if [ "$pagination_mode" = "create" ] && [ "$pagination_index" -lt "$pagination_count" ] && [ -z "$hash_tool" ]; then exit 1; fi
fi
command -v python3 >/dev/null 2>&1 || exit 1
python3 -I -c ${WORKSPACE_PULL_TAR_SHELL_ARG} "$list" "$archive" || exit 1
archive_bytes="$(wc -c < "$archive" | tr -d '[:space:]')" || exit 1
if [ "$archive_bytes" -gt ${MAX_BRIDGE_ARCHIVE_BYTES} ]; then exit 1; fi
selection_complete=true
if [ "$pagination_complete" -ne 1 ] || [ $((oversized + file_count_cap + total_cap + directory_cap)) -ne 0 ]; then selection_complete=false; fi
manifest_complete=true
if [ $((manifest_entry_cap + manifest_bytes_cap)) -ne 0 ]; then manifest_complete=false; fi
keep_archive=1
reported_baseline_identity=null
if [ "$baseline_trusted" -eq 1 ]; then reported_baseline_identity="$(printf '"%s"' "$baseline_identity")"; fi
reported_pagination_identity=null
if [ -n "$pagination" ]; then reported_pagination_identity="$(printf '"%s"' "$pagination_identity")"; fi
reported_hash_tool=null
if [ -n "$hash_tool" ]; then reported_hash_tool="$(printf '"%s"' "$hash_tool")"; fi
printf '{"version":${WORKSPACE_PULL_ARCHIVE_VERSION},"archivePath":"%s","archiveBytes":%s,"manifestPath":"%s","manifestBytes":%s,"manifestCount":%s,"manifestComplete":%s,"manifestEntryCap":%s,"manifestBytesCap":%s,"selectedCount":%s,"selectedBytes":%s,"directoryCount":%s,"directoryCap":%s,"selectionComplete":%s,"oversized":%s,"fileCountCap":%s,"totalCap":%s,"baselineIdentity":%s,"hashAlgorithm":%s,"manifestDigestComplete":%s,"paginationIdentity":%s,"paginationOffset":%s,"paginationNextOffset":%s,"paginationCount":%s,"paginationIndex":%s}' \
  "$archive" "$archive_bytes" "$manifest" "$manifest_bytes" "$manifest_count" "$manifest_complete" "$manifest_entry_cap" "$manifest_bytes_cap" \
  "$selected_count" "$selected_bytes" "$directory_count" "$directory_cap" "$selection_complete" "$oversized" "$file_count_cap" "$total_cap" \
  "$reported_baseline_identity" "$reported_hash_tool" "$manifest_digest_complete" "$reported_pagination_identity" "$pagination_offset" "$pagination_next_offset" "$pagination_count" "$pagination_index" | tr -d '\\000'
`;
