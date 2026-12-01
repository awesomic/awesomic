/**
 * Browser host entry: one root process per project VM, started by the worker
 * with the host key in its environment (never argv). The key is copied into
 * memory and removed from `process.env` before anything else runs, so no
 * child can inherit it. Bundled with `Bun.build` into one file; it imports
 * nothing from the worker but the shared contract, the ticket format
 * (`browser/ticket-format.ts`) and the URL redactor (`shared/redact-url-secrets.ts`),
 * as `__tests__/imports.test.ts` enforces.
 */
import { isBrowserUuid } from "@/shared/browser-contract.ts";
import { BrowserHost } from "./host.ts";
import { startHostServer } from "./server.ts";
import { removePidfile, writeChromePolicy, writePidfile } from "./system-files.ts";

function takeEnv(name: string): string {
  const value = process.env[name] ?? "";
  delete process.env[name];
  return value;
}

const keyText = takeEnv("BROWSER_HOST_KEY");
const hostSessionId = takeEnv("BROWSER_HOST_SESSION_ID");
const projectId = takeEnv("BROWSER_HOST_PROJECT_ID");

const key = Buffer.from(keyText, "base64url");
if (key.length !== 32 || !isBrowserUuid(projectId) || projectId !== projectId.toLowerCase() || !hostSessionId) {
  console.error("browser-host: missing or invalid start environment");
  process.exit(64);
}
if (process.getuid?.() !== 0) {
  console.error("browser-host: must run as root");
  process.exit(64);
}

try {
  // Before any Chrome starts: every browser on this VM runs under the managed policy.
  writeChromePolicy();
  writePidfile();
} catch (error) {
  console.error("browser-host: could not write its system files", error instanceof Error ? error.message : "unknown");
  process.exit(70);
}

const host = new BrowserHost(projectId);
host.listen();
const server = startHostServer({ host, key, projectId, hostSessionId });
console.log(`browser-host: listening on ${server.port}`);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server.stop(true);
  await host.stopAll();
  removePidfile();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
