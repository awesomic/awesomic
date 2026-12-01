import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  brokerNoAnswerMessage,
  describeBrokerResponseFailure,
  isBrokerResponseFailure,
  parseBrokerResponseBody,
  readableResponseBody,
} from "../broker-response.ts";

const headers = (contentType?: string): Headers => new Headers(contentType ? { "content-type": contentType } : {});

describe("a non-JSON upstream body is named, not pasted", () => {
  test("a gateway HTML page says so, with the status that produced it", () => {
    // The production case: 1-8 tool results a day where the host answered with
    // a gateway error page. The old text was 200 characters of markup, which
    // told nobody whether the host was down, rate limited, or the wrong host.
    const body = parseBrokerResponseBody(
      { status: 502, headers: headers("text/html; charset=utf-8") },
      "<!DOCTYPE html><html><body>502 Bad Gateway</body></html>",
    );

    expect(isBrokerResponseFailure(body)).toBe(true);
    expect(body).toMatchObject({
      error: "bad_broker_response",
      status: 502,
      content_type: "text/html; charset=utf-8",
    });
    expect((body as { message: string }).message).toContain("HTTP 502");
    expect((body as { message: string }).message).toContain("an HTML page");
    expect((body as { message: string }).message).not.toContain("<html>");
  });

  test("HTML with no content-type is still recognised by its own first bytes", () => {
    const body = describeBrokerResponseFailure({ status: 200, contentType: null, raw: "  <html><body>hi" });

    expect((body as { message: string }).message).toContain("an HTML page");
    expect((body as { message: string }).message).toContain("no content-type");
    expect(body.content_type).toBeNull();
  });

  test("an empty body is a distinct cause, not a parse error", () => {
    expect(describeBrokerResponseFailure({ status: 204, contentType: null, raw: "   " }).message).toContain(
      "an empty body",
    );
  });

  test("an unrecognised body keeps a bounded snippet — there the bytes are the evidence", () => {
    const raw = `x${"y".repeat(400)}`;
    const message = describeBrokerResponseFailure({ status: 200, contentType: "text/plain", raw }).message;

    expect(message).toContain("not valid JSON");
    expect(message.length).toBeLessThan(320);
    expect(message).not.toContain("y".repeat(220));
  });

  test("a JSON body passes through untouched", () => {
    const body = parseBrokerResponseBody({ status: 200, headers: headers("application/json") }, '{"ok":true}');

    expect(body).toEqual({ ok: true });
    expect(isBrokerResponseFailure(body)).toBe(false);
  });

  test("JSON that is not an object or array is a named failure, not an answer", () => {
    const ok = { status: 200, headers: headers("application/json") };
    const nothing = parseBrokerResponseBody(ok, "null");
    expect(isBrokerResponseFailure(nothing)).toBe(true);
    expect((nothing as { message: string }).message).toBe(
      "The service answered HTTP 200 with JSON null (application/json) instead of a JSON object: null",
    );
    expect((parseBrokerResponseBody(ok, "42") as { message: string }).message).toContain("with a JSON number");
    expect(parseBrokerResponseBody(ok, "[1]")).toEqual([1]);
    // An error string keeps the bare value: it is readable as sent.
    expect(readableResponseBody({ status: 400, headers: headers("application/json") }, '"bad model"')).toBe(
      '"bad model"',
    );
  });

  test("an ordinary error payload is not mistaken for the named failure", () => {
    expect(isBrokerResponseFailure({ error: "rate_limited" })).toBe(false);
    expect(isBrokerResponseFailure(null)).toBe(false);
  });

  test("a JSON payload carrying the same error code is still a JSON payload", () => {
    const body = parseBrokerResponseBody(
      { status: 500, headers: headers("application/json") },
      '{"error":"bad_broker_response","message":"from the host"}',
    );

    expect(isBrokerResponseFailure(body)).toBe(false);
  });

  test("an error message keeps JSON and plain text and names markup", () => {
    const json = '{"error":{"message":"invalid model"}}';
    expect(readableResponseBody({ status: 400, headers: headers("application/json") }, json)).toBe(json);

    const page = readableResponseBody(
      { status: 502, headers: headers("text/html") },
      "<!DOCTYPE html><html><body>502 Bad Gateway</body></html>",
    );
    expect(page).toBe("The service answered HTTP 502 with an HTML page (text/html) instead of JSON.");

    // Plain text was always readable; only markup and silence need a name.
    expect(readableResponseBody({ status: 500, headers: headers() }, "download unavailable")).toBe(
      "download unavailable",
    );
  });
});

