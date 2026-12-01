#!/usr/bin/env bash

derive_conductor_workspace_namespace() {
  local workspace_name="$1"
  local workspace_path="$2"
  local digest

  if command -v shasum >/dev/null 2>&1; then
    digest="$(printf '%s\0%s' "$workspace_name" "$workspace_path" | shasum -a 256 | awk '{print $1}')"
  elif command -v sha256sum >/dev/null 2>&1; then
    digest="$(printf '%s\0%s' "$workspace_name" "$workspace_path" | sha256sum | awk '{print $1}')"
  else
    echo "ERROR: shasum or sha256sum is required to derive the Vercel sandbox workspace namespace" >&2
    return 1
  fi

  printf '%s\n' "${digest:0:16}"
}

upsert_conductor_workspace_namespace() {
  local env_file="$1"
  local workspace_name="$2"
  local workspace_path="$3"
  local key="VERCEL_SANDBOX_WORKSPACE_NAMESPACE"
  local namespace
  local line
  local tmp

  namespace="$(derive_conductor_workspace_namespace "$workspace_name" "$workspace_path")"
  line="${key}=${namespace}"
  mkdir -p "$(dirname "$env_file")"
  touch "$env_file"
  tmp="$(mktemp "$(dirname "$env_file")/.workspace-namespace.XXXXXX")"
  awk -v key="$key" -v line="$line" '
    $0 ~ "^"key"=" {
      if (!written) print line
      written=1
      next
    }
    { print }
    END { if (!written) print line }
  ' "$env_file" > "$tmp"
  mv "$tmp" "$env_file"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    --derive)
      if [ "$#" -ne 3 ]; then
        echo "usage: $0 --derive <workspace-name> <workspace-path>" >&2
        exit 2
      fi
      derive_conductor_workspace_namespace "$2" "$3"
      ;;
    --upsert)
      if [ "$#" -ne 4 ]; then
        echo "usage: $0 --upsert <env-file> <workspace-name> <workspace-path>" >&2
        exit 2
      fi
      upsert_conductor_workspace_namespace "$2" "$3" "$4"
      ;;
    *)
      echo "usage: $0 --derive <workspace-name> <workspace-path>" >&2
      echo "       $0 --upsert <env-file> <workspace-name> <workspace-path>" >&2
      exit 2
      ;;
  esac
fi
