/** Strict consumer for the immutable document-start native shell handshake. */
export type NativePluginName = "AwesomicShell" | "OneSignalCapacitor";
type CompiledPlugin = Record<string, unknown>;

declare global {
  interface Window {
    __AWESOMIC_SHELL__?: unknown;
    Capacitor?: { Plugins?: Record<string, CompiledPlugin> };
  }
}

/** Wire-visible names from mobile/BRIDGE-CONTRACT.md. */
export const NATIVE_SHELL_GLOBAL = "__AWESOMIC_SHELL__";
export const NATIVE_SHELL_PLUGIN = "AwesomicShell";
export const NATIVE_SETTINGS_METHOD = "openIOSSettings";
export const NATIVE_HAPTIC_METHOD = "haptic";
export const NATIVE_MESSAGING_PLUGIN = "OneSignalCapacitor";

type Handshake = ReadonlyMap<NativePluginName, 1>;

function parseHandshake(value: unknown): Handshake | null {
  if (!value || typeof value !== "object") return null;
  const record = value as { version?: unknown; plugins?: unknown };
  if (record.version !== 1 || !Array.isArray(record.plugins)) return null;
  const names = new Set<string>();
  const versions = new Map<NativePluginName, 1>();
  for (const entry of record.plugins) {
    if (!entry || typeof entry !== "object") return null;
    const plugin = entry as { name?: unknown; version?: unknown };
    if (typeof plugin.name !== "string" || !Number.isInteger(plugin.version)) return null;
    if (names.has(plugin.name)) return null;
    names.add(plugin.name);
    if (plugin.name === NATIVE_SHELL_PLUGIN || plugin.name === NATIVE_MESSAGING_PLUGIN) {
      if (plugin.version !== 1) return null;
      versions.set(plugin.name, 1);
    }
  }
  return versions;
}

function handshake(): Handshake | null {
  return typeof window === "undefined" ? null : parseHandshake(window[NATIVE_SHELL_GLOBAL]);
}

export function isNativeShell(): boolean {
  return handshake()?.get(NATIVE_SHELL_PLUGIN) === 1;
}

export function nativePlugin(name: NativePluginName, methods: readonly string[]): CompiledPlugin | null {
  if (handshake()?.get(name) !== 1) return null;
  const plugin = window.Capacitor?.Plugins?.[name];
  return plugin && methods.every((method) => typeof plugin[method] === "function") ? plugin : null;
}

/** Exact v1 bridge capability for opening this app's system settings. */
export function canOpenIOSSettings(): boolean {
  return nativePlugin(NATIVE_SHELL_PLUGIN, [NATIVE_SETTINGS_METHOD]) !== null;
}

export async function openIOSSettings(): Promise<boolean> {
  const plugin = nativePlugin(NATIVE_SHELL_PLUGIN, [NATIVE_SETTINGS_METHOD]);
  if (!plugin) return false;
  try {
    const result = await (plugin[NATIVE_SETTINGS_METHOD] as () => Promise<unknown>)();
    return result === undefined;
  } catch {
    return false;
  }
}

export function nativeExternalLinkPolicy(
  value: unknown,
  origin = window.location.origin,
): "internal" | "external" | "blocked" {
  if (typeof value !== "string") return "blocked";
  try {
    const url = new URL(value, origin);
    if (url.origin === origin) return "internal";
    return url.protocol === "https:" ? "external" : "blocked";
  } catch {
    return "blocked";
  }
}
