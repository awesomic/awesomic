export interface RuntimeLogLineKeyInput {
  ts: string;
  stream: string;
}

export function runtimeLogLineKey(line: RuntimeLogLineKeyInput, index: number): string {
  return `${index}-${line.ts}-${line.stream}`;
}

export interface DevServerRestartRequiredInput {
  state: string;
  /** Command the running app was started with. */
  command: string;
  /** Command currently configured on disk (applies on next start). */
  configuredCommand: string;
  /** Install command the running app was started with. Omit to ignore install edits. */
  installCommand?: string | null;
  /** Install command currently configured on disk (applies on next start). */
  configuredInstallCommand?: string | null;
}

/** True when an edited run/install command has not been picked up by the running app yet. */
export function devServerRestartRequired(input: DevServerRestartRequiredInput): boolean {
  if (input.state !== "running") return false;
  if (input.command !== input.configuredCommand) return true;
  return input.installCommand !== undefined && input.installCommand !== (input.configuredInstallCommand ?? null);
}
