// Not in the open-source edition. Private source: same path.
// Keepalives exist only for Vercel app runtimes, which this edition never starts: none is ever
// registered, so stopping one is a no-op and registering one fails loudly.
import { EditionUnavailableError } from "../ee/edition-unavailable.ts";

interface KeepaliveInput {
  taskId: string;
  onError?: (error: unknown) => void;
  onStopped?: () => void;
  withLock?: (taskId: string, operation: () => Promise<any>) => Promise<any>;
  [key: string]: any;
}

export function stopRegisteredAppRuntimeTimeoutKeepalive(_taskId: string): void {}

export function replaceRegisteredAppRuntimeTimeoutKeepalive(_input: KeepaliveInput): void {
  throw new EditionUnavailableError("ee-cloud-runtime", "replaceRegisteredAppRuntimeTimeoutKeepalive");
}

export function ensureRegisteredAppRuntimeTimeoutKeepalive(_input: KeepaliveInput): void {
  throw new EditionUnavailableError("ee-cloud-runtime", "ensureRegisteredAppRuntimeTimeoutKeepalive");
}
