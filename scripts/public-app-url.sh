#!/usr/bin/env bash
#
# Ownership decision for PUBLIC_APP_URL.
#
# Sibling of scripts/sandbox-proxy-url.sh, and the same root cause: worker-engine/.env
# is copied between workspaces (setup-worktree.sh copy_secrets, and a workspace tool's own
# pre-copy), so every value in it that is scoped to ONE workspace arrives wrong in the
# next one. PUBLIC_APP_URL names the origin this workspace's UI is served from, and
# every workspace has a different VITE_PORT, so it is workspace-scoped exactly like
# the ports written beside it.
#
# This one does not merely mis-route: it is a boot blocker. parsePublicAppUrl
# (worker-engine/src/shared/config.ts) rejects an http origin whose host is not
# loopback, so an inherited `http://<canonical host>:<port>` makes loadConfig throw
# "PUBLIC_APP_URL must use HTTPS outside loopback" and the worker refuses to start.
# A workspace carrying that value keeps running only until its next restart.
#
# Unlike the proxy hostname there is a right answer to write rather than an absence
# to fall back to, so a disproved value is REPLACED with this workspace's own UI
# origin instead of cleared. Clearing would also be worse than useless: an empty
# value is what makes the worker throw "PUBLIC_APP_URL is required when Web Push is
# enabled".
#
# The accept/reject half of this classifier must agree with parsePublicAppUrl exactly
# -- a shell copy of a validation rule that drifts from its owner would either keep a
# value that blocks boot or rewrite one the worker was happy with.
# public-app-url-ownership.test.ts pins that parity against the real function.
#
# Classification verdicts (--classify, one stdout token):
#   empty              no value set
#   own                a loopback http origin on this workspace's UI port
#   foreign-port:PORT  a loopback http origin on PORT, which is not ours
#   boot-blocked       parsePublicAppUrl rejects it; the worker will not start
#   unverified         valid, and nothing here proves it is not deliberate
#                      (any https origin -- e.g. a shared dev host)

PUBLIC_APP_URL_KEY="PUBLIC_APP_URL"

# `KEY="https://host"` and `KEY=https://host` set the same URL: the quotes are
# dotenv syntax that Bun and docker compose strip, not part of the value.
public_app_url_env_value() {
  local value="$1"

  value="$(printf '%s' "$value" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  case "$value" in
    \"*\") value="${value#\"}" && value="${value%\"}" ;;
    \'*\') value="${value#\'}" && value="${value%\'}" ;;
  esac

  printf '%s' "$value"
}

read_public_app_url() {
  local file="$1"
  local raw

  [ -f "$file" ] || return 0
  raw="$(grep -E "^${PUBLIC_APP_URL_KEY}=" "$file" 2>/dev/null | head -1 | cut -d= -f2- || true)"
  public_app_url_env_value "$raw"
}

# Mirrors parsePublicAppUrl: HTTP is allowed only on loopback.
classify_public_app_url() {
  local url
  local ui_port="$2"
  local scheme
  local rest
  local host
  local port=""

  url="$(public_app_url_env_value "$1" | tr -d '[:space:]')"
  if [ -z "$url" ]; then
    printf 'empty\n'
    return 0
  fi

  case "$url" in
    http://*)
      scheme="http"
      rest="${url#http://}"
      ;;
    https://*)
      scheme="https"
      rest="${url#https://}"
      ;;
    *)
      printf 'boot-blocked\n'
      return 0
      ;;
  esac

  # Userinfo, a query or a fragment are rejected outright by parsePublicAppUrl.
  case "$rest" in
    *@* | *\?* | *\#*)
      printf 'boot-blocked\n'
      return 0
      ;;
  esac

  # A bare trailing slash is the origin's own path; anything else is a real path.
  rest="${rest%/}"
  case "$rest" in
    "" | */*)
      printf 'boot-blocked\n'
      return 0
      ;;
  esac

  host="$rest"
  case "$rest" in
    \[*\]) ;;
    \[*\]:*)
      host="${rest%:*}"
      port="${rest##*:}"
      ;;
    *:*)
      host="${rest%:*}"
      port="${rest##*:}"
      ;;
  esac

  if [ -n "$port" ] && ! [[ "$port" =~ ^[0-9]+$ ]]; then
    printf 'boot-blocked\n'
    return 0
  fi
  if [ -z "$host" ]; then
    printf 'boot-blocked\n'
    return 0
  fi

  case "$host" in
    localhost | 127.0.0.1 | \[::1\]) ;;
    *)
      if [ "$scheme" = "http" ]; then
        printf 'boot-blocked\n'
        return 0
      fi
      ;;
  esac

  # An https origin (a shared dev host, or a production host) boots and
  # names no port, so nothing here disproves it. Only a loopback http origin
  # carries a port this script can compare against this workspace's own.
  if [ "$scheme" != "http" ]; then
    printf 'unverified\n'
    return 0
  fi

  if ! [[ "$ui_port" =~ ^[0-9]+$ ]]; then
    printf 'unverified\n'
    return 0
  fi

  if [ "${port:-80}" = "$ui_port" ]; then
    printf 'own\n'
  else
    printf 'foreign-port:%s\n' "${port:-80}"
  fi
}

public_app_url_usage() {
  echo "usage: $0 --classify <url> <ui-port>" >&2
  echo "       $0 --read <env-file>" >&2
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    --classify)
      if [ "$#" -ne 3 ]; then
        public_app_url_usage
        exit 2
      fi
      classify_public_app_url "$2" "$3"
      ;;
    --read)
      if [ "$#" -ne 2 ]; then
        public_app_url_usage
        exit 2
      fi
      read_public_app_url "$2"
      ;;
    *)
      public_app_url_usage
      exit 2
      ;;
  esac
fi
