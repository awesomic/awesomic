import { describe, expect, test } from "bun:test";
import type { ViteDevServer } from "vite";
import { connectDevBoundaryPlugin } from "../vite.config.ts";

describe("connect Vite boundary", () => {
  test("denies /api/mcp and adds consent anti-framing headers", () => {
    type Middleware = (
      req: { url?: string },
      res: { statusCode: number; setHeader(name: string, value: string): void; end(body?: string): void },
      next: () => void,
    ) => void;
    let middleware: Middleware | undefined;
    const plugin = connectDevBoundaryPlugin();
    const configure = plugin.configureServer as (server: ViteDevServer) => void;
    configure({
      middlewares: {
        use(handler: Middleware) {
          middleware = handler;
        },
      },
    } as unknown as ViteDevServer);
    if (!middleware) throw new Error("connect Vite middleware was not installed");

    let body = "";
    const headers = new Map<string, string>();
    const response = {
      statusCode: 200,
      setHeader(name: string, value: string) {
        headers.set(name, value);
      },
      end(value = "") {
        body = value;
      },
    };
    let nextCalls = 0;
    middleware({ url: "/api/mcp" }, response, () => {
      nextCalls += 1;
    });
    expect(response.statusCode).toBe(404);
    expect(body).toBe("Not found");
    expect(nextCalls).toBe(0);

    response.statusCode = 200;
    middleware({ url: "/api/mcp/" }, response, () => {
      nextCalls += 1;
    });
    expect(response.statusCode).toBe(404);
    expect(nextCalls).toBe(0);

    // The custom-apps API lives under /api/mcp/* and must pass through untouched.
    response.statusCode = 200;
    middleware({ url: "/api/mcp/servers" }, response, () => {
      nextCalls += 1;
    });
    expect(response.statusCode).toBe(200);
    expect(nextCalls).toBe(1);
    nextCalls = 0;

    response.statusCode = 200;
    middleware({ url: "/oauth/authorize?client_id=test" }, response, () => {
      nextCalls += 1;
    });
    expect(headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
    expect(headers.get("X-Frame-Options")).toBe("DENY");
    expect(headers.get("Cache-Control")).toBe("no-store");
    expect(nextCalls).toBe(1);
  });
});
