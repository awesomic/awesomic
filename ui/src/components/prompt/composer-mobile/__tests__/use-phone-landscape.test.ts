/**
 * The composer's sideways-phone hook must ask exactly the question the
 * `phone-landscape` CSS variant answers, or a sideways phone could get the
 * landscape styles with the upright pickers (or the other way round).
 */

import { expect, test } from "bun:test";
import { PHONE_LANDSCAPE_VIEWPORT_QUERY } from "../use-phone-landscape";

const CSS = await Bun.file(new URL("../../../../index.css", import.meta.url)).text();

function conditions(query: string): string[] {
  return [...query.matchAll(/\(([^)]+)\)/g)].map((m) => (m[1] as string).replace(/\s+/g, "")).sort();
}

test("matches the phone-landscape CSS variant condition for condition", () => {
  const block = CSS.slice(CSS.indexOf("@custom-variant phone-landscape {"));
  const media = block.match(/@media ([^{]+)\{/)?.[1];
  if (!media) throw new Error("no @media in @custom-variant phone-landscape");
  expect(conditions(PHONE_LANDSCAPE_VIEWPORT_QUERY)).toEqual(conditions(media));
});
