/**
 * The settlement mark's position in the turn, pinned structurally.
 *
 * `settlement-mark-ordering.db.test.ts` shows what a redelivery does with a
 * mark written too early: it settles a turn whose provider never finished, and
 * it consumes an admitted provider retry as a settlement resume. Both follow
 * from the mark being readable, not from where it was written, so neither test
 * can catch the move that causes them. This one can.
 *
 * The mark asserts "provider work is over and only settlement is owed". Two
 * facts have to already hold for that to be true, and each is established by a
 * different part of the turn:
 *
 *   1. the provider stream ended                — `executeAgentTurn` returned
 *   2. no further provider attempt is admitted  — the provider-failure retry
 *
 * So the mark belongs after both and before the pull it exists to protect.
 * Hoisting it into the streaming append path would make it unloseable, which is
 * exactly the appeal, but the append path runs while both facts are still
 * unknown — and it appends every message in the product, not just replies.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Comments name the seams they avoid, so the scan must see code only.
 *
 * One left-to-right pass, because the order the delimiters appear in is the
 * whole problem. Stripping block comments first and line comments second reads
 * the block-comment opener inside `agent-worker.ts`'s "selected cursor-slug id"
 * line comment as a real one, then swallows everything up to the next genuine
 * block close: 1,047 lines, a quarter of that file, silently absent from every
 * assertion below. Strings are tracked for the mirror of the same mistake — the
 * double slash in a URL literal must not start a comment.
 *
 * Newlines are preserved so a desync cannot hide behind a shorter file; the
 * line-count case below is what actually enforces that.
 *
 * Known limit: a regex literal containing a comment delimiter would still
 * confuse this. None exists in the scanned modules today, and the line-count
 * and idempotence cases below fail loudly if one appears.
 */
