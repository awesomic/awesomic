import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { instanceDefaults } from "../shared/instance-defaults";
import { DOCS_BUNDLE_PATHS, DOCS_SEARCH_SCRIPT, type DocsBundlePath } from "./render";

/** The local dev host: the parent of the local-dev site domain (`instance-defaults.ts`), else localhost. */
export const DOCS_LOCAL_HOST = instanceDefaults.localSiteBaseDomain.split(".").slice(1).join(".") || "localhost";
/** The Caddy site address of the Studio app hosts: the first over HTTPS, the rest plain HTTP behind the edge. */
export const DOCS_CADDY_PRIMARY_HOST = instanceDefaults.appOriginHosts
  .map((host, index) => (index === 0 ? host : `http://${host}`))
  .join(" ");
export const DOCS_PREVIEW_PORT_OFFSET = 5;
export const DOCS_PREVIEW_DEFAULT_PORT = 4173;
export const DOCS_NOT_FOUND_BODY = "Documentation page not found";

const DOCS_SCRIPT_SHA256 = createHash("sha256").update(DOCS_SEARCH_SCRIPT).digest("base64");

export const DOCS_CONTENT_SECURITY_POLICY =
  `default-src 'none'; script-src 'sha256-${DOCS_SCRIPT_SHA256}'; style-src 'self'; connect-src 'none'; ` +
  `img-src 'none'; font-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'; ` +
  `frame-src 'none'; frame-ancestors 'none'`;

export const DOCS_SECURITY_HEADERS = {
  "Content-Security-Policy": DOCS_CONTENT_SECURITY_POLICY,
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
} as const;

function previewPath(bundlePath: string): string {
  if (bundlePath === "docs/index.html") return "/docs";
  if (bundlePath.startsWith("docs/capabilities/") && bundlePath.endsWith(".html")) {
    return `/${bundlePath.slice(0, -".html".length)}`;
  }
  if (bundlePath === "docs/changelog.html") return "/docs/changelog";
  return `/${bundlePath}`;
}

