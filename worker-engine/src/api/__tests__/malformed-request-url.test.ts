import { describe, expect, it } from "bun:test";
import net from "node:net";
import {
  MALFORMED_REQUEST_URL_STATUS,
  malformedRequestUrlResponse,
  parseRequestUrl,
} from "../malformed-request-url.ts";

function sendRawRequest(port: number, requestLine: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let response = "";
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("raw socket request timed out"));
    }, 2_000);

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${requestLine}\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk: string) => {
      response += chunk;
    });
    socket.on("end", () => {
      clearTimeout(timeout);
      resolve(response);
    });
    socket.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

/** The status line and the body the guard writes, not just any 400 from Bun's parser. */
function expectGuardRejection(rawResponse: string): void {
  expect(rawResponse.split("\r\n", 1)[0]).toContain(" 400 ");
  const body = rawResponse.slice(rawResponse.indexOf("\r\n\r\n") + 4);
  expect(JSON.parse(body)).toMatchObject({ code: "MALFORMED_REQUEST_URL" });
}

describe("malformed request URL guard", () => {
  it("parses valid absolute URLs and rejects unresolvable targets", () => {
    expect(parseRequestUrl("1.1.1.1:80")).toBeNull();
    // The opaque authority-form target parses with `example.com:` as its scheme.
    expect(parseRequestUrl("example.com:443")).toBeNull();
    expect(parseRequestUrl("javascript:alert(1)")).toBeNull();
    expect(parseRequestUrl("data:text/html,x")).toBeNull();
    expect(parseRequestUrl("file:///etc/passwd")).toBeNull();
    expect(parseRequestUrl("http://[::1")).toBeNull();
    expect(parseRequestUrl("")).toBeNull();

    const percentEscape = parseRequestUrl("http://127.0.0.1:3000/%zz");
    expect(percentEscape?.pathname).toBe("/%zz");

    const secureHealth = parseRequestUrl("https://127.0.0.1:3000/health");
    expect(secureHealth).toBeInstanceOf(URL);
    expect(secureHealth?.pathname).toBe("/health");

    const health = parseRequestUrl("http://127.0.0.1:3000/health?a=1");
    expect(health?.pathname).toBe("/health");
    expect(health?.search).toBe("?a=1");
  });

  it("never throws for hostile input", () => {
    const hostileInputs = [
      "\u0000",
      " ",
      "1.1.1.1:80",
      "http://[",
      "http://[::1",
      "http://%",
      "http://evil.example/%zz",
      "CONNECT 1.1.1.1:80",
      "\n\r\n",
      "javascript:alert(1)",
      "//",
      ":",
      "http://:80",
      "\t/path",
    ];
    for (const input of hostileInputs) {
      let parsed: URL | null = null;
      expect(() => {
        parsed = parseRequestUrl(input);
      }).not.toThrow();
      const parsedValue = parsed as URL | null;
      expect(parsedValue === null || parsedValue instanceof URL).toBe(true);
    }
  });

  it("returns the fixed quiet JSON response", async () => {
    const response = malformedRequestUrlResponse();
    expect(response.status).toBe(MALFORMED_REQUEST_URL_STATUS);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(response.headers.has("Set-Cookie")).toBe(false);
    expect(response.headers.has("x-request-id")).toBe(false);
    const body = await response.text();
    const parsedBody = JSON.parse(body) as Record<string, unknown>;
    expect(parsedBody).toEqual({
      error: "BadRequest",
      code: "MALFORMED_REQUEST_URL",
      message: "Malformed request URL",
      statusCode: 400,
    });
    expect(Object.keys(parsedBody)).toHaveLength(4);
    expect(body).not.toContain("1.1.1.1");
  });

  it("guards before preflight and dispatch on a real Bun server", async () => {
    let preflightCalls = 0;
    let dispatchCalls = 0;
    let errorCalls = 0;
    const dispatchedUrls: string[] = [];
    // The Bun.serve in the last test is a deliberate ORDER REPLICA of
    // `src/api/server.ts`'s `fetch` prologue, not the product server (importing
    // `server.ts` would pull the whole app graph and need pg/redis/env).
    // The same malformed targets were additionally driven through the REAL
    // `createServer()` by a one-off raw-socket proof; this replica is the
    // committed regression guard for the ordering the prologue must keep.
    const server = Bun.serve({
      port: 0,
      fetch(req: Request): Response {
        const url = parseRequestUrl(req.url);
        if (!url) return malformedRequestUrlResponse();
        if (req.method === "OPTIONS") {
          preflightCalls += 1;
          return new Response(null, { status: 204 });
        }
        dispatchCalls += 1;
        dispatchedUrls.push(req.url);
        return new Response("dispatch");
      },
      error(): Response {
        errorCalls += 1;
        return new Response("error", { status: 500 });
      },
    });
    if (server.port === undefined) {
      server.stop(true);
      throw new Error("test server did not bind a port");
    }

    try {
      const malformedResponse = await sendRawRequest(server.port, "CONNECT 1.1.1.1:80 HTTP/1.1");
      expectGuardRejection(malformedResponse);
      expect(preflightCalls).toBe(0);
      expect(dispatchCalls).toBe(0);
      expect(errorCalls).toBe(0);

      const secondMalformedResponse = await sendRawRequest(server.port, "CONNECT example.com:443 HTTP/1.1");
      expectGuardRejection(secondMalformedResponse);
      expect(preflightCalls).toBe(0);
      expect(dispatchCalls).toBe(0);
      expect(errorCalls).toBe(0);

      // A malformed absolute-form target never reaches preflight or the error
      // hook, and never dispatches with its own authority. How it gets there
      // depends on the Bun version: Bun 1.3.9 hands `http://[::1` to the fetch
      // handler unchanged and the guard answers 400; Bun 1.4.0 rewrites the
      // authority to the local server and dispatches it.
      const absoluteResponse = await sendRawRequest(server.port, "GET http://[::1 HTTP/1.1");
      expect(preflightCalls).toBe(0);
      expect(errorCalls).toBe(0);
      if (dispatchCalls === 0) {
        expectGuardRejection(absoluteResponse);
      } else {
        expect(dispatchCalls).toBe(1);
        expect(absoluteResponse.split("\r\n", 1)[0]).toContain(" 200 ");
        expect(new URL(dispatchedUrls[0] ?? "").host).toBe(`127.0.0.1:${server.port}`);
      }
      const dispatchesBeforeHealth = dispatchCalls;

      const optionsResponse = await sendRawRequest(server.port, "OPTIONS /health HTTP/1.1");
      expect(optionsResponse.split("\r\n", 1)[0]).toContain(" 204 ");
      expect(preflightCalls).toBe(1);

      const healthResponse = await sendRawRequest(server.port, "GET /health HTTP/1.1");
      expect(healthResponse.split("\r\n", 1)[0]).toContain(" 200 ");
      expect(dispatchCalls).toBe(dispatchesBeforeHealth + 1);
    } finally {
      server.stop(true);
    }
  });
});
