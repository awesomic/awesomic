import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server as HttpServer } from "node:http";
import { extname, isAbsolute, relative, resolve } from "node:path";
import type { ServedLandingDependency } from "./landing-quality-receipt.ts";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

export interface LandingRuntimeServer {
  server: HttpServer;
  port: number;
  requests: ServedLandingDependency[];
}

/** Serve one landing bundle and inventory the exact same-origin bytes Chromium requested. */
export async function serveLandingDirectory(dir: string): Promise<LandingRuntimeServer> {
  return new Promise((settle, reject) => {
    const root = resolve(dir);
    const requests: ServedLandingDependency[] = [];
    const httpServer = createServer(async (req, res) => {
      const urlPath = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname).replace(/^\/+/, "");
      const filePath = resolve(root, urlPath);
      const rel = relative(root, filePath);

      if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
        requests.push({ requestPath: urlPath || ".", status: 403, sha256: null });
        res.writeHead(403);
        res.end();
        return;
      }

      try {
        const data = await readFile(filePath);
        const ext = extname(filePath).toLowerCase();
        requests.push({ requestPath: rel, status: 200, sha256: createHash("sha256").update(data).digest("hex") });
        res.writeHead(200, { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream" });
        res.end(data);
      } catch {
        requests.push({ requestPath: rel, status: 404, sha256: null });
        res.writeHead(404);
        res.end();
      }
    });

    httpServer.listen(0, "127.0.0.1", () => {
      const address = httpServer.address();
      if (address && typeof address === "object") {
        settle({ server: httpServer, port: address.port, requests });
      } else {
        httpServer.close();
        reject(new Error("Failed to start local landing runtime server"));
      }
    });
    httpServer.on("error", reject);
  });
}
