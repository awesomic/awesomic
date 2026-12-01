/**
 * In-sandbox `browse_url` client for the host `/proxy/browse` broker. Product
 * sandboxes have full public egress, so direct Playwright also works; the broker
 * remains the preferred path when configured because it keeps host-side SSRF
 * guards. The client persists returned artifacts into the local save_dir and
 * rewrites host temp paths so the agent reads them where it expects.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import { isBrokerResponseFailure, parseBrokerResponseBody } from "../broker-response.ts";
import type { BrowseToolResult, BrowseUrlInput } from "./browse-core.ts";

/** Keep the sandbox-side wait below the public tunnel's response deadline. */
export const BROWSE_BROKER_CLIENT_TIMEOUT_MS = 85_000;

interface BrokerResponse {
  result: BrowseToolResult;
  files: Array<{ name: string; base64: string }>;
  tempDir: string;
}

export function browseBrokerErrorResult(message: string): BrowseToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
}

export type BrowseTransport =
  | { kind: "broker"; brokerUrl: string; brokerToken: string }
  | { kind: "direct" }
  | { kind: "configuration_error"; message: string };

/**
 * Choose the browse route. Prefer the host broker when both URL and token are
 * present (SSRF-guarded). Otherwise use direct Playwright — product sandboxes
 * have full public egress. `brokerRequired` is an opt-in fail-closed mode for
 * callers that intentionally disallow direct navigation.
 */
export function resolveBrowseTransport(input: {
  brokerUrl?: string | null;
  brokerToken?: string | null;
  brokerRequired?: boolean;
}): BrowseTransport {
  const brokerUrl = input.brokerUrl?.trim() ?? "";
  const brokerToken = input.brokerToken?.trim() ?? "";
  if (brokerUrl && brokerToken) return { kind: "broker", brokerUrl, brokerToken };
  if (input.brokerRequired) {
    return {
      kind: "configuration_error",
      message:
        "BROWSER_BROKER_CONFIGURATION_MISSING: this caller requires the host browser broker, but the broker URL or scoped token is missing.",
    };
  }
  return { kind: "direct" };
}

export async function browseViaBroker(
  input: BrowseUrlInput,
  brokerUrl: string,
  token: string,
  options: { timeoutMs?: number; sessionId?: string | null } = {},
): Promise<BrowseToolResult> {
  let res: Response;
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    Math.max(1, options.timeoutMs ?? BROWSE_BROKER_CLIENT_TIMEOUT_MS),
  );
  try {
    res = await fetch(brokerUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...runtimeProxySessionHeaders(options.sessionId),
      },
      body: JSON.stringify({ url: input.url, viewport: input.viewport, save_dir: input.saveDir }),
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      return browseBrokerErrorResult(
        "BROWSER_BROKER_TIMEOUT: the host stopped waiting before the public tunnel could return a 524. Use one browse_url call for the reference page; it is not a raw asset downloader.",
      );
    }
    return browseBrokerErrorResult(`browse broker unreachable: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timeout);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    if (res.status === 504) {
      return browseBrokerErrorResult(
        "BROWSER_BROKER_TIMEOUT: the host stopped a slow browser operation before the public tunnel timed out. Use one browse_url call for the reference page; it is not a raw asset downloader.",
      );
    }
    // The failure's message already names the status.
    const failure = parseBrokerResponseBody(res, body);
    return browseBrokerErrorResult(
      isBrokerResponseFailure(failure)
        ? `browse broker: ${failure.message}`
        : `browse broker ${res.status}: ${body.slice(0, 200)}`,
    );
  }
  const parsed = parseBrokerResponseBody(res, await res.text().catch(() => ""));
  if (isBrokerResponseFailure(parsed)) return browseBrokerErrorResult(`browse broker: ${parsed.message}`);
  const payload = parsed as BrokerResponse | null;
  if (!payload || typeof payload !== "object" || !payload.result) {
    return browseBrokerErrorResult("browse broker returned an unexpected payload");
  }

  let result = payload.result;
  if (input.saveDir && Array.isArray(payload.files) && payload.files.length > 0) {
    await mkdir(input.saveDir, { recursive: true });
    for (const f of payload.files) {
      if (!f || typeof f.name !== "string" || typeof f.base64 !== "string") continue;
      // basename only — defend against a malformed/hostile file name escaping save_dir.
      const safeName = f.name.replace(/[/\\]/g, "_");
      await writeFile(join(input.saveDir, safeName), Buffer.from(f.base64, "base64"));
    }
    // The result's saved_files point at the host temp dir; rewrite to the local save_dir.
    if (payload.tempDir) {
      const localDir = input.saveDir.replace(/\/+$/, "");
      result = JSON.parse(JSON.stringify(result).split(payload.tempDir).join(localDir)) as BrowseToolResult;
    }
  }
  return result;
}
