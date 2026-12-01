/**
 * Per-context forward proxy: the network-layer half of the browser egress
 * guard (see `egress-guard.ts`).
 *
 * A confined context sends all of its traffic here, loopback included:
 * Playwright forces `<-loopback>` into a context proxy's bypass list. That
 * covers channels no in-browser hook sees: speculation-rules prefetch,
 * SharedWorker and Worker traffic, WebSocketStream, fetchLater, worklet modules
 * and redirect hops. Each request or tunnel is checked against the capture's
 * policy here. The proxy then connects to the exact address it validated, so a
 * DNS answer that changes between check and connect (rebinding) cannot reach
 * an internal host.
 *
 * Plain HTTP arrives in absolute form, so the full URL is checked, including
 * the capture's own allowed artifact prefix. HTTPS and WebSocket arrive as
 * CONNECT tunnels, which carry only host and port. Bodies are streamed, never
 * buffered.
 */
import http from "node:http";
import net from "node:net";

/** Where the proxy may connect for one request: refused, or the validated host/address to dial. */
export type EgressTarget =
  | { readonly allow: false; readonly reason: string }
  | { readonly allow: true; readonly connectHost: string };

export interface EgressProxyOptions {
  /** Decide one request URL. A CONNECT tunnel is checked as `https://host:port/`. */
  resolveTarget(rawUrl: string): Promise<EgressTarget>;
  /** Once the capture is sealed, every new request and tunnel is refused. */
  isSealed(): boolean;
}

export interface EgressProxy {
  /** Proxy server for Playwright's `proxy.server` context option. */
  readonly server: string;
  close(): Promise<void>;
}

/** Headers that describe the client↔proxy hop and must not be forwarded upstream. */
const HOP_BY_HOP_HEADERS = [
  "proxy-connection",
  "proxy-authorization",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/**
 * The loopback address every egress proxy listens on. A Chromium launched with
 * `--host-resolver-rules` must leave this host resolvable, or the confined
 * context can never open its proxy socket (`ERR_PROXY_CONNECTION_FAILED`). That
 * leaves 127.0.0.1 resolvable for traffic outside the proxy too, so such a
 * browser must open every page through `openConfinedContext`.
 */
export const EGRESS_PROXY_HOST = "127.0.0.1";

const REFUSED_TUNNEL = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n";
const ESTABLISHED_TUNNEL = "HTTP/1.1 200 Connection Established\r\n\r\n";

function defaultPort(protocol: string): number {
  return protocol === "https:" || protocol === "wss:" ? 443 : 80;
}

/** `host:port` of a CONNECT line, IPv6 brackets kept so it is also a valid URL authority. */
function parseAuthority(authority: string): { host: string; port: number } | null {
  try {
    const url = new URL(`https://${authority}/`);
    const port = Number(url.port || "443");
    return Number.isInteger(port) && port > 0 && port <= 65_535 ? { host: url.hostname, port } : null;
  } catch {
    return null;
  }
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  const sockets = new Set<net.Socket>();
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };

  const refuse = (res: http.ServerResponse, reason: string) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(403, { "content-type": "text/plain", connection: "close" }).end(`Blocked: ${reason}`);
  };

  const server = http.createServer((req, res) => {
    // Registered before the async policy check, so a browser that drops the
    // request while it is being checked is noticed too.
    let clientGone = false;
    let onClientGone: () => void = () => {};
    const clientClosed = () => {
      clientGone = true;
      onClientGone();
    };
    req.socket.once("close", clientClosed);
    res.once("close", clientClosed);
    void (async () => {
      let target: URL;
      try {
        target = new URL(req.url ?? "");
      } catch {
        refuse(res, "not_a_proxy_request");
        return;
      }
      if (target.protocol !== "http:") {
        refuse(res, "scheme_not_allowed");
        return;
      }
      if (options.isSealed()) {
        refuse(res, "context_sealed");
        return;
      }
      const decision = await options.resolveTarget(target.href).catch(() => null);
      if (!decision?.allow) {
        refuse(res, decision?.reason ?? "decision_failed");
        return;
      }
      const headers = { ...req.headers };
      for (const name of HOP_BY_HOP_HEADERS) delete headers[name];
      const upstream = http.request(
        {
          host: stripBrackets(decision.connectHost),
          port: Number(target.port || defaultPort(target.protocol)),
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers,
          agent: false,
        },
        (upstreamRes) => {
          const responseHeaders = { ...upstreamRes.headers };
          for (const name of HOP_BY_HOP_HEADERS) delete responseHeaders[name];
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, responseHeaders);
          upstreamRes.pipe(res);
        },
      );
      // The upstream socket belongs to this proxy too: `close()` destroys it,
      // and so does the browser dropping its side of the request.
      upstream.on("socket", track);
      // Destroy the socket as well as the request: Bun's ClientRequest.destroy
      // alone does not close the upstream connection.
      const dropUpstream = () => {
        upstream.socket?.destroy();
        upstream.destroy();
      };
      if (clientGone) {
        dropUpstream();
        return;
      }
      onClientGone = dropUpstream;
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502, { connection: "close" }).end();
        else res.destroy();
      });
      // Bun stops reporting the client's disconnect once a finished request
      // body has been piped, so a bodiless request (almost every capture
      // request) just ends the upstream request instead.
      const contentLength = req.headers["content-length"];
      const hasBody =
        req.headers["transfer-encoding"] !== undefined || (contentLength !== undefined && contentLength !== "0");
      if (hasBody) req.pipe(upstream);
      else upstream.end();
    })();
  });

  server.on("connection", track);

  server.on("connect", (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    track(client);
    client.on("error", () => client.destroy());
    void (async () => {
      const authority = parseAuthority(req.url ?? "");
      const decision =
        authority && !options.isSealed() ? await options.resolveTarget(`https://${req.url}/`).catch(() => null) : null;
      if (!authority || !decision?.allow) {
        client.end(REFUSED_TUNNEL);
        return;
      }
      const upstream = net.connect({ host: stripBrackets(decision.connectHost), port: authority.port });
      track(upstream);
      upstream.on("error", () => {
        client.destroy();
        upstream.destroy();
      });
      upstream.once("connect", () => {
        client.write(ESTABLISHED_TUNNEL);
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      client.once("close", () => upstream.destroy());
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, EGRESS_PROXY_HOST, () => resolve());
  });
  const { port } = server.address() as net.AddressInfo;

  let closing: Promise<void> | null = null;
  return {
    server: `http://${EGRESS_PROXY_HOST}:${port}`,
    close() {
      closing ??= new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      });
      return closing;
    },
  };
}
