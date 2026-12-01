import { SANDBOX_IMMUTABLE_RUNTIME_VERIFY_COMMAND } from "../image/manifest.ts";

/**
 * The ordinary Vercel provider lane runs as the SDK's built-in non-root tenant,
 * not as the root control plane. The caller must already have parsed the
 * server-derived filesystem policy; this helper only adds process hardening.
 */
export const VERCEL_TENANT_SET_PRIV = "/usr/bin/setpriv";

export function vercelTenantCommand(cmd: string, args: readonly string[]): { cmd: string; args: string[] } {
  return {
    cmd: VERCEL_TENANT_SET_PRIV,
    // Asking a non-root process to change CapBnd requires CAP_SETPCAP and would
    // make every ordinary command fail, so the SDK tenant keeps its full bounding
    // set; readiness proves NoNewPrivs and empty inheritable, permitted,
    // effective, and ambient sets instead.
    args: ["--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--", cmd, ...args],
  };
}

/** This runs after `setpriv`, so it proves the ordinary SDK tenant lane rather than root control. */
export const VERCEL_TENANT_READINESS_PROBE_COMMAND = [
  "set -eu",
  'test "$(id -un)" = "vercel-sandbox"',
  'test "$(id -u)" != "0"',
  "if sudo -n true 2>/dev/null; then exit 41; fi",
  "test ! -w /var/run/docker.sock",
  'grep -Eq "^NoNewPrivs:[[:space:]]*1$" /proc/self/status',
  // A real tenant shows CapBnd 000001ffffffffff (see vercelTenantCommand), so it
  // is not in this list. Each failure exits: bash ignores `set -e` in an `&&` list.
  `for capability in CapInh CapPrm CapEff CapAmb; do grep -Eq "^\${capability}:[[:space:]]*0+$" /proc/self/status || { echo "tenant $capability is not empty" >&2; exit 1; }; done`,
  // Same fail-closed check the image finalizer runs, here as the tenant: every
  // baked runtime entry is root-owned, write-protected, and readable, and every
  // symlink resolves inside the immutable roots. It exits explicitly because
  // bash ignores `set -e` inside this `&&` list.
  `(\n${SANDBOX_IMMUTABLE_RUNTIME_VERIFY_COMMAND}\n)`,
  "test -w /tmp",
  "test ! -r /tmp/awesomic-provider-auth",
].join(" && ");
