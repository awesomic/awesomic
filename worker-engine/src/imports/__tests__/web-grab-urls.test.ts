/**
 * Tests for `extractWebGrabImportUrls` — Fix-D commit 20.
 *
 * The helper feeds the researcher's MANDATORY FIRST ACTION block, so a
 * regression here silently drops a user-attached URL from the
 * `browse_url(save_dir: "../reference")` plan. Tests pin:
 *   - happy path: web_grab payload.captured_url surfaces
 *   - other import types (file_folder, project) are skipped
 *   - malformed shapes (missing payload, non-string captured_url, null
 *     entry) are tolerated, not thrown
 *   - trailing punctuation is stripped (matches the brief URL match path)
 */

import { describe, expect, test } from "bun:test";
import { extractWebGrabImportUrls } from "../web-grab-urls.ts";

describe("extractWebGrabImportUrls", () => {
  test("returns the captured_url of every web_grab row", () => {
    const upstream = {
      imports: [
        { id: "1", type: "web_grab", payload: { captured_url: "https://acme.com" } },
        { id: "2", type: "web_grab", payload: { captured_url: "https://stripe.com" } },
      ],
    };
    expect(extractWebGrabImportUrls(upstream)).toEqual(["https://acme.com", "https://stripe.com"]);
  });

  test("skips non-web_grab types", () => {
    const upstream = {
      imports: [
        { id: "1", type: "file_folder", payload: { files: [] } },
        { id: "2", type: "project", payload: { project_id: "abc" } },
        { id: "3", type: "web_grab", payload: { captured_url: "https://acme.com" } },
      ],
    };
    expect(extractWebGrabImportUrls(upstream)).toEqual(["https://acme.com"]);
  });

  test("strips trailing punctuation that isn't part of the URL", () => {
    const upstream = {
      imports: [
        { id: "1", type: "web_grab", payload: { captured_url: "https://acme.com." } },
        { id: "2", type: "web_grab", payload: { captured_url: "https://stripe.com)" } },
      ],
    };
    expect(extractWebGrabImportUrls(upstream)).toEqual(["https://acme.com", "https://stripe.com"]);
  });

  test("tolerates missing / malformed entries — no throw, empty list", () => {
    expect(extractWebGrabImportUrls(null)).toEqual([]);
    expect(extractWebGrabImportUrls(undefined)).toEqual([]);
    expect(extractWebGrabImportUrls("not an object")).toEqual([]);
    expect(extractWebGrabImportUrls({})).toEqual([]);
    expect(extractWebGrabImportUrls({ imports: "not an array" })).toEqual([]);
  });

  test("skips web_grab rows without a string captured_url", () => {
    const upstream = {
      imports: [
        { id: "1", type: "web_grab", payload: {} },
        { id: "2", type: "web_grab", payload: { captured_url: 42 } },
        { id: "3", type: "web_grab" }, // no payload at all
        null,
        { id: "4", type: "web_grab", payload: { captured_url: "https://valid.com" } },
      ],
    };
    expect(extractWebGrabImportUrls(upstream)).toEqual(["https://valid.com"]);
  });

  test("emits duplicates verbatim — caller dedupes the merged URL set", () => {
    const upstream = {
      imports: [
        { id: "1", type: "web_grab", payload: { captured_url: "https://acme.com" } },
        { id: "2", type: "web_grab", payload: { captured_url: "https://acme.com" } },
      ],
    };
    expect(extractWebGrabImportUrls(upstream)).toEqual(["https://acme.com", "https://acme.com"]);
  });
});
