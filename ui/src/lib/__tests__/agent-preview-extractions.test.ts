import { describe, expect, test } from "bun:test";
import {
  buildViewerPreviewFetchInit,
  isStudioCredentialParameter,
  resolvePreviewAssetUrl,
} from "../agent-preview-resource-policy";
import {
  collectCssFontUrlReferences,
  collectJavaScriptModuleSpecifiers,
  replaceCssUrlReferences,
} from "../agent-preview-source-parsers";

describe("agent preview extracted boundaries", () => {
  test("resource policy strips Studio credentials and keeps viewer auth in the parent request", () => {
    const controller = new AbortController();
    expect(buildViewerPreviewFetchInit("viewer-token", controller.signal)).toMatchObject({
      credentials: "include",
      headers: { Authorization: "Bearer viewer-token" },
      signal: controller.signal,
    });
    expect(isStudioCredentialParameter("access_token")).toBe(true);
    expect(
      resolvePreviewAssetUrl(
        "./image.png?access_token=stale",
        "https://studio.test/api/agent/sessions/session-1/files/index.html",
      ),
    ).toBe("https://studio.test/api/agent/sessions/session-1/files/image.png");
  });

  test("source parsers identify module and font references without rewriting unrelated CSS", () => {
    expect(collectJavaScriptModuleSpecifiers('import value from "./value.js";')).toEqual([
      { start: 19, end: 29, value: "./value.js" },
    ]);
    expect(collectCssFontUrlReferences('@font-face{src:url("./font.woff2")}')).toEqual(["./font.woff2"]);
    expect(replaceCssUrlReferences("a{background:url(./a.png)}", new Map([["./a.png", "data:image/png,x"]]))).toBe(
      'a{background:url("data:image/png,x")}',
    );
  });

  test("module parsing skips regex literals containing import and from syntax", () => {
    const source = String.raw`
      const importPattern = /import\s*\(/giu;
      export const fromPattern = /from\s+["']ignored\.js/;
      const ratio = total / count;
      import value from "./real.js";
    `;
    const realStart = source.indexOf("./real.js");

    expect(collectJavaScriptModuleSpecifiers(source)).toEqual([
      { start: realStart, end: realStart + "./real.js".length, value: "./real.js" },
    ]);
  });
});