describe("every tool client goes through the shared boundary", () => {
  // Derived, not listed: a new client that hand-rolls the failure fails here
  // instead of quietly losing the diagnosis again.
  const toolsDir = join(import.meta.dir, "..");
  const clients = readdirSync(toolsDir, { recursive: true, encoding: "utf8" }).filter(
    (name) => name.endsWith(".ts") && !name.includes("__tests__") && name !== "broker-response.ts",
  );
  const read = (name: string): string => readFileSync(join(toolsDir, name), "utf8");

  test("no client synthesizes the failure itself", () => {
    const offenders = clients.filter((name) => read(name).includes('"bad_broker_response"'));

    expect(offenders).toEqual([]);
  });

  // A client that reads a response body and turns it into a value must do so
  // through the boundary. Two hand-rolled shapes existed before it: text then
  // JSON.parse (with a fallback that pasted markup), and .json().catch(...)
  // (with a fallback that dropped the body). The first version of this guard
  // matched one spelling of the error string and missed a client; it matches
  // the shapes instead. Parsing something the client built itself is fine.
  // Using the boundary once does not excuse a file: browse read its error body
  // through it and still parsed its success body with `res.json()`, so a 200
  // HTML page bypassed it, and the video client parsed a rejection body by hand
  // beside its boundary calls. The boundary takes text, so no client needs
  // `.json()` or `JSON.parse` on what it read; a deep copy of its own value
  // (`JSON.parse(JSON.stringify(...))`) parses nothing it received.
  const parsesOutsideBoundary = (src: string): boolean => {
    const responseJson = /\.json\(\)/.test(src);
    const textThenParse =
      /\bawait\s+\w*(?:res|response)\w*\.text\(\)/i.test(src) && /JSON\.parse\((?!JSON\.stringify\()/.test(src);
    return responseJson || textThenParse;
  };

  test("both hand-rolled shapes are recognised, and the boundary is not", () => {
    const swallowed = `const body = await response.json().catch(() => ({ error: "unparsed" }));`;
    const pasted = `const raw = await res.text();\nlet body; try { body = JSON.parse(raw); } catch { body = { message: raw.slice(0, 200) }; }`;
    const shared = `const body = parseBrokerResponseBody(response, await response.text());`;
    const mixed = `${shared}\nconst payload = await res.json();`;
    const unnamed = `const payload = await (await fetch(url)).json();`;
    const mixedText = `${shared}\nconst raw = await res.text();\nconst reason = JSON.parse(raw);`;
    const ownCopy = `${shared}\nconst copy = JSON.parse(JSON.stringify(result));`;

    expect(parsesOutsideBoundary(swallowed)).toBe(true);
    expect(parsesOutsideBoundary(mixed)).toBe(true);
    expect(parsesOutsideBoundary(unnamed)).toBe(true);
    expect(parsesOutsideBoundary(pasted)).toBe(true);
    expect(parsesOutsideBoundary(mixedText)).toBe(true);
    expect(parsesOutsideBoundary(shared)).toBe(false);
    expect(parsesOutsideBoundary(ownCopy)).toBe(false);
  });

  test("no client parses a response body outside the boundary", () => {
    // Not tool clients: the boot-time image model probe parses a provider body
    // for its own health report, answers a fixed "not valid JSON" reason and
    // never reaches an agent or a person's transcript.
    const notToolClients = new Set(["imagegen/probe.ts"]);
    const offenders = clients.filter((name) => !notToolClients.has(name) && parsesOutsideBoundary(read(name)));

    expect(offenders).toEqual([]);
  });
});

describe("a broker call with no answer", () => {
  const timeout = new DOMException("The operation timed out.", "TimeoutError");
  const change = { changesState: true, howToCheck: "Call site_status before retrying." } as const;

  test("a timed-out change says it may still be running and how to check", () => {
    expect(brokerNoAnswerMessage(timeout, 60_000, change)).toBe(
      "Studio did not answer within 60 s. The action may still be running. Call site_status before retrying.",
    );
  });

  test("a timed-out read says it can simply be retried", () => {
    expect(brokerNoAnswerMessage(timeout, 60_000, { changesState: false })).toBe(
      "Studio did not answer within 60 s. This call changes nothing, so it can simply be retried.",
    );
  });

  test("any other failure keeps its own reason", () => {
    expect(brokerNoAnswerMessage(new TypeError("fetch failed"), 60_000, change)).toBe("fetch failed");
    expect(brokerNoAnswerMessage("socket closed", 60_000, { changesState: false })).toBe("socket closed");
  });
});