export function executableCode(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      out += ch;
      i++;
      while (i < text.length && text[i] !== ch) {
        if (text[i] === "\\") {
          out += text[i] + (text[i + 1] ?? "");
          i += 2;
          continue;
        }
        out += text[i];
        i++;
      }
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function moduleCode(relativePath: string): string {
  return executableCode(readFileSync(join(import.meta.dir, relativePath), "utf8"));
}

const WORKER_SOURCE = readFileSync(join(import.meta.dir, "../agent-worker.ts"), "utf8");
const WORKER = executableCode(WORKER_SOURCE);
const RETRY_ADMISSION = moduleCode("../provider-retry-admission.ts");

/** Call sites, not imports or dependency declarations. */
const PROVIDER_STREAM_RETURNED = "await executeAgentTurn({";
const SETTLEMENT_MARK = "deps.markSettlementPending ?? markTurnSettlementPending";
const WORKSPACE_PULL = "await pullTurnWorkspace({";

/**
 * The turn admits retries at two sites, and only one of them is the ordering
 * constraint. Anchor the executed provider-retry service call in the worker;
 * the extracted owner's definition order cannot prove runtime order.
 */
const PROVIDER_FAILURE_RETRY = "await retryAdmission.admitProviderRetryBeforeSettlement({";
const PRE_RUN_RETRY = 'failureClass: "prompt_resolution_empty"';

/**
 * Every module on the path that persists a streamed envelope. `appendMessage`
 * is the single statement behind all of them.
 */
const STREAMING_APPEND_PATH = [
  "../../agent/session.ts",
  "../agent-turn-execution.ts",
  "../agent-message-appender.ts",
] as const;

/** Naming any of these is how the mark would reach the append path. */
const SETTLEMENT_SEAMS = [
  "agent_turn_settlements",
  "markTurnSettlementPending",
  "TurnSettlementTransaction",
  "settlement_pending",
] as const;

describe("executable-code extraction", () => {
  test("a block-comment delimiter inside a line comment opens nothing", () => {
    const source = ["// a $0 phantom under the selected `cursor/*` id", 'const kept = "after";'].join("\n");
    expect(executableCode(source)).toContain('const kept = "after";');
  });

  test("a closing delimiter inside a line comment does not end a block early", () => {
    const source = [
      "// mirrors the pattern: */ in prose",
      "/* real block",
      "   still comment */",
      "const kept = 1;",
    ].join("\n");
    const code = executableCode(source);
    expect(code).toContain("const kept = 1;");
    expect(code).not.toContain("still comment");
  });

  test("comment delimiters inside string and template literals survive", () => {
    const source = [
      'const url = "https://example.test/a";',
      "const tpl = `a /* b */ c`;",
      "const s = '// not a comment';",
    ].join("\n");
    const code = executableCode(source);
    expect(code).toContain('"https://example.test/a"');
    expect(code).toContain("`a /* b */ c`");
    expect(code).toContain("'// not a comment'");
  });

  test("ordinary comments are still removed", () => {
    const code = executableCode(["/* block */ const a = 1; // trailing", "const b = 2;"].join("\n"));
    expect(code).not.toContain("block");
    expect(code).not.toContain("trailing");
    expect(code).toContain("const a = 1;");
    expect(code).toContain("const b = 2;");
  });

  test("extraction preserves the worker's line count and is idempotent", () => {
    // The reported failure erased 1,047 lines. A stripper that stays
    // line-for-line with its input cannot lose a region this way.
    expect(WORKER.split("\n")).toHaveLength(WORKER_SOURCE.split("\n").length);
    expect(executableCode(WORKER)).toBe(WORKER);
  });

  test("the whole worker is analysed, including past its first line-comment delimiter", () => {
    // The deep line-comment anchor sits well past the file's first `//`
    // delimiter; the retry anchor lives later still. Both anchors must exist
    // (a -1 indexOf would silently poison the line math), and their ordering
    // proves the span past the delimiter is visible rather than swallowed.
    const poisonAnchor = "Feed the auto-compaction trigger the context size the provider reported";
    expect(WORKER_SOURCE.indexOf(poisonAnchor)).toBeGreaterThan(-1);
    expect(WORKER.indexOf(PRE_RUN_RETRY)).toBeGreaterThan(-1);
    const poison = WORKER_SOURCE.slice(0, WORKER_SOURCE.indexOf(poisonAnchor)).split("\n").length;
    const preRunRetryLine = WORKER.slice(0, WORKER.indexOf(PRE_RUN_RETRY)).split("\n").length;
    expect(WORKER).toContain(PRE_RUN_RETRY);
    expect(preRunRetryLine).toBeGreaterThan(poison);
  });
});

describe("settlement mark ordering", () => {
  test("the turn names each ordering anchor exactly once", () => {
    // An ordering assertion over `indexOf` is only meaningful while each anchor
    // resolves to one site.
    for (const anchor of [
      PROVIDER_STREAM_RETURNED,
      PROVIDER_FAILURE_RETRY,
      SETTLEMENT_MARK,
      WORKSPACE_PULL,
      PRE_RUN_RETRY,
    ]) {
      expect({ anchor, count: WORKER.split(anchor).length - 1 }).toEqual({ anchor, count: 1 });
    }
  });

  test("the mark is written only after the provider stream and the provider-failure retry", () => {
    const mark = WORKER.indexOf(SETTLEMENT_MARK);
    // Before the stream returns, the provider may still produce the answer the
    // turn exists for; a mark there tells redelivery to abandon it.
    expect(mark).toBeGreaterThan(WORKER.indexOf(PROVIDER_STREAM_RETURNED));
    // Before this decision, another provider attempt may still be admitted; a
    // mark there is read first on redelivery and consumes that attempt.
    expect(mark).toBeGreaterThan(WORKER.indexOf(PROVIDER_FAILURE_RETRY));
  });

  test("the mark is written before the pull it exists to protect", () => {
    // A mark after the pull would leave the window it closes open at the only
    // point where losing the worker actually costs the user their workspace.
    expect(WORKER.indexOf(SETTLEMENT_MARK)).toBeLessThan(WORKER.indexOf(WORKSPACE_PULL));
  });

  test("the turn's only other retry admission is one the mark cannot precede", () => {
    // This site sits textually after the mark, which is safe only because the
    // failure it admits — `AgentPromptResolutionError` — is raised while the
    // turn input is built, inside `executeAgentTurn` and before any reply is
    // durable. A mark can never already exist when it fires. Pinned so that a
    // third admission site, or this one changing to a post-provider failure,
    // has to be argued rather than merged quietly.
    const retryAdmissionSites =
      WORKER.split("turnRetryCoordinator.persistAndAdmit(").length -
      1 +
      (RETRY_ADMISSION.split("input.retryCoordinator.persistAndAdmit(").length - 1);
    expect(retryAdmissionSites).toBe(2);
    expect(WORKER).toContain("err instanceof AgentPromptResolutionError");
    expect(WORKER.indexOf(PRE_RUN_RETRY)).toBeGreaterThan(WORKER.indexOf(SETTLEMENT_MARK));
  });

  test("the streaming append path cannot write a settlement mark", () => {
    // `appendMessage` persists one row per assistant text block, and a turn
    // emits several. It is handed an envelope that carries no turn id, at a
    // moment when neither ordering fact above is known yet.
    for (const module of STREAMING_APPEND_PATH) {
      const code = moduleCode(module);
      for (const seam of SETTLEMENT_SEAMS) {
        expect({ module, seam, present: code.includes(seam) }).toEqual({ module, seam, present: false });
      }
    }
  });
});
