import { describe, expect, test } from "bun:test";

const submitSource = await Bun.file(new URL("../SubmitProjectPage.tsx", import.meta.url)).text();
const formSource = await Bun.file(new URL("../../components/gallery/submission-form.tsx", import.meta.url)).text();

describe("Trends submission category contracts", () => {
  test("reuses gallery categories in submission", () => {
    expect(submitSource).toContain("fetchMySubmissions()");
    expect(formSource).toContain("categoryLabel(value)");
  });
});
