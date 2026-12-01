// Not in the open-source edition. Private source: same path.
//
// Thrown by generated stubs (scripts/oss-stub-gen.ts) when core code calls a function or constructs
// a class whose module is not in the open-source edition. A loud, named failure is deliberate: a
// missed call shows up in the both-edition flows instead of returning a silently wrong value.

export class EditionUnavailableError extends Error {
  readonly block: string;
  readonly symbol: string;

  constructor(block: string, symbol: string) {
    super(`${symbol} is not in the open-source edition (${block}).`);
    this.name = "EditionUnavailableError";
    this.block = block;
    this.symbol = symbol;
  }
}
