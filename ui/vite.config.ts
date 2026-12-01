import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin, type ProxyOptions } from "vite";
import { buildDownloadCatalogJson, DOWNLOAD_CATALOG_JSON_PATH } from "./src/lib/download-apps";
import { instanceUiDefaults } from "./src/lib/instance-ui-defaults";

function parseHosts(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((value) => typeof value === "string")
          .map((value) => value.trim())
          .filter(Boolean);
      }
    } catch {
      return [];
    }
  }

  return trimmed
    .split(",")
    .map((line) => line.trim())
    .filter(Boolean);
}

function loadAllowedHosts(envHosts: string | undefined, defaultHosts: string[]): string[] {
  const hosts = parseHosts(envHosts ?? "");
  return hosts.length > 0 ? hosts : defaultHosts;
}

function getGitCommitSha(): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function appBuildMetadata(buildId: string): Plugin {
  return {
    name: "app-build-metadata",
    transformIndexHtml: {
      order: "pre",
      handler: () => [
        {
          tag: "meta",
          attrs: { name: "awesomic-build-id", content: buildId },
          injectTo: "head",
        },
      ],
    },
  };
}

// Publishes the app-download catalog as a static JSON file next to index.html.
export function downloadCatalogJson(): Plugin {
  const fileName = DOWNLOAD_CATALOG_JSON_PATH.slice(1);
  return {
    name: "download-catalog-json",
    configureServer(server) {
      server.middlewares.use(DOWNLOAD_CATALOG_JSON_PATH, (_req, res) => {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(buildDownloadCatalogJson());
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName, source: buildDownloadCatalogJson() });
    },
  };
}

const CHUNK_UPLOAD_RE = /^\/api\/files\/[^/]+\/upload-chunks\/\d+$/;
export const CHUNK_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;

/** Mirrors the production Caddy boundary for hosted MCP and consent routes. */
export function connectDevBoundaryPlugin(): Plugin {
  return {
    name: "connect-dev-boundary",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? "").split("?", 1)[0] ?? "";
        // Exact path only: /api/mcp/* is the existing custom-apps API.
        if (pathname === "/api/mcp" || pathname === "/api/mcp/") {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        if (pathname.startsWith("/oauth/")) {
          res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
          res.setHeader("X-Frame-Options", "DENY");
          res.setHeader("Cache-Control", "no-store");
        }
        next();
      });
    },
  };
}

// Dev-only: Vite's proxy deadlocks streaming PUT bodies past ~2MB, so buffer the signed upload and forward it whole.
export function uploadPassthroughHeaders(
  source: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ["authorization", "content-type", "content-length", "x-upload-offset", "x-chunk-sha256"]) {
    const value = source[name];
    if (typeof value === "string") headers[name] = value;
  }
  return headers;
}

export function devLargeUploadPassthrough(apiPort: string): Plugin {
  return {
    name: "dev-large-upload-passthrough",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathOnly = (req.url ?? "").split("?")[0];
        if (req.method !== "PUT" || !CHUNK_UPLOAD_RE.test(pathOnly)) return next();
        const isChunkUpload = CHUNK_UPLOAD_RE.test(pathOnly);
        const rawLength = req.headers["content-length"];
        let declaredLength: number | undefined;
        if (isChunkUpload && rawLength !== undefined) {
          if (typeof rawLength !== "string" || !/^\d+$/.test(rawLength)) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: "invalid_content_length" }));
            req.resume();
            return;
          }
          declaredLength = Number(rawLength);
          if (!Number.isSafeInteger(declaredLength) || declaredLength > CHUNK_UPLOAD_MAX_BYTES) {
            res.statusCode = 413;
            res.end(JSON.stringify({ error: "chunk_too_large" }));
            req.resume();
            return;
          }
        }
        const chunks: Buffer[] = [];
        let receivedBytes = 0;
        let rejected = false;
        req.on("data", (chunk) => {
          if (rejected) return;
          const buffer = chunk as Buffer;
          receivedBytes += buffer.byteLength;
          if (isChunkUpload && receivedBytes > CHUNK_UPLOAD_MAX_BYTES) {
            rejected = true;
            chunks.length = 0;
            res.statusCode = 413;
            res.end(JSON.stringify({ error: "chunk_too_large" }));
            req.resume();
            return;
          }
          chunks.push(buffer);
        });
        req.on("error", () => {
          if (rejected) return;
          res.statusCode = 400;
          res.end();
        });
        req.on("end", () => {
          if (rejected) return;
          if (isChunkUpload && declaredLength !== undefined && receivedBytes !== declaredLength) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: "content_length_mismatch" }));
            return;
          }
          const body = Buffer.concat(chunks);
          const headers = uploadPassthroughHeaders(req.headers);
          const target = `http://localhost:${apiPort}${(req.url ?? "").replace(/^\/api/, "")}`;
          fetch(target, { method: "PUT", headers, body })
            .then(async (upstream) => {
              res.statusCode = upstream.status;
              upstream.headers.forEach((value, key) => {
                if (key !== "content-encoding" && key !== "transfer-encoding" && key !== "content-length") {
                  res.setHeader(key, value);
                }
              });
              res.end(Buffer.from(await upstream.arrayBuffer()));
            })
            .catch((err) => {
              res.statusCode = 502;
              res.end(JSON.stringify({ error: "dev_upload_passthrough_failed", detail: String(err) }));
            });
        });
      });
    },
  };
}

