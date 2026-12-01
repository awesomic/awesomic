import { expect, test } from "bun:test";

// The refusal codes are the worker's wire contract; the browser branches on the same words.
test("the activation page reads the worker's refusal codes word for word", async () => {
  const worker = await Bun.file(
    new URL("../../../../worker-engine/src/modules/talent-packs/domain/black-friday-activation.ts", import.meta.url),
  ).text();
  const ui = await Bun.file(new URL("../black-friday-activation.ts", import.meta.url)).text();
  for (const code of ["black_friday_unknown_token", "black_friday_expired", "black_friday_pack_unavailable"]) {
    expect(worker).toContain(`"${code}"`);
    expect(ui).toContain(`"${code}"`);
  }
});
