// Not in the open-source edition. Private source: same path.
// The Cursor test broker is never enabled here; its other entry points sit behind Cursor turns.
import { EditionUnavailableError } from "../../ee/edition-unavailable.ts";

export const SOMIC_CURSOR_FAKE_BROKER_ENV = "SOMIC_CURSOR_FAKE_BROKER";
export const SOMIC_CURSOR_FAKE_BROKER_MODE_ENV = "SOMIC_CURSOR_FAKE_BROKER_MODE";

export type CursorFakeBrokerAuthorization = any;
export type MaterializedCursorFakeBroker = any;

/** Only read on a Cursor crash-test turn, which cannot run here. */
export const CURSOR_FAKE_BROKER_CRASH_SOURCE_PROBE_SCRIPT = "exit 1";

export function cursorFakeBrokerEnabled(_env: Record<string, string | undefined>): boolean {
  return false;
}
export function resolveCursorFakeBrokerConfig(..._args: unknown[]): null {
  return null;
}
export function materializeCursorFakeBroker(..._args: unknown[]): never {
  throw new EditionUnavailableError("ee-cloud-runtime", "materializeCursorFakeBroker");
}
export function inspectCursorFakeBrokerCrashSourceProbe(..._args: unknown[]): never {
  throw new EditionUnavailableError("ee-cloud-runtime", "inspectCursorFakeBrokerCrashSourceProbe");
}
export function formatCursorFakeBrokerCrashPullDiagnostic(..._args: any[]): string {
  throw new EditionUnavailableError("ee-cloud-runtime", "formatCursorFakeBrokerCrashPullDiagnostic");
}