/**
 * A refused /api proxy request otherwise surfaces only as a failed fetch in the
 * browser, so the real cause — Vite proxying to a port no worker listens on —
 * stays invisible. Name it once per dev server, in the terminal that owns the
 * misconfiguration.
 */
function apiProxyErrorReporter(apiPort: string): NonNullable<ProxyOptions["configure"]> {
  return (proxy) => {
    let reported = false;
    proxy.on("error", (error) => {
      if (reported || (error as { code?: string }).code !== "ECONNREFUSED") return;
      reported = true;
      console.error(
        [
          "",
          `  /api proxy target http://localhost:${apiPort} refused the connection.`,
          "  Nothing is listening there, so every API call from the app will fail.",
          "",
          "  Start the stack with `bun run dev` from the repo root: it exports",
          "  VITE_API_PORT from worker-engine/.env PORT. Running Vite on its own",
          "  leaves ui/.env's VITE_API_PORT, which is the Docker Compose port.",
          "",
        ].join("\n"),
      );
    });
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const allowedHosts = loadAllowedHosts(env.VITE_ALLOWED_HOSTS, [instanceUiDefaults.localDevHost]);
  const port = Number.parseInt(env.VITE_PORT || "5173", 10);
  const host = env.VITE_HOST?.trim() || instanceUiDefaults.localDevHost;
  // Two launch paths disagree on this port by design: `bun run dev` exports
  // VITE_API_PORT from worker-engine/.env PORT, while ui/.env carries the
  // Compose port from .env WORKER_PORT. Starting Vite on its own keeps ui/.env's
  // value, and nothing listens there — see apiProxyErrorReporter.
  const apiPort = env.VITE_API_PORT || "3103";
  const shouldUploadSentrySourcemaps = Boolean(env.SENTRY_AUTH_TOKEN) && env.SENTRY_UPLOAD_SOURCEMAPS !== "false";
  // Upload target: the instance's pinned Sentry organisation, else the build env's `SENTRY_ORG`; the project
  // from the build env, else the instance's fallback (instance-ui-defaults.ts).
  const sentryOrg = instanceUiDefaults.sentryOrg ?? (env.SENTRY_ORG || undefined);
  const sentryProject = env.SENTRY_PROJECT || env.VITE_SENTRY_PROJECT || instanceUiDefaults.sentryProject || undefined;
  const gitCommitSha = getGitCommitSha();
  const sentryRelease = env.SENTRY_RELEASE || env.VITE_SENTRY_RELEASE || gitCommitSha;
  const appBuildId = env.VITE_APP_BUILD_ID?.trim() || `${sentryRelease || "build"}-${randomUUID()}`;

  return {
    plugins: [
      connectDevBoundaryPlugin(),
      devLargeUploadPassthrough(apiPort),
      appBuildMetadata(appBuildId),
      downloadCatalogJson(),
      react(),
      tailwindcss(),
      shouldUploadSentrySourcemaps &&
        sentryVitePlugin({
          org: sentryOrg,
          project: sentryProject,
          authToken: env.SENTRY_AUTH_TOKEN,
          release: {
            name: sentryRelease,
          },
          sourcemaps: {
            filesToDeleteAfterUpload: ["dist/**/*.map"],
          },
        }),
    ],
    define: {
      "import.meta.env.VITE_SENTRY_RELEASE": JSON.stringify(sentryRelease ?? ""),
      "import.meta.env.VITE_APP_BUILD_ID": JSON.stringify(appBuildId),
    },
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
      },
    },
    build: {
      sourcemap: shouldUploadSentrySourcemaps,
      rollupOptions: {
        output: {
          // Only chunk genuinely-eager vendor (react is in the entry's static
          // graph) for cross-deploy caching. Do NOT manually chunk recharts /
          // marked / dompurify: they are reached only through lazy routes, and
          // forcing them into a manual chunk hoists them into the entry's
          // preload set (Vite pitfall), defeating the route-split. Left alone,
          // Rollup keeps them in the async chunks that dynamically import them.
          manualChunks: {
            "react-vendor": ["react", "react-dom", "react-router-dom"],
          },
        },
      },
    },
    server: {
      host,
      allowedHosts,
      strictPort: true,
      port,
      proxy: {
        "/mcp": { target: `http://localhost:${apiPort}`, changeOrigin: true },
        "/.well-known/oauth-protected-resource": { target: `http://localhost:${apiPort}`, changeOrigin: true },
        "/.well-known/oauth-authorization-server": { target: `http://localhost:${apiPort}`, changeOrigin: true },
        // Published Sites on path links (`/s/<slug>/`, used when no Site wildcard domain is set up).
        // The original Host stays: the worker checks private-site sign-in grants against it.
        "^/s/": { target: `http://localhost:${apiPort}` },
        "/api": {
          target: `http://localhost:${apiPort}`,
          changeOrigin: true,
          // The in-app browser streams each tab over a WebSocket on /api (Caddy proxies it in production).
          ws: true,
          rewrite: (path) => path.replace(/^\/api/, ""),
          configure: apiProxyErrorReporter(apiPort),
        },
      },
    },
  };
});
