#!/usr/bin/env bun

/**
 * The non-generating inventory drift checker, as a runnable command.
 *
 * `compareInventory` has existed since L1 and nothing could run it: no CLI, no
 * npm script, no CI job. Issue #1797 asks for a checker that "reports
 * added/removed/renamed/unknown tokens and invalidates affected alternatives
 * without automatically promoting them", and a function no operator can invoke
 * does not satisfy that.
 *
 * NON-GENERATING is the contract, not a description. This command never writes
 * the catalog, never adds a row for a newly advertised token, and never
 * promotes a claim. Adopting a token is a human decision that needs the other
 * three evidence kinds; all this does is tell a human what moved.
 *
 * Usage:
 *   bun run models:check-inventory                 # pinned snapshot vs catalog
 *   bun run models:check-inventory <snapshot.json> # a fresh observation vs catalog
 *   bun run models:check-inventory --listing <file> # raw `cursor-agent --list-models` output
 *   bun run models:check-inventory --new-families <file> # unseen model families in that output, as JSON
 *
 * `--listing` is the nightly live check (.github/workflows/cursor-model-inventory.yml).
 * Cursor advertises many tokens Studio never adopted, so it exits 1 only when
 * a model Studio offers is gone, or when the listing confirmed nothing.
 *
 * The snapshot file is the recorded shape of an authenticated
 * `cursor-agent` model listing — `{ cliVersion, observedAt, tokens, digest }`.
 * Capturing it needs credentials and therefore happens out of band; this
 * command deliberately takes no credentials and makes no network call, so it is
 * safe to run anywhere, including CI.
 *
 * Exit code is 1 on drift so it can gate a pipeline.
 *
 * `--new-families` feeds the nightly new-model watch: it prints one JSON object,
 * family -> tokens, for the families `cursor-seen-model-families.json` does not
 * hold yet, and always exits 0. Still non-generating: proposing a family to a
 * person is the workflow's job, adopting it is theirs.
 */

import { type InventorySnapshot, PINNED_CURSOR_INVENTORY } from "./evidence.ts";
import {
  compareInventory,
  formatDriftReport,
  liveListingNeedsAction,
  newCursorModelFamilies,
  parseCursorModelListing,
} from "./inventory-drift.ts";

function parseSnapshot(raw: unknown, path: string): InventorySnapshot {
  if (raw === null || typeof raw !== "object") throw new Error(`${path}: expected a JSON object`);
  const value = raw as Record<string, unknown>;
  const tokens = value.tokens;
  if (!Array.isArray(tokens) || tokens.some((token) => typeof token !== "string")) {
    throw new Error(`${path}: "tokens" must be an array of strings`);
  }
  for (const field of ["cliVersion", "observedAt", "digest"] as const) {
    if (typeof value[field] !== "string") throw new Error(`${path}: "${field}" must be a string`);
  }
  return {
    cliVersion: value.cliVersion as string,
    observedAt: value.observedAt as string,
    tokens: [...(tokens as string[])].sort(),
    digest: value.digest as string,
  };
}

async function checkLiveListing(path: string): Promise<void> {
  const tokens = parseCursorModelListing(await Bun.file(path).text());
  const report = compareInventory({ cliVersion: "live", observedAt: new Date().toISOString(), tokens, digest: "live" });
  console.log(`Inventory source: live listing ${path} (${tokens.length} tokens)`);
  if (!liveListingNeedsAction(report)) {
    console.log(`Every Cursor model Studio offers is still served. Not adopted: ${report.added.length} tokens.`);
    return;
  }
  console.log(formatDriftReport({ ...report, added: [] }));
  console.log(
    report.unknown.length > 0
      ? "\nThe listing confirmed no model: check the Cursor login and the CLI's output format."
      : "\nRetire each removed model to its successor in the catalog before more turns fail on it.",
  );
  process.exit(1);
}

async function main(): Promise<void> {
  if (process.argv[2] === "--new-families") {
    const listing = process.argv[3];
    if (!listing) throw new Error("--new-families needs the path of a `cursor-agent --list-models` output file");
    console.log(JSON.stringify(newCursorModelFamilies(parseCursorModelListing(await Bun.file(listing).text()))));
    return;
  }
  if (process.argv[2] === "--listing") {
    const listing = process.argv[3];
    if (!listing) throw new Error("--listing needs the path of a `cursor-agent --list-models` output file");
    await checkLiveListing(listing);
    return;
  }
  const path = process.argv[2];
  const snapshot = path ? parseSnapshot(await Bun.file(path).json(), path) : PINNED_CURSOR_INVENTORY;
  const source = path ? path : `pinned snapshot (${PINNED_CURSOR_INVENTORY.observedAt})`;
  const report = compareInventory(snapshot);

  console.log(`Inventory source: ${source}`);
  console.log(formatDriftReport(report));
  if (report.invalidatedClaims.length > 0) {
    console.log(
      "\nThese equivalence claims are no longer admissible until the token is re-observed:\n" +
        report.invalidatedClaims.map((id) => `  - ${id}`).join("\n"),
    );
  }
  if (!report.clean) {
    console.log("\nNothing was changed. Adopting a token requires the other evidence kinds and a human decision.");
    process.exit(1);
  }
}

await main();
