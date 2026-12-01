import { fileURLToPath } from "node:url";

export type CodexCliEntrypointResolver = () => string;

export function defaultCodexCliEntrypoint(): string {
  return fileURLToPath(import.meta.resolve("@openai/codex/bin/codex.js"));
}

export function resolveCodexCliCommand(
  override: string | undefined,
  resolveCliEntrypoint: CodexCliEntrypointResolver = defaultCodexCliEntrypoint,
): string[] {
  return override === undefined ? [process.execPath, resolveCliEntrypoint()] : [override];
}