function previewContentType(bundlePath: string): string {
  if (bundlePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (bundlePath.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (bundlePath.endsWith(".json")) return "application/json; charset=utf-8";
  if (bundlePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (bundlePath.endsWith(".txt")) return "text/plain; charset=utf-8";
  throw new Error("DOCS_PREVIEW_ROUTE_TABLE_INVALID");
}

export const DOCS_ROUTE_TABLE = DOCS_BUNDLE_PATHS.map((bundlePath) => ({
  path: previewPath(bundlePath),
  bundlePath,
  contentType: previewContentType(bundlePath),
})) satisfies readonly {
  path: string;
  bundlePath: DocsBundlePath;
  contentType: string;
}[];

type PreviewRoute =
  | { kind: "file"; bundlePath: DocsBundlePath; contentType: string }
  | { kind: "redirect"; location: "/docs" }
  | { kind: "not-found" };

export type ResolveDocsPreviewRouteInput = {
  host: string;
  method: string;
  rawPath: string;
};

export type DocsPreviewHandlerOptions = {
  repoRoot: string;
  port: number;
};

export type RunningDocsPreviewServer = {
  port: number;
  server: Server;
  url: string;
};

function assertRouteTableMatchesBundle(): void {
  if (
    DOCS_ROUTE_TABLE.length !== DOCS_BUNDLE_PATHS.length ||
    DOCS_ROUTE_TABLE.some(({ bundlePath }, index) => bundlePath !== DOCS_BUNDLE_PATHS[index])
  ) {
    throw new Error("DOCS_PREVIEW_ROUTE_TABLE_INVALID");
  }
}

assertRouteTableMatchesBundle();

function isUnsafeRawPath(rawPath: string): boolean {
  if (!rawPath.startsWith("/") || rawPath.includes("%") || rawPath.includes("\\")) return true;
  return rawPath.split("/").some((segment) => segment === "." || segment === "..");
}

export function resolveDocsPreviewRoute(input: ResolveDocsPreviewRouteInput): PreviewRoute {
  if (input.method !== "GET" && input.method !== "HEAD") return { kind: "not-found" };
  if (input.host !== input.host.toLowerCase() || isUnsafeRawPath(input.rawPath)) return { kind: "not-found" };
  if (input.rawPath === "/docs/") return { kind: "redirect", location: "/docs" };
  const route = DOCS_ROUTE_TABLE.find(({ path }) => path === input.rawPath);
  if (!route) return { kind: "not-found" };
  return { kind: "file", bundlePath: route.bundlePath, contentType: route.contentType };
}

function rawPathFromRequestUrl(requestUrl: string): string {
  const schemeEnd = requestUrl.indexOf("://");
  const authorityStart = schemeEnd < 0 ? 0 : schemeEnd + 3;
  const pathStart = requestUrl.indexOf("/", authorityStart);
  if (pathStart < 0) return "/";
  const queryStart = requestUrl.indexOf("?", pathStart);
  const fragmentStart = requestUrl.indexOf("#", pathStart);
  const pathEnd = [queryStart, fragmentStart]
    .filter((index) => index >= 0)
    .reduce((left, right) => Math.min(left, right), requestUrl.length);
  return requestUrl.slice(pathStart, pathEnd);
}

function responseHeaders(contentType: string, contentLength: number): Headers {
  return new Headers({
    ...DOCS_SECURITY_HEADERS,
    "Content-Length": String(contentLength),
    "Content-Type": contentType,
  });
}

function notFoundResponse(method: string): Response {
  const bytes = Buffer.from(DOCS_NOT_FOUND_BODY);
  return new Response(method === "HEAD" ? null : bytes, {
    status: 404,
    headers: responseHeaders("text/plain; charset=utf-8", bytes.byteLength),
  });
}

function safeRepoRoot(repoRoot: string): string {
  const root = resolve(repoRoot);
  if (!root || root === sep) throw new Error("DOCS_PREVIEW_ROOT_INVALID");
  return root;
}

async function buildDocsPreviewResponse(
  options: DocsPreviewHandlerOptions,
  request: ResolveDocsPreviewRouteInput,
): Promise<Response> {
  if (request.host !== `${DOCS_LOCAL_HOST}:${options.port}`) return notFoundResponse(request.method);
  const route = resolveDocsPreviewRoute(request);
  if (route.kind === "not-found") return notFoundResponse(request.method);
  if (route.kind === "redirect") {
    return new Response(null, {
      status: 308,
      headers: {
        ...DOCS_SECURITY_HEADERS,
        "Content-Length": "0",
        "Content-Type": "text/plain; charset=utf-8",
        Location: route.location,
      },
    });
  }
  try {
    const bytes = await readFile(resolve(options.repoRoot, "ui/public", route.bundlePath));
    return new Response(request.method === "HEAD" ? null : bytes, {
      status: 200,
      headers: responseHeaders(route.contentType, bytes.byteLength),
    });
  } catch {
    return notFoundResponse(request.method);
  }
}

export function createDocsPreviewHandler(options: DocsPreviewHandlerOptions): (request: Request) => Promise<Response> {
  const safeOptions = { repoRoot: safeRepoRoot(options.repoRoot), port: options.port };
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const host = request.headers.get("host") ?? url.host;
    if (url.host !== `${DOCS_LOCAL_HOST}:${options.port}`) return notFoundResponse(request.method);
    return buildDocsPreviewResponse(safeOptions, {
      host,
      method: request.method,
      rawPath: rawPathFromRequestUrl(request.url),
    });
  };
}

function parsePort(value: string | undefined): number | undefined {
  if (value === undefined || value.length === 0) return undefined;
  if (!/^\d+$/u.test(value)) throw new Error("DOCS_PREVIEW_PORT_INVALID");
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("DOCS_PREVIEW_PORT_INVALID");
  }
  return port;
}

export function docsPreviewPortFromEnv(env: Record<string, string | undefined>): number {
  const explicitPort = parsePort(env.DOCS_PREVIEW_PORT);
  if (explicitPort !== undefined) return explicitPort;
  const conductorPort = parsePort(env.CONDUCTOR_PORT);
  if (conductorPort === undefined) return DOCS_PREVIEW_DEFAULT_PORT;
  return parsePort(String(conductorPort + DOCS_PREVIEW_PORT_OFFSET)) ?? DOCS_PREVIEW_DEFAULT_PORT;
}

export function docsPreviewUrl(port: number): string {
  return `http://${DOCS_LOCAL_HOST}:${port}/docs`;
}

export async function startDocsPreviewServer(options: DocsPreviewHandlerOptions): Promise<RunningDocsPreviewServer> {
  const repoRoot = safeRepoRoot(options.repoRoot);
  let activePort = options.port;
  const server = createServer(
    { maxHeaderSize: 8 * 1024, requireHostHeader: true, shouldUpgradeCallback: () => false },
    async (request, response) => {
      const connectionTokens = request.headers.connection?.split(",").map((token) => token.trim().toLowerCase()) ?? [];
      const method =
        request.headers.upgrade !== undefined || connectionTokens.includes("upgrade")
          ? "UPGRADE"
          : (request.method ?? "");
      const rawTarget = request.url ?? "/";
      const rawPath = rawTarget.split(/[?#]/u, 1)[0] ?? "/";
      const previewResponse = await buildDocsPreviewResponse(
        { repoRoot, port: activePort },
        {
          host: request.headers.host ?? "",
          method,
          rawPath,
        },
      );
      response.statusCode = previewResponse.status;
      previewResponse.headers.forEach((value, name) => {
        response.setHeader(name, value);
      });
      response.setHeader("Connection", "close");
      if (method === "HEAD" || previewResponse.body === null) {
        response.end();
        return;
      }
      response.end(Buffer.from(await previewResponse.arrayBuffer()));
    },
  );
  server.on("connect", (_request, socket) => {
    const bytes = Buffer.from(DOCS_NOT_FOUND_BODY);
    const headers = responseHeaders("text/plain; charset=utf-8", bytes.byteLength);
    const headerLines = ["HTTP/1.1 404 Not Found"];
    headers.forEach((value, name) => {
      headerLines.push(`${name}: ${value}`);
    });
    headerLines.push("Connection: close", "", "");
    const closeTimeout = setTimeout(() => socket.destroy(), 1_000);
    socket.once("close", () => clearTimeout(closeTimeout));
    socket.once("error", () => socket.destroy());
    socket.end(Buffer.concat([Buffer.from(headerLines.join("\r\n")), bytes]));
  });
  server.on("upgrade", (_request, socket) => {
    socket.once("error", () => socket.destroy());
    socket.destroy();
  });
  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 1;
  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options.port, "127.0.0.1");
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("DOCS_PREVIEW_LISTEN_FAILED");
  }
  activePort = address.port;
  return { port: activePort, server, url: docsPreviewUrl(activePort) };
}

if (import.meta.main) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const port = docsPreviewPortFromEnv(process.env);
  const preview = await startDocsPreviewServer({ repoRoot, port });
  console.log(`Studio Docs preview: ${preview.url}`);
}
