import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ARTIFACT_PATHS, createLogger } from "@/shared/index.ts";
import { capturePageScreenshot } from "@/tools/page-screenshot.ts";
import { OG_IMAGE_HEIGHT, OG_IMAGE_WIDTH, ogScreenshotArtifactPath } from "./og.ts";

const log = createLogger("og-screenshot");
const ARTIFACTS_DIR = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
const RETRY_COOLDOWN_MS = 10 * 60 * 1000;
const attempts = new Map<string, number>();

type CaptureFn = typeof capturePageScreenshot;

export function ogScreenshotAbsPath(sessionId: string, file: string): string {
  const rel = ogScreenshotArtifactPath(sessionId, file).replace(/^\/artifacts\//, "");
  return resolve(ARTIFACTS_DIR, rel);
}

export function ogScreenshotExists(sessionId: string, file: string): boolean {
  return existsSync(ogScreenshotAbsPath(sessionId, file));
}

export function isOgScreenshotFile(file: string): boolean {
  return file.toLowerCase().endsWith(".html");
}

/** The session's own file route: the only internal prefix its OG render may load. */
function sessionFilesPrefix(sessionId: string): string {
  const port = process.env.PORT || "3000";
  return `http://localhost:${port}/agent/sessions/${sessionId}/files/`;
}

export function scheduleOgScreenshot(
  sessionId: string,
  file: string,
  capture: CaptureFn = capturePageScreenshot,
): void {
  if (!sessionId || !isOgScreenshotFile(file)) return;
  const key = `${sessionId}:${file}`;
  const last = attempts.get(key) ?? 0;
  if (Date.now() - last < RETRY_COOLDOWN_MS) return;
  attempts.set(key, Date.now());

  const allowedInternalPrefix = sessionFilesPrefix(sessionId);
  capture(`${allowedInternalPrefix}${file}`, ogScreenshotAbsPath(sessionId, file), {
    allowedInternalPrefix,
    maxRetries: 2,
    viewport: { width: OG_IMAGE_WIDTH, height: OG_IMAGE_HEIGHT },
  })
    .then((ok) => {
      if (ok) {
        attempts.delete(key);
        log.info("og screenshot saved", { sessionId, file });
      }
    })
    .catch((err) => log.error("og screenshot failed", { sessionId, file, error: String(err) }));
}

export function resetOgScreenshotCooldown(): void {
  attempts.clear();
}
