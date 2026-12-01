import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_BRIDGE_FILE_BYTES,
  MAX_BRIDGE_FILES,
  MAX_BRIDGE_TOTAL_BYTES,
  MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS,
} from "../../../sandbox/bridge-limits.ts";

// The fixture builder is a single-file CLI that gets copied to a temporary path
// before it runs, so it cannot import shared constants. Read its declarations
// out of the source instead of duplicating the numbers here.
const CLI_SOURCE = readFileSync(join(import.meta.dir, "..", "staging-fake-provider-cli.ts"), "utf8");

function declaredNumber(name: string): number {
  const match = CLI_SOURCE.match(new RegExp(`const ${name} = ([0-9_]+);`));
  if (!match?.[1]) throw new Error(`${name} is not declared in staging-fake-provider-cli.ts`);
  return Number(match[1].replaceAll("_", ""));
}

/** The >300MB floor the S1 live proof measures the transient fixture against. */
const S1_MINIMUM_LARGE_FIXTURE_BYTES = 300 * 1024 * 1024;
/** `index.html`, `rename-me.txt`, and `delete-me.txt` accompany the filler tree. */
const S1_TRANSIENT_FIXED_FILE_COUNT = 3;

const fillerCount = declaredNumber("S1_TRANSIENT_FILE_COUNT");
const fillerBytes = declaredNumber("S1_TRANSIENT_FILE_BYTES");
const bridgeVisibleFiles = fillerCount + S1_TRANSIENT_FIXED_FILE_COUNT;
const bridgeVisibleBytes = fillerCount * fillerBytes;

describe("s1_large_transient fixture shape", () => {
  test("clears the >300MB proof floor", () => {
    expect(bridgeVisibleBytes).toBeGreaterThan(S1_MINIMUM_LARGE_FIXTURE_BYTES);
  });

  test("fits inside the raised global file ceiling", () => {
    expect(bridgeVisibleFiles).toBeLessThanOrEqual(MAX_BRIDGE_FILES);
  });

  test("needs one content round under the raised global defaults", () => {
    const roundsNeeded = Math.ceil(bridgeVisibleFiles / MAX_BRIDGE_FILES);
    expect(roundsNeeded).toBe(1);
    expect(roundsNeeded).toBeLessThan(MAX_WORKSPACE_PULL_CONVERGENCE_ROUNDS);
  });

  test("fits inside the raised global byte ceiling", () => {
    expect(bridgeVisibleBytes).toBeLessThan(MAX_BRIDGE_TOTAL_BYTES);
  });

  test("no filler file is oversized", () => {
    expect(fillerBytes).toBeLessThan(MAX_BRIDGE_FILE_BYTES);
  });
});
